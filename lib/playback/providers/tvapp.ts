import type { CandidateLocator } from '../../football/shared.ts';
import type { PlaybackProvider, ProviderPlayback, ProviderPurpose } from '../provider.ts';
import { boundedText } from '../provider.ts';
import { get, observedPublicPage, publicHttpsRequest, type Requester } from './public-page.ts';
import { CATALOG_SNAPSHOT_MS, createCatalogReader } from './catalog-read.ts';
import { createPlaybackCatalog, nativePlayback, playbackUrl, type NativePlaybackCatalog } from '../../../native/collector/bridge.cjs';
import { z } from 'zod';

type TvappLocator = Extract<CandidateLocator,{provider:'tvapp'}>;
const player = z.object({kind:z.literal('player'),url:z.string()});

async function readCatalog(url:string,referer:URL,signal:AbortSignal,requester:Requester):Promise<string> {
  const result=await get(url,signal,requester,referer);
  if(result.url.href!==url || !/application\/json/i.test(result.response.headers.get('content-type')||'')) {
    await result.response.body?.cancel();
    throw new Error('TVApp catalog response changed');
  }
  return boundedText(result.response);
}

type Observe=(destination:URL,signal:AbortSignal,purpose:ProviderPurpose)=>Promise<ProviderPlayback|null>;
export function tvappProvider(requester:Requester=(url,signal,headers,timeoutMs)=>
  publicHttpsRequest(url,signal,headers,undefined,timeoutMs),observe:Observe=observedPublicPage):
  PlaybackProvider<TvappLocator>&{link(locator:TvappLocator,signal:AbortSignal):Promise<URL>} {
  const catalog = createCatalogReader<NativePlaybackCatalog>();
  async function link(locator:TvappLocator,signal:AbortSignal,purpose:ProviderPurpose='playback'):Promise<URL> {
    const input = JSON.stringify(locator);
    const url = playbackUrl(input, 'catalog');
    const load = async (active: AbortSignal) => createPlaybackCatalog(url,
      await readCatalog(url, new URL(locator.eventUrl), active, requester));
    const records = purpose === 'verification'
      ? await catalog(url, signal, load, CATALOG_SNAPSHOT_MS)
      : await load(signal);
    signal.throwIfAborted();
    return new URL(player.parse(JSON.parse(records.select(input))).url);
  }
  return {provider:'tvapp',link,async open(locator,signal,purpose='playback') {
    const selected=await link(locator,signal,purpose);
    if (purpose !== 'probe' && nativePlayback().isPlayerDocument(selected.href)) {
      return {root: null, player: {url: selected.href, referer: locator.eventUrl}, close() {}};
    }
    const playback=await observe(selected,signal,purpose);
    if(!playback)throw new Error('TVApp selected stream did not publish supported media');
    return playback;
  }};
}
