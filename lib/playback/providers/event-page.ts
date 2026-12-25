import type { CandidateLocator } from '../../football/shared.ts';
import type { PlaybackProvider, ProviderPlayback, ProviderPurpose } from '../provider.ts';
import { observedPublicPage, publishedPublicVideo } from './public-page.ts';
import { publishedTopstreamerVideo } from './topstreamer.ts';
import {nativeDomain} from '../../football/domain/native.ts';
import {nativePlayback} from '../../../native/collector/bridge.cjs';
import {z} from 'zod';

type EventPageLocator = Extract<CandidateLocator,{provider:'event-page'}>;
type OpenPage = (destination:URL,signal:AbortSignal,purpose:ProviderPurpose,embeddedEvent?:URL)=>Promise<ProviderPlayback|null>;
const eventRoute = z.enum(['public','topstreamer','embedded','direct']).nullable();

export function eventPageProbeIdentity(locator:EventPageLocator):string {
  return nativeDomain('eventPageProbeIdentity',[locator],z.string());
}

export function eventPageProvider(openPage:OpenPage=observedPublicPage):PlaybackProvider<EventPageLocator> {
  return {provider:'event-page',async open(locator,signal,purpose='playback') {
    const route=nativeDomain('eventPlaybackRoute',[locator.eventUrl,locator.serverUrl,locator.gameId],eventRoute);
    if (!route) throw new Error('Unsupported event page');
    const event=new URL(locator.eventUrl);
    const server=new URL(locator.serverUrl);
    if (route==='public' && purpose!=='probe' && nativePlayback().isPlayerDocument(server.href)) {
      return {root:null,player:{url:server.href,referer:event.href},close(){}};
    }
    if (route==='public'||route==='topstreamer') {
      try {
        const read=route==='public'?publishedPublicVideo:publishedTopstreamerVideo;
        const playback=await read(server,event,signal);
        if (playback) return playback;
      } catch(error) { if(signal.aborted) throw error; }
    }
    const playback=await openPage(server,signal,purpose,route==='embedded'?event:undefined);
    if (!playback) throw new Error('Event page did not publish supported media');
    return playback;
  }};
}
