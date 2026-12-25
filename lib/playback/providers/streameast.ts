import {publishedFrame} from '../../../native/collector/bridge.cjs';
import type { CandidateLocator } from '../../football/shared.ts';
import {scopedFetch,timedFetch} from '../probe-capacity.ts';
import { boundedText, type PlaybackProvider, type ProviderPlayback } from '../provider.ts';
import { signedResource, publishedManifest } from './edgestream.ts';
import {observedPublicPage} from './public-page.ts';

type StreameastLocator=Extract<CandidateLocator,{provider:'streameast'}>;

export const parseStreameastPlayer = publishedFrame.bind(null, 'streameast');

export function streameastProvider(fetcher:typeof fetch=scopedFetch):PlaybackProvider<StreameastLocator> {
  return {provider:'streameast',async open(locator,signal,purpose='playback'):Promise<ProviderPlayback> {
    const player=`https://streame.center/stream-east/ch${locator.channelId}.php`;
    const playerResponse=await timedFetch(fetcher,player,{cache:'no-store',redirect:'manual',signal,headers:{Accept:'text/html'}},10000);
    const playerHtml=await boundedText(playerResponse);
    const published=parseStreameastPlayer(playerHtml);
    if(!published){const observed=await observedPublicPage(new URL(player),signal,purpose);if(observed)return observed;throw new Error('StreamEast player did not publish supported HLS');}
    const hlsResponse=await timedFetch(fetcher,published.url,{cache:'no-store',redirect:'manual',signal,
      headers:{Accept:'text/html',Referer:player}},10000);
    const hlsHtml=await boundedText(hlsResponse);
    const manifest=publishedManifest(hlsHtml);
    if(!manifest){const observed=await observedPublicPage(new URL(published.url),signal,purpose);if(observed)return observed;throw new Error('StreamEast HLS source changed');}
    const address=new URL(manifest);
    const root=signedResource(manifest,{stream:published.stream,host:address.hostname,referer:published.url,fetcher},'playlist');
    if(!root)throw new Error('StreamEast HLS source is unsupported');
    return {root,player:{url:published.url,referer:player},close(){}};
  }};
}
