import { inspectHls, nativePlayback, screenVideo, type HlsMedia } from '../../native/collector/bridge.cjs';
import type { VideoScreen } from '../football/shared.ts';
import { ProviderDeferredError, ProviderHttpError, type ProviderReadResult, type ProviderResource, type ResourceKind } from './provider.ts';

type ReadInput = Parameters<ProviderResource['read']>[0];
type Sample = { bytes: Buffer; complete: boolean };
type Handoff = { response: Promise<ProviderReadResult>; release: () => void; cancel: () => void };

const PREFIX_LIMIT = 256 * 1024;
const LIVE_SAMPLE_MS = 180;
const SCREEN_MS = 1200;
const HANDOFF_MS = 5000;

async function prefix(stream: ReadableStream<Uint8Array>, continuous: boolean, signal: AbortSignal): Promise<Sample> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let length = 0, partial = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', stop, {once:true});
  try {
    while (length < PREFIX_LIMIT) {
      signal.throwIfAborted();
      const {done,value} = await reader.read();
      if (done) break;
      if (continuous && !timer) timer = setTimeout(() => { partial = true; stop(); },LIVE_SAMPLE_MS);
      const part = value.subarray(0,PREFIX_LIMIT - length);
      parts.push(part);
      length += part.length;
    }
    signal.throwIfAborted();
    return {bytes:Buffer.concat(parts,length),complete:!partial && length < PREFIX_LIMIT};
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
    stop();
  }
}

function matchesRange(read: ProviderReadResult, range?: string) {
  if (read.status === 200) return !range || range === 'bytes=0-';
  const match = read.contentRange?.match(/^bytes (\d+)-(\d+)\/(\*|\d+)$/i);
  if (read.status !== 206 || !match || !range) return false;
  const start = Number(match[1]), end = Number(match[2]);
  return Number.isSafeInteger(end) && start <= end && (match[3] === '*' || end < Number(match[3])) &&
    (!read.contentLength || Number(read.contentLength) === end - start + 1) &&
    (range === 'bytes=0-' ? start === 0 : range === 'bytes=' + start + '-' + end);
}

// The same HLS object can hold the init and many segments. Hand each range to playback only once.
class SampledResource implements ProviderResource {
  readonly source: ProviderResource;
  private readonly pending = new Map<string | undefined, Handoff>();
  private readonly children = new Map<string, SampledResource>();

  constructor(source: ProviderResource) { this.source = source; }
  get kind() { return this.source.kind; }
  get identity() { return this.source.identity; }
  get hlsSequenceNamespace() { return this.source.hlsSequenceNamespace; }

  select(uri: string, kind: ResourceKind) {
    const key = kind + ':' + uri;
    const existing = this.children.get(key);
    if (existing) return existing;
    const source = this.source.resolve(uri,kind);
    if (!source) return null;
    const child = new SampledResource(source);
    this.children.set(key,child);
    return child;
  }

  resolve(uri: string, kind: ResourceKind): ProviderResource | null {
    return this.children.get(kind + ':' + uri) ?? this.source.resolve(uri,kind);
  }

  async read(input: ReadInput): Promise<ProviderReadResult> {
    input.signal.throwIfAborted();
    const first = this.pending.get(input.range);
    if (first) {
      first.release();
      input.signal.addEventListener('abort',first.cancel,{once:true});
      return first.response;
    }
    this.children.clear();
    return this.source.read(input);
  }

  async sample(lifetime: AbortSignal, signal: AbortSignal, range?: string) {
    signal.throwIfAborted();
    if (this.pending.has(range)) return;
    const controller = new AbortController();
    const transport = AbortSignal.any([lifetime,controller.signal]);
    let tap: ReadableStream<Uint8Array> | null = null;
    const response = this.source.read({signal:transport,range}).then(read => {
      if (read.status === 200 && range === 'bytes=0-' && this.pending.get(range) === handoff) {
        this.pending.set(undefined,handoff);
      }
      if (!read.body || signal.aborted || !matchesRange(read,range)) return read;
      const [screen,body] = read.body.tee();
      tap = screen;
      return {...read,body};
    });
    const release = () => {
      clearTimeout(timer);
      this.pending.delete(range);
      if (range === 'bytes=0-') this.pending.delete(undefined);
      lifetime.removeEventListener('abort',cancel);
    };
    const cancel = () => {
      release();
      controller.abort();
      void response.then(read => read.body?.cancel()).catch(() => {});
    };
    const timer = setTimeout(cancel,HANDOFF_MS);
    timer.unref();
    lifetime.addEventListener('abort',cancel,{once:true});
    const handoff: Handoff = {response,release,cancel};
    this.pending.set(range,handoff);
    try {
      const read = await response;
      signal.throwIfAborted();
      if (!tap) {
        cancel();
        return;
      }
      const continuous = this.kind === 'mpegts' || this.kind === 'flv' || range === 'bytes=0-';
      const result = await prefix(tap,continuous,signal);
      if (read.contentLength && Number(read.contentLength) !== result.bytes.length) result.complete = false;
      return result;
    } catch (error) {
      // A slow read can still go straight to the player when the screen budget expires.
      if (!signal.aborted) cancel();
      throw error;
    }
  }
}

async function sampleVideo(root: SampledResource, lifetime: AbortSignal, signal: AbortSignal, hasPlayer: boolean) {
  let current = root;
  let alternatives = false;
  const samplePart = async (resource: SampledResource | null, range?: string) => {
    try { return await resource?.sample(lifetime,signal,range); }
    catch (error) {
      if (!alternatives) throw error;
      // A failed rendition does not establish whether the other choices work.
      return;
    }
  };
  for (let depth = 0; depth < 3; depth++) {
    if (current.kind !== 'playlist') {
      const sample = await samplePart(current,current.kind === 'media' ? 'bytes=0-' : undefined);
      return sample && screenVideo(sample.bytes,sample.complete,signal,hasPlayer);
    }
    const playlist = await samplePart(current);
    if (!playlist?.complete) return;
    const plan = inspectHls(playlist.bytes);
    if (plan.kind === 'variants') {
      const first = plan.variants[0];
      const selected = first && current.select(first.uri,'playlist');
      if (!selected) return;
      alternatives ||= plan.variants.length > 1;
      current = selected;
      continue;
    }
    if (plan.kind === 'invalid-media') return screenVideo(playlist.bytes,true,signal,hasPlayer,alternatives);
    if (plan.kind === 'unsupported' || plan.media.encryption || plan.map?.encryption) return;
    const fetchPart = (part: HlsMedia) => {
      const range = part.range && 'bytes=' + part.range.start + '-' + (part.range.start + part.range.length - 1);
      return samplePart(current.select(part.uri,'media'),range);
    };
    const [init,media] = await Promise.all([plan.map && fetchPart(plan.map),fetchPart(plan.media)]);
    if (!media || (plan.map && !init?.complete)) return;
    if (current.source.playerUsesSameStream && !alternatives && plan.retryUri
      && media.complete && nativePlayback().transportTablesOnly(media.bytes)) {
      const latest = await fetchPart({uri:plan.retryUri});
      if (latest) {
        const empty = latest.complete && nativePlayback().transportTablesOnly(latest.bytes);
        return screenVideo(latest.bytes, latest.complete, signal, hasPlayer && !empty);
      }
    }
    const bytes = init ? Buffer.concat([init.bytes,media.bytes]) : media.bytes;
    return screenVideo(bytes,media.complete,signal,hasPlayer,alternatives);
  }
}

export type PreparedVideo = {root: ProviderResource | null; screen?: VideoScreen};

export async function prepareVideo(resource: ProviderResource, lifetime: AbortSignal,
  request: AbortSignal, hasPlayer: boolean): Promise<PreparedVideo> {
  if (resource.kind === 'dash') return {root:resource};
  const root = new SampledResource(resource);
  const start = performance.now();
  const pending = new AbortController();
  const transfer = AbortSignal.any([lifetime,pending.signal]);
  const signal = AbortSignal.any([transfer,request,AbortSignal.timeout(SCREEN_MS)]);
  const timeout = Promise.withResolvers<undefined>();
  const stop = () => timeout.resolve(undefined);
  signal.addEventListener('abort',stop,{once:true});
  try {
    const result = await Promise.race([sampleVideo(root,transfer,signal,hasPlayer),timeout.promise]);
    request.throwIfAborted();
    lifetime.throwIfAborted();
    if (!result) return {root};
    const {next,...sample} = result;
    const screen = {...sample,elapsedMs:Math.round(performance.now()-start)};
    if (next !== 'confirm') pending.abort();
    if (next === 'defer') throw new ProviderDeferredError(30_000,'decode','unverified',{screen});
    return {root:next === 'player' ? null : root,screen};
  } catch (error) {
    pending.abort();
    if (lifetime.aborted) throw new ProviderDeferredError(2000,'resolution','cancelled');
    request.throwIfAborted();
    if (error instanceof ProviderDeferredError) {
      if (hasPlayer && !error.timings?.screen) return {root:null};
      throw error;
    }
    if (hasPlayer && error instanceof ProviderHttpError) return {root:null};
    return {root:resource};
  } finally {
    signal.removeEventListener('abort',stop);
  }
}
