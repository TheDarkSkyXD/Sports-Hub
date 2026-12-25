import type { CandidateLocator } from '../../football/shared.ts';
import { boundedText, type PlaybackProvider, type ProviderPlayback, type ProviderResource, type ResourceKind } from '../provider.ts';
import { parseStreamcenterPlayer } from './streamcenter-player.ts';
import { signedResource, publishedManifest, validEdgestreamResourceUrl, type MediaSession } from './edgestream.ts';
import {scopedFetch,timedFetch} from '../probe-capacity.ts';
import {createStreamcenterLookup} from './streamcenter-api.ts';
import {observedPublicPage} from './public-page.ts';
import {nativePlayback} from '../../../native/collector/bridge.cjs';

type StreamcenterLocator = Extract<CandidateLocator,{provider:'streamcenter'}>;

export function validStreamcenterResourceUrl(value: string, session: Pick<MediaSession,'stream'|'host'>, kind: ResourceKind): boolean {
  return validEdgestreamResourceUrl(value,session,kind);
}

export function streamcenterResource(url: string, session: MediaSession, kind: ResourceKind): ProviderResource | null {
  return signedResource(url,session,kind);
}

export function streamcenterProvider(fetcher: typeof fetch = scopedFetch): PlaybackProvider<StreamcenterLocator>&{link(locator:StreamcenterLocator,signal:AbortSignal):Promise<URL>} {
  const link = createStreamcenterLookup(fetcher);
  return {
    provider:'streamcenter',link,
    async open(locator,signal,purpose='playback'): Promise<ProviderPlayback> {
      const player=await link(locator,signal,purpose);
      if (purpose === 'verification' && nativePlayback().isPlayerDocument(player.href)) {
        return {root: null, player: {url: player.href, referer: player.href}, close() {}};
      }
      const playerResponse=await timedFetch(fetcher,player.href,{cache:'no-store',redirect:'manual',signal,headers:{Accept:'text/html'}},10000);
      const playerHtml=await boundedText(playerResponse);
      const published=parseStreamcenterPlayer(playerHtml);
      if(!published){const observed=await observedPublicPage(player,signal,purpose);if(observed)return observed;throw new Error('Streamcenter player did not publish HLS');}
      const {stream,url:hls}=published;
      const hlsResponse=await timedFetch(fetcher,hls,{cache:'no-store',redirect:'manual',signal,
        headers:{Accept:'text/html',Referer:player.href}},10000);
      const hlsHtml=await boundedText(hlsResponse);
      const manifest=publishedManifest(hlsHtml);
      if(!manifest){const observed=await observedPublicPage(new URL(hls),signal,purpose);if(observed)return observed;throw new Error('Streamcenter HLS source changed');}
      const address = new URL(manifest);
      const mediaSession={stream,host:address.hostname,referer:hls,fetcher};
      const root=streamcenterResource(manifest,mediaSession,'playlist');
      if (!root) throw new Error('Streamcenter HLS source is unsupported');
      return {root,player:{url:hls,referer:player.href},close() {}};
    },
  };
}
