import type { CandidateLocator } from '../football/shared.ts';
import type { ProviderPlayback, ProviderPurpose } from './provider.ts';
import { goozProvider } from './providers/gooz.ts';
import { streamcenterProvider } from './providers/streamcenter.ts';
import { streameastProvider } from './providers/streameast.ts';
import { streameastServerProvider,streameastServerUrl } from './providers/streameast-server.ts';
import { sportsurgeV2Provider } from './providers/sportsurge-v2.ts';
import { wikisportProvider } from './providers/wikisport.ts';
import { eventPageProvider } from './providers/event-page.ts';
import {nativeDomain} from '../football/domain/native.ts';
import {z} from 'zod';
import { swacProvider } from './providers/swac.ts';
import { tvappProvider } from './providers/tvapp.ts';
import { catalogStreamProvider } from './providers/catalog-stream.ts';
import {swacProgramUrl} from './providers/swac-catalog.ts';
export { persistableLocator } from './persistent-locator.ts';

const streamcenter=streamcenterProvider();
const streameast=streameastProvider();
const streameastServer=streameastServerProvider();
const sportsurgeV2=sportsurgeV2Provider();
const wikisport=wikisportProvider();
const eventPage=eventPageProvider();
const swac=swacProvider();
const tvapp=tvappProvider();
const catalogStream=catalogStreamProvider();

export async function providerLink(locator:CandidateLocator,signal:AbortSignal):Promise<URL>{
  signal.throwIfAborted();
  switch(locator.provider){
    case 'swac':return new URL(swacProgramUrl(locator.eventId));
    case 'gooz':return new URL(`https://gooz.aapmains.net/new-stream-embed/${locator.playerId}`);
    case 'streamcenter':return streamcenter.link(locator,signal);
    case 'streameast':return new URL(`https://streame.center/stream-east/ch${locator.channelId}.php`);
    case 'streameast-server':{
      const address=streameastServerUrl(locator);
      if(!address)throw new Error('Feed address changed');
      return address;
    }
    case 'sportsurge-v2':return new URL(locator.url);
    case 'wikisport':return new URL(`https://wikisport.info/${locator.section}/${locator.playerId}.php`);
    case 'event-page':return new URL(locator.serverUrl);
    case 'tvapp':return tvapp.link(locator,signal);
    case 'catalog-stream':return catalogStream.link(locator,signal);
  }
}

export function providerProbeIdentity(locator:CandidateLocator):string {
  return nativeDomain('providerProbeIdentity',[locator],z.string());
}

export function openProvider(locator: CandidateLocator, signal: AbortSignal, purpose: ProviderPurpose = 'playback'): Promise<ProviderPlayback> {
  switch(locator.provider) {
    case 'swac': return swac.open(locator,signal);
    case 'gooz': return goozProvider.open(locator,signal,purpose);
    case 'streamcenter': return streamcenter.open(locator,signal,purpose);
    case 'streameast': return streameast.open(locator,signal,purpose);
    case 'streameast-server': return streameastServer.open(locator,signal,purpose);
    case 'sportsurge-v2': return sportsurgeV2.open(locator,signal,purpose);
    case 'wikisport': return wikisport.open(locator,signal,purpose);
    case 'event-page': return eventPage.open(locator,signal,purpose);
    case 'tvapp': return tvapp.open(locator,signal,purpose);
    case 'catalog-stream': return catalogStream.open(locator,signal,purpose);
  }
}
