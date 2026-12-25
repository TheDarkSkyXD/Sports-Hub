import { nativePlayback, playbackUrl, publishedFrame } from '../../../native/collector/bridge.cjs';
import { signedResource } from './edgestream.ts';
import type { CandidateLocator } from '../../football/shared.ts';
import {scopedFetch,timedFetch} from '../probe-capacity.ts';
import { boundedText, type PlaybackProvider } from '../provider.ts';
import {observedPublicPage} from './public-page.ts';

type WikisportLocator=Extract<CandidateLocator,{provider:'wikisport'}>;

export function wikisportProvider(fetcher:typeof fetch=scopedFetch):PlaybackProvider<WikisportLocator> {
  return {provider:'wikisport',async open(locator,signal,purpose='playback') {
    const wrapper=playbackUrl(JSON.stringify(locator), 'player');
    const response=await timedFetch(fetcher,wrapper,{cache:'no-store',redirect:'manual',signal,headers:{Accept:'text/html'}},15000);
    const player=publishedFrame('wikisport', await boundedText(response));
    if(!player)throw new Error('Wikisport player did not publish supported HLS');
    const bootstrap=await timedFetch(fetcher,player.url,{cache:'no-store',redirect:'manual',signal,
      headers:{Accept:'text/html',Referer:wrapper}},15000);
    const manifests=nativePlayback().wikiManifests(await boundedText(bootstrap), player.stream);
    for(const manifest of manifests) {
      const address = URL.parse(manifest);
      if (!address) continue;
      const root = signedResource(manifest, {stream: player.stream, host: address.hostname, referer: player.url, fetcher}, 'playlist', 'wikisport');
      if(!root)continue;
      try {
        const response=await root.read({signal});
        await response.body?.cancel();
        if(response.status===200)return {root,player:{url:player.url,referer:wrapper},close(){}};
      } catch {signal.throwIfAborted();}
    }
    const observed=await observedPublicPage(new URL(player.url),signal,purpose);if(observed)return observed;
    throw new Error('Wikisport HLS source changed');
  }};
}
