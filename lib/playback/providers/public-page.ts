import { lookup } from 'node:dns/promises';
import { nativePlayback, type PublicMedia } from '../../../native/collector/bridge.cjs';
import { boundedText, playbackTraceId, ProviderCapacityError, ProviderDeferredError, ProviderNoFeedError, sanitizedRead, type PlayerDocument,type ProviderPurpose,type ProviderPlayback, type ProviderResource, type ResourceKind } from '../provider.ts';
import { wrapDlivePixelResource } from './streameast-pixel.ts';
import {probeFetch,probeHttpResponse,probeObserverLease,releaseObserverAfterClose} from '../probe-capacity.ts';

import {directPublicHttpsRequest,publicHttpsUrl as sportsurgeUrl,type ContinuousRead} from '../public-http.ts';
export {isPublicAddress,publicHttpsUrl as sportsurgeUrl} from '../public-http.ts';
export type Requester = (url: URL, signal: AbortSignal, headers: Headers, timeoutMs?: number,continuous?:ContinuousRead) => Promise<Response>;

const MAX_PAGE_BYTES = 1024 * 1024;
const HEADER_WAIT_MS = 10000;
const RESOURCE_READ_MS = 30000;
const MAX_REDIRECTS = 3;

function continuousRead():ContinuousRead{
  const buckets=Array<number>(60).fill(0);
  let second=Math.floor(Date.now()/1000),bytes=0,active=0;
  return {
    received(amount){
      const current=Math.floor(Date.now()/1000);
      for(let elapsed=second+1;elapsed<=Math.min(current,second+60);elapsed++){
        const index=elapsed%60;bytes-=buckets[index];buckets[index]=0;
      }
      second=current;bytes+=amount;buckets[current%60]+=amount;
      return bytes<=128*1024*1024;
    },
    acquire(){
      if(active>=4)throw new ProviderCapacityError();
      active++;let released=false;
      return ()=>{if(!released){released=true;active--;}};
    },
  };
}


export function publicHttpsRequest(url:URL,signal:AbortSignal,headers:Headers,
  resolveAddresses:(host:string)=>Promise<ReadonlyArray<{address:string;family:number}>>=host=>lookup(host,{all:true}),
  timeoutMs=10000,continuous?:ContinuousRead):Promise<Response> {
  return probeHttpResponse(signal,active=>directPublicHttpsRequest(url,active,headers,resolveAddresses,timeoutMs,continuous),continuous?undefined:timeoutMs);
}

export async function get(value: string, signal: AbortSignal, requester: Requester, referer?: URL, range?: string,
  timeoutMs?: number, userAgent='Mozilla/5.0',continuous?:ContinuousRead): Promise<{ url: URL; response: Response }> {
  let url = sportsurgeUrl(value);
  if (!url) throw new Error('Unsupported provider URL');
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const headers = new Headers({ 'User-Agent': userAgent, Accept: '*/*' });
    if (referer) {
      headers.set('Referer', referer.href);
      headers.set('Origin', referer.origin);
    }
    if (range) headers.set('Range', range);
    const response = await requester(url, signal, headers, timeoutMs,continuous);
    if (response.status < 300 || response.status > 399) return { url, response };
    const location = response.headers.get('location');
    await response.body?.cancel();
    if (!location) throw new Error('Provider redirect has no location');
    url = sportsurgeUrl(new URL(location, url).href);
    if (!url) throw new Error('Provider redirect is unsafe');
  }
  throw new Error('Provider redirected too many times');
}

export function hlsUrl(url: URL, response: Response): boolean {
  return response.ok && nativePlayback().observedMediaKind(url.href, response.headers.get('content-type') ?? '') === 'hls';
}

export function resource(value: URL, referer: URL, kind: ResourceKind, requester: Requester, userAgent='Mozilla/5.0',mode:'finite'|'progressive'='finite'): ProviderResource {
  const root = nativePlayback().publicMedia(value.href, null, kind === 'media', false);
  if (!root) throw new Error('Unsupported provider URL');
  return openResource(root, referer, kind, requester, userAgent, mode);
}

function openResource(value: PublicMedia, referer: URL, kind: ResourceKind, requester: Requester,
  userAgent: string, mode: 'finite' | 'progressive' = 'finite'): ProviderResource {
  let current = value.url;
  const continuous=mode==='progressive'?continuousRead():undefined;
  return {
    kind, identity: value.identity, hlsSequenceNamespace: value.hlsSequenceNamespace,
    async read({ signal, range }) {
      const result = await get(current, signal, requester, referer, range,
        kind === 'media' ? RESOURCE_READ_MS : HEADER_WAIT_MS, userAgent,continuous);
      current = result.url.href;
      const read = sanitizedRead(result.response);
      if (kind === 'playlist' && !hlsUrl(result.url, result.response)) {
        await result.response.body?.cancel();
        throw new Error('Provider did not return HLS');
      }
      return {...read,url:current};
    },
    resolve(reference, expected) {
      const child = nativePlayback().publicMedia(current, reference, expected === 'media', kind === 'playlist');
      return child ? openResource(child, referer, expected, requester, userAgent) : null;
    },
  };
}

type PublicObservation={kind:'page';destination:URL;embeddedEvent?:URL}|{kind:'streameast-server';
  serverUrl:URL;eventUrl:URL;sourceEventId:string;serverId:string};

function observedPlayer(value:unknown):PlayerDocument|undefined {
  if(!value||typeof value!=='object'||!('url' in value)||typeof value.url!=='string'||
    !('referer' in value)||typeof value.referer!=='string')return;
  return nativePlayback().observedPlayerDocument(value.url,value.referer)??undefined;
}

async function observedPublicRequest(request:PublicObservation, signal: AbortSignal,
  purpose: ProviderPurpose): Promise<ProviderPlayback | null> {
  const destination=request.kind==='page'?request.destination:request.serverUrl;
  const origin = process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;
  const token = process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  if (!origin || !token || !/^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(origin)) {
    if (purpose !== 'playback') throw new ProviderDeferredError(30000);
    return null;
  }
  const release=purpose!=='playback'?await probeObserverLease(signal):()=>{};
  let transferred=false;
  const captureStarted=Date.now();
  try {
  const response = await fetch(`${origin}/observe`, {
    method: 'POST', cache: 'no-store', redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(25000)]),
    headers: { 'Content-Type': 'application/json', 'x-sunday-control-token': token },
    body: JSON.stringify(request.kind==='page' ?
      {url:destination.href,purpose,traceId:playbackTraceId(),embeddedEventUrl:request.embeddedEvent?.href} :
      {url:destination.href,purpose,traceId:playbackTraceId(),selection:{kind:'streameast-server',eventUrl:request.eventUrl.href,
        sourceEventId:request.sourceEventId,serverId:request.serverId}}),
  });
  if (response.status === 404 || response.status === 503) {
    const body=await boundedText(response,1024,true).catch(()=>null);
    const outcome=body?nativePlayback().observerOutcome(body):null;
    if (response.status===404 && outcome?.kind==='no-feed') throw new ProviderNoFeedError(outcome.phase);
    if (response.status===503 && outcome?.kind==='incomplete') {
      const timings={captureMs:Math.min(300000,Date.now()-captureStarted)};
      if(outcome.player)return {root:null,player:outcome.player,timings,close(){}};
      throw new ProviderDeferredError(outcome.retryAfterMs,outcome.phase,outcome.reason,timings);
    }
    if (response.status===404) return null;
    throw new ProviderCapacityError();
  }
  if (!response.ok) {
    await response.body?.cancel();
    signal.throwIfAborted();
    if (response.status === 429) throw new ProviderCapacityError();
    if (response.status===408 || response.status>=500)
      throw new ProviderDeferredError(30000,'capture','upstream',{captureMs:Math.min(300000,Date.now()-captureStarted)});
    throw new Error('Browser observer failed');
  }
  const value: unknown = JSON.parse(await boundedText(response, 8192));
  if (!value || typeof value !== 'object' || !('url' in value) || typeof value.url !== 'string' ||
    !('referer' in value) || typeof value.referer !== 'string' ||
    !('userAgent' in value) || typeof value.userAgent !== 'string' || !/^[\x20-\x7e]{1,512}$/.test(value.userAgent) ||
    !('capability' in value) || typeof value.capability !== 'string' || !/^[a-f0-9-]{36}$/.test(value.capability)) throw new Error('Browser observation was invalid');
  const media = sportsurgeUrl(value.url);
  const referer = sportsurgeUrl(value.referer);
  if (!media || !referer) throw new Error('Browser observation was unsafe');
  const transport = 'transport' in value ? value.transport : undefined;
  if (transport !== undefined && (request.kind !== 'streameast-server' || transport !== 'dlive-pixel-gzip-ts'))
    throw new Error('Browser observation transport was invalid');
  const capability = value.capability;
  const progressive='kind'in value&&value.kind==='progressive';
  const dash='kind'in value&&value.kind==='dash';
  const container='kind'in value&&(value.kind==='flv'||value.kind==='mpegts')?value.kind:null;
  if('kind'in value&&!progressive&&!dash&&!container)throw new Error('Browser observation media kind was invalid');
  let closed = false;
  const requester:Requester = async (url, active, headers, timeoutMs,continuous) => {
    if (closed) throw new Error('Observed media session is closed');
    return probeFetch(fetch,`${origin}/media`, {
      method:'POST',cache:'no-store',redirect:'manual',signal:active,
      headers:{'Content-Type':'application/json','x-sunday-control-token':token},
      body:JSON.stringify({capability,url:url.href,range:headers.get('range') ?? undefined}),
    },continuous?undefined:timeoutMs);
  };
  const root = resource(media,referer,progressive?'media':dash?'dash':container??'playlist',requester,value.userAgent,progressive||container?'progressive':'finite');
  transferred=true;
  return {root:transport === 'dlive-pixel-gzip-ts' ? wrapDlivePixelResource(root) : root,
    timings:{captureMs:Math.min(300000,Date.now()-captureStarted)},
    player:'player' in value?observedPlayer(value.player):undefined,close(){
    if (closed) return;
    closed = true;
    releaseObserverAfterClose(async()=>{
      const response=await fetch(`${origin}/media/${capability}`,{method:'DELETE',redirect:'manual',
        signal:AbortSignal.timeout(5000),headers:{'x-sunday-control-token':token}});
      await response.body?.cancel();
      return response.ok||response.status===404;
    },release);
  }};
  } finally {if(!transferred)release();}
}

export function observedPublicPage(destination: URL, signal: AbortSignal,
  purpose: ProviderPurpose,embeddedEvent?:URL): Promise<ProviderPlayback | null> {
  return observedPublicRequest({kind:'page',destination,embeddedEvent},signal,purpose);
}

export function observedStreameastServerPage(choice:{serverUrl:URL;eventUrl:URL;sourceEventId:string;serverId:string},
  signal:AbortSignal,purpose:ProviderPurpose):Promise<ProviderPlayback|null> {
  return observedPublicRequest({kind:'streameast-server',...choice},signal,purpose);
}

export async function publishedPublicVideo(destination: URL, parent: URL, signal: AbortSignal,
  requester:Requester=(url,active,headers,timeoutMs)=>publicHttpsRequest(url,active,headers,undefined,timeoutMs)): Promise<ProviderPlayback | null> {
  const response=await requester(destination,signal,new Headers({
    'User-Agent':'Mozilla/5.0',Accept:'text/html,application/vnd.apple.mpegurl',Referer:parent.href,Origin:parent.origin,
  }),HEADER_WAIT_MS);
  if (hlsUrl(destination,response)) {
    await response.body?.cancel();
    return {root:resource(destination,parent,'playlist',requester),close(){}};
  }
  if (!response.ok || !/text\/html|application\/xhtml\+xml/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    return null;
  }
  const media = nativePlayback().publishedVideo(await boundedText(response, MAX_PAGE_BYTES), destination.href);
  return media ? {root: resource(new URL(media), destination, 'playlist', requester), close() {}} : null;
}
