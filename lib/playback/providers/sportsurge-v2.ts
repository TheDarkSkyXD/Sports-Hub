import { nativePlayback } from '../../../native/collector/bridge.cjs';
import type { CandidateLocator } from '../../football/shared.ts';
import { boundedText, type PlaybackProvider, type ProviderPlayback } from '../provider.ts';
import { observedPublicPage, get, hlsUrl, publicHttpsRequest, resource, sportsurgeUrl, type Requester } from './public-page.ts';
export { isPublicAddress, publicHttpsRequest, sportsurgeUrl } from './public-page.ts';

type SportsurgeLocator = Extract<CandidateLocator, { provider: 'sportsurge-v2' }>;
const MAX_PAGE_BYTES = 1024 * 1024;
const STATIC_LOOKUP_MS = 10000;
const MAX_PAGE_HOPS = 2;

class ConflictingMatchupError extends Error {
  constructor(reason: string) {
    super(`Sportsurge provider published a conflicting ${reason}`);
  }
}

export function sportsurgeV2Provider(requester: Requester = (url, signal, headers, timeoutMs, continuous) =>
  publicHttpsRequest(url, signal, headers, undefined, timeoutMs, continuous),
  observe: typeof observedPublicPage = observedPublicPage): PlaybackProvider<SportsurgeLocator> {
  return {
    provider: 'sportsurge-v2',
    async open(locator, signal, purpose = 'playback'): Promise<ProviderPlayback> {
      const destination = sportsurgeUrl(locator.url);
      if (!destination) throw new Error('Unsupported Sportsurge destination');
      const {NativeSportsurgePages} = nativePlayback();
      const pages = new NativeSportsurgePages(JSON.stringify(locator));
      let selected = destination;
      let parent: URL | undefined;
      const deadline = Date.now() + STATIC_LOOKUP_MS;
      const active = AbortSignal.any([signal, AbortSignal.timeout(STATIC_LOOKUP_MS)]);
      try {
        const visited = new Set<string>();
        let page = destination.href;
        for (let hop = 0; hop <= MAX_PAGE_HOPS && !visited.has(page); hop++) {
          visited.add(page);
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw new Error('Static provider lookup deadline reached');
          const {url, response} = await get(page, active, requester, undefined, undefined, remaining);
          if (!response.ok) {
            await response.body?.cancel();
            throw new Error('Sportsurge destination is unavailable');
          }
          if (hlsUrl(url, response)) {
            await response.body?.cancel();
            if (hop === 0) return {root: resource(url, destination, 'playlist', requester), close() {}};
            break;
          }
          const type = response.headers.get('content-type') || '';
          if (type && !/text\/html|application\/xhtml\+xml|text\/plain/i.test(type)) {
            await response.body?.cancel();
            throw new Error('Sportsurge destination did not publish HLS');
          }
          const step = pages.inspect(url.href, await boundedText(response, MAX_PAGE_BYTES), hop === 0);
          if (step.conflict) throw new ConflictingMatchupError(step.conflict);
          if (step.embeddedParent) {
            selected = url;
            parent = new URL(step.embeddedParent);
          }
          if (!step.frame) break;
          page = step.frame;
        }
        throw new Error('Sportsurge destination did not publish supported HLS');
      } catch (error) {
        if (signal.aborted || error instanceof ConflictingMatchupError) throw error;
        const observed = await observe(selected, signal, purpose, parent);
        if (!observed) throw error;
        if (observed.player) {
          const conflict = pages.conflict(observed.player.url) ?? pages.conflict(observed.player.referer);
          if (conflict) {
            observed.close();
            throw new ConflictingMatchupError(conflict);
          }
        }
        return observed;
      }
    },
  };
}
