import { nativePlayback } from '../../../native/collector/bridge.cjs';
export { publishedManifest } from '../../../native/collector/bridge.cjs';
import { sanitizedRead, type ProviderResource, type ResourceKind } from '../provider.ts';
import { timedFetch } from '../probe-capacity.ts';

export type MediaSession = {stream: string; host: string; referer: string; fetcher: typeof fetch};

export function validEdgestreamResourceUrl(value: string, session: Pick<MediaSession, 'stream' | 'host'>, kind: ResourceKind) {
  return nativePlayback().validSignedMedia('edgestream', value, session.stream, session.host, kind, Date.now());
}

export function signedResource(url: string, session: MediaSession, kind: ResourceKind,
  provider: 'edgestream' | 'wikisport' | 'rockyvideo' = 'edgestream'): ProviderResource | null {
  if (!nativePlayback().validSignedMedia(provider, url, session.stream, session.host, kind, Date.now())) return null;
  const origin = provider === 'rockyvideo' ? 'https://luvas.click'
    : provider === 'wikisport' ? 'https://in-stream.click' : 'https://streame.center';
  return {kind, identity: url, playerUsesSameStream:provider === 'rockyvideo' && kind === 'playlist',
    async read({signal, range}) {
      const response = await timedFetch(session.fetcher, url, {cache: 'no-store', redirect: 'manual', signal,
        headers: {Origin: origin, Referer: session.referer, ...(range ? {Range: range} : {})}}, 10000);
      return sanitizedRead(response);
    },
    resolve(reference, expected) {
      try { return signedResource(new URL(reference, url).href, session, expected, provider); }
      catch { return null; }
    },
  };
}
