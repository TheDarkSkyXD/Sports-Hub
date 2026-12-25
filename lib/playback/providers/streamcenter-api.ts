import {playbackUrl} from '../../../native/collector/bridge.cjs';
import type {CandidateLocator} from '../../football/shared.ts';
import {timedFetch} from '../probe-capacity.ts';
import {boundedText, type ProviderPurpose} from '../provider.ts';
import {createCatalogReader} from './catalog-read.ts';

type Locator = Extract<CandidateLocator, {provider: 'streamcenter'}>;

export function createStreamcenterLookup(fetcher: typeof fetch) {
  const shared = createCatalogReader<string>();
  const read = async (url: string, signal: AbortSignal) => {
    const response = await timedFetch(fetcher, url, {
      cache: 'no-store', redirect: 'manual', signal, headers: {Accept: 'application/json'},
    }, 10_000);
    if (response.ok && !/application\/json/i.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      throw new Error('StreamCenter API response changed');
    }
    const body = await boundedText(response, 2 * 1024 * 1024);
    signal.throwIfAborted();
    return body;
  };
  return async (locator: Locator, signal: AbortSignal, purpose: ProviderPurpose = 'playback') => {
    const input = JSON.stringify(locator);
    const load = (url: string) => purpose === 'verification'
      ? shared(url, signal, active => read(url, active))
      : read(url, signal);
    const catalog = await load(playbackUrl(input, 'catalog'));
    const streams = await load(playbackUrl(input, 'streams', catalog));
    signal.throwIfAborted();
    return new URL(playbackUrl(input, 'player', streams));
  };
}
