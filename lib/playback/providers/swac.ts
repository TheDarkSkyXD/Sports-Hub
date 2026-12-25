import {z} from 'zod';
import {nativeDomain} from '../../football/domain/native.ts';
import type {CandidateLocator} from '../../football/shared.ts';
import {parseSwacEvent,swacApiUrl} from './swac-catalog.ts';
import {boundedText,sanitizedRead,type PlaybackProvider,type ProviderResource,type ResourceKind} from '../provider.ts';
import {publicHttpsRequest,type Requester} from './public-page.ts';

type SwacLocator = Extract<CandidateLocator, {provider: 'swac'}>;
const mediaScope = z.object({url: z.string(), asset: z.string(), channel: z.string()});
type MediaScope = z.infer<typeof mediaScope>;

function permitted(url: URL, scope: MediaScope, kind: ResourceKind) {
  return nativeDomain('validSwacResource', [url.href, scope.asset, scope.channel, kind], z.boolean());
}

function swacResource(url:URL,scope:MediaScope,kind:ResourceKind,requester:Requester):ProviderResource {
  return {
    kind,identity:url.href,
    async read({signal,range}){
      const headers=new Headers({Accept:kind==='playlist'?'application/vnd.apple.mpegurl':'video/MP2T'});
      if(range){if(!/^bytes=(?:\d+-\d*|-\d+)$/.test(range))throw new Error('Unsupported media range');headers.set('Range',range);}
      let address=url;
      for(let hop=0;hop<=3;hop++){
        const response=await requester(address,signal,headers,30000);
        if([301,302,303,307,308].includes(response.status)){
          const location=response.headers.get('location');await response.body?.cancel();
          if(!location || hop===3)throw new Error('Unsupported SWAC media redirect');
          const next=new URL(location,address);
          if(!permitted(next,scope,kind))throw new Error('Unsupported SWAC media redirect');
          address=next;continue;
        }
        return sanitizedRead(response);
      }
      throw new Error('SWAC redirect limit');
    },
    resolve(reference,expected){
      try{const next=new URL(reference,url);return permitted(next,scope,expected)?swacResource(next,scope,expected,requester):null;}catch{return null;}
    },
  };
}

export function swacProvider(requester:Requester=(url,signal,headers,timeout)=>publicHttpsRequest(url,signal,headers,undefined,timeout)):PlaybackProvider<SwacLocator> {
  return {
    provider:'swac',
    async open(locator,signal){
      const read=async(command:'getVideo'|'getVideoUrls'):Promise<string>=>{
        const response=await requester(new URL(swacApiUrl(command,locator.eventId)),signal,
          new Headers({Accept:'application/json'}),10000);
        return boundedText(response);
      };
      const event = parseSwacEvent(await read('getVideo'));
      if (!event || event.eventId !== locator.eventId) throw new Error('SWAC event is not live free football');
      if (event.goLiveAt > Date.now()) throw new Error('SWAC broadcast has not started');
      signal.throwIfAborted();
      const body = await read('getVideoUrls');
      signal.throwIfAborted();
      const scope = nativeDomain('swacMedia', [event.eventId, event.kickoff, body], mediaScope);
      return {root: swacResource(new URL(scope.url), scope, 'playlist', requester), close() {}};
    },
  };
}
