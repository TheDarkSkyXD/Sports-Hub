import { decodePixelTs, nativePlayback } from '../../../native/collector/bridge.cjs';
import type { ProviderReadResult, ProviderResource } from '../provider.ts';

const MAX_BYTES = 16 * 1024 * 1024;

async function completeBody(body: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<Buffer> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => {}); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    while (true) {
      signal.throwIfAborted();
      const item = await reader.read();
      signal.throwIfAborted();
      if (item.done) break;
      received += item.value.byteLength;
      if (received > MAX_BYTES) throw new Error('Wrapped media is too large');
      chunks.push(item.value);
    }
    return Buffer.concat(chunks, received);
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { signal.removeEventListener('abort', onAbort); }
}

export const wrapDlivePixelResource = wrapImageMedia.bind(null, 'dlive');
export const wrapStreamFreeMedia = wrapImageMedia.bind(null, 'streamfree');

function wrapImageMedia(format: 'dlive' | 'streamfree', root: ProviderResource): ProviderResource {
  const mime = format === 'dlive' ? /^image\/png(?:\s*;|$)/i : /^image\/webp(?:\s*;|$)/i;
  function wrap(resource: ProviderResource): ProviderResource {
    return {
      kind: resource.kind,
      identity: resource.identity,
      hlsSequenceNamespace: resource.hlsSequenceNamespace,
      async read(input): Promise<ProviderReadResult> {
        if (resource.kind !== 'media') return resource.read(input);
        input.signal.throwIfAborted();
        if (input.range && format === 'dlive') return { status: 416, body: null, contentType: 'video/mp2t' };
        const result = await resource.read(input);
        if (input.signal.aborted) {
          await result.body?.cancel().catch(() => {});
          input.signal.throwIfAborted();
        }
        if (input.range || !mime.test(result.contentType)) return result;
        if (result.status !== 200) {
          await result.body?.cancel().catch(() => {});
          throw new Error('Unsupported wrapped media response');
        }
        if (!result.body) throw new Error('Wrapped media has no body');
        const declaredLength = Number(result.contentLength);
        if (result.contentLength && (!/^\d+$/.test(result.contentLength) || declaredLength > MAX_BYTES)) {
          await result.body.cancel().catch(() => {});
          throw new Error('Wrapped media is too large');
        }
        const bytes = await completeBody(result.body, input.signal);
        if (result.contentLength && declaredLength !== bytes.length) throw new Error('Incomplete wrapped media');
        input.signal.throwIfAborted();
        const ts = format === 'dlive' ? await decodePixelTs(bytes) : await nativePlayback().decodeObservedMedia(bytes);
        input.signal.throwIfAborted();
        return { status: 200, contentType: 'video/mp2t', contentLength: String(ts.length),
          body: new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(ts); controller.close(); } }) };
      },
      resolve(reference, expected) {
        const child = resource.resolve(reference, expected);
        return child ? wrap(child) : null;
      },
    };
  }
  return wrap(root);
}
