import { nativePlayback, playbackUrl, type GoozTarget } from '../../../native/collector/bridge.cjs';
import type { CandidateLocator } from '../../football/shared.ts';
import { boundedText, sanitizedRead, type PlaybackProvider, type ProviderPlayback, type ProviderResource, type ResourceKind } from '../provider.ts';
import { scopedFetch, timedFetch } from '../probe-capacity.ts';
import { observedPublicPage } from './public-page.ts';

type GoozLocator = Extract<CandidateLocator, {provider: 'gooz'}>;
const headers = {'User-Agent': 'Mozilla/5.0', Referer: 'https://gooz.aapmains.net/', Origin: 'https://gooz.aapmains.net'};

export function validGoozResourceUrl(value: string, playerId: string, kind: ResourceKind): boolean {
  return !!nativePlayback().goozTarget(value, playerId, kind);
}

export function goozSourceFromEmbed(html: string, playerId: string): string | null {
  return nativePlayback().goozSourceFromEmbed(html, playerId) ?? null;
}

export function goozResource(url: string, playerId: string, kind: ResourceKind, fetcher: typeof fetch = scopedFetch): ProviderResource | null {
  const target = nativePlayback().goozTarget(url, playerId, kind);
  return target ? resource(target, playerId, kind, fetcher) : null;
}

function resource(target: GoozTarget, playerId: string, kind: ResourceKind, fetcher: typeof fetch): ProviderResource {
  return {
    kind, identity: target.identity,
    async read({signal, range}) {
      const response = await timedFetch(fetcher, target.url, {
        cache: 'no-store', redirect: 'manual', signal,
        headers: {...(target.direct ? {} : headers), ...(range ? {Range: range} : {})},
      }, 10000);
      return sanitizedRead(response);
    },
    resolve(reference, expected) {
      if (kind !== 'playlist') return null;
      const child = nativePlayback().goozTarget(reference, playerId, expected, target.url);
      return child ? resource(child, playerId, expected, fetcher) : null;
    },
  };
}

export const goozProvider: PlaybackProvider<GoozLocator> = {
  provider: 'gooz',
  async open(locator, signal, purpose = 'playback'): Promise<ProviderPlayback> {
    signal.throwIfAborted();
    const url = playbackUrl(JSON.stringify(locator), 'player');
    if (purpose === 'verification' && nativePlayback().isPlayerDocument(url)) {
      return {root: null, player: {url, referer: headers.Referer}, close() {}};
    }
    const response = await timedFetch(scopedFetch, url, {cache: 'no-store', redirect: 'manual', signal, headers}, 10000);
    const source = goozSourceFromEmbed(await boundedText(response), locator.playerId);
    const root = source && goozResource(source, locator.playerId, 'playlist');
    if (!root) {
      const observed = await observedPublicPage(new URL(url), signal, purpose);
      if (observed) return observed;
      throw new Error('Gooz player did not publish supported HLS');
    }
    return {root, player: {url, referer: headers.Referer}, close() {}};
  },
};
