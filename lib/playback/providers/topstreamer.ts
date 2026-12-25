import { nativePlayback } from '../../../native/collector/bridge.cjs';
import { boundedText, type ProviderPlayback, type ProviderReadResult, type ProviderResource } from '../provider.ts';
import { get, publicHttpsRequest, resource, type Requester } from './public-page.ts';

const PAGE_LIMIT = 1024 * 1024;
const PAGE_TIMEOUT_MS = 10000;

function playlistRead(value: string): ProviderReadResult {
  const bytes = Buffer.from(value,'utf8');
  return {status:200,body:new Response(bytes).body,contentType:'application/vnd.apple.mpegurl',
    contentLength:String(bytes.byteLength)};
}

async function readPage(url: URL, referer: URL, signal: AbortSignal, requester: Requester): Promise<string> {
  const {url:final,response} = await get(url.href,signal,
    requester,referer,undefined,PAGE_TIMEOUT_MS);
  if (final.href !== url.href || !/text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw new Error('Provider wrapper changed');
  }
  const encoding = response.headers.get('content-encoding')?.toLowerCase();
  if (!encoding || encoding === 'identity') return boundedText(response,PAGE_LIMIT);
  if (encoding !== 'gzip' || !response.body) {
    await response.body?.cancel();
    throw new Error('Unsupported provider page encoding');
  }
  return boundedText(new Response(response.body.pipeThrough(new DecompressionStream('gzip'))),PAGE_LIMIT);
}

export async function publishedTopstreamerVideo(server: URL, parent: URL, signal: AbortSignal,
  requester: Requester = (url,active,headers,timeoutMs) => publicHttpsRequest(url,active,headers,undefined,timeoutMs)): Promise<ProviderPlayback | null> {
  signal.throwIfAborted();
  const native = nativePlayback();
  const event = native.topstreamerEvent(server.href, parent.href);
  if (!event) return null;
  const frame = native.topstreamerFrame(await readPage(server, parent, signal, requester), event);
  if (!frame) return null;
  const middle = new URL(frame);
  const target = native.topstreamerPlayer(await readPage(middle, server, signal, requester), frame);
  if (!target) return null;
  const player = new URL(target);
  const snapshot = native.topstreamerSnapshot(target, await readPage(player, middle, signal, requester));
  signal.throwIfAborted();
  if (!snapshot) return null;

  const lifetime = new AbortController();
  const activeSignal = (requested: AbortSignal) => {
    if (lifetime.signal.aborted) throw new Error('Topstreamer playback is closed');
    return AbortSignal.any([requested, lifetime.signal]);
  };
  const variantResource = (name: string): ProviderResource => ({
    kind: 'playlist', identity: 'topstreamer:variant:' + target + ':' + name,
    async read({signal: requested}) {
      const active = activeSignal(requested);
      const body = await readPage(player, middle, active, requester);
      active.throwIfAborted();
      const playlist = snapshot.refresh(name, body);
      if (!playlist) throw new Error('Topstreamer playlist changed');
      return playlistRead(playlist);
    },
    resolve(reference, expected) {
      if (lifetime.signal.aborted || expected !== 'media') return null;
      const media = snapshot.media(name, reference);
      if (!media) return null;
      const source = resource(new URL(media.url), player, 'media', requester);
      return {
        kind: 'media', identity: media.identity,
        read({signal: requested, range}) { return source.read({signal: activeSignal(requested), range}); },
        resolve() { return null; },
      };
    },
  });
  return {
    root: {
      kind: 'playlist', identity: 'topstreamer:master:' + target,
      async read({signal: requested}) {
        activeSignal(requested).throwIfAborted();
        return playlistRead(snapshot.master);
      },
      resolve(reference, expected) {
        return !lifetime.signal.aborted && expected === 'playlist' && snapshot.hasVariant(reference)
          ? variantResource(reference) : null;
      },
    },
    close() { lifetime.abort(); },
  };
}
