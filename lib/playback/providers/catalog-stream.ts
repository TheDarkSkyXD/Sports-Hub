import { z } from 'zod';
import { CATALOG_SNAPSHOT_MS, createCatalogReader } from './catalog-read.ts';
import type { CandidateLocator } from '../../football/shared.ts';
import type { PlaybackProvider, ProviderPlayback, ProviderResource, ProviderPurpose } from '../provider.ts';
import { boundedText } from '../provider.ts';
import { get, observedPublicPage, publicHttpsRequest, resource, type Requester } from './public-page.ts';
import {validLiveRelay} from './catalog-stream-policy.ts';
import {createPlaybackCatalog, nativePlayback, publishedFrame, type NativePlaybackCatalog} from '../../../native/collector/bridge.cjs';
import {signedResource} from './edgestream.ts';
import {wrapStreamFreeMedia} from './streameast-pixel.ts';
import {nativeDomain} from '../../football/domain/native.ts';

type Locator=Extract<CandidateLocator,{provider:'catalog-stream'}>;
const playerMedia = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('streamfree'), metadata:z.string()}),
  z.object({kind:z.literal('rockyvideo')}),
]);
const selection=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('request'),url:z.string()}),
  z.object({kind:z.literal('player'),url:z.string(),media:playerMedia.nullable()}),
  z.object({kind:z.literal('page'),url:z.string(),embeddedEvent:z.string().nullable(),directPlayer:z.boolean()}),
  z.object({kind:z.literal('playlist'),url:z.string(),relay:z.string().nullable()}),
]);
type Observe=(destination:URL,signal:AbortSignal,purpose:ProviderPurpose,embeddedEvent?:URL)=>Promise<ProviderPlayback|null>;

export function durableCatalogStream(locator:Locator):boolean {
  return nativeDomain('durableCatalogStream',[locator],z.boolean());
}

export function catalogStreamProvider(requester:Requester=(url,signal,headers,timeoutMs)=>
  publicHttpsRequest(url,signal,headers,undefined,timeoutMs),observe:Observe=observedPublicPage):PlaybackProvider<Locator>&{link(locator:Locator,signal:AbortSignal):Promise<URL>} {
  const catalog = createCatalogReader<NativePlaybackCatalog>();
  const streams = createCatalogReader<string>();
  async function read(url:string,signal:AbortSignal,referer?:URL):Promise<string>{
    const result=await get(url,signal,requester,referer);
    if(!result.response.ok)await boundedText(result.response,2*1024*1024);
    if(result.url.href!==url||!/application\/json/i.test(result.response.headers.get('content-type')||'')){
      await result.response.body?.cancel();throw new Error('Catalog stream response changed');
    }
    return boundedText(result.response,2*1024*1024);
  }
  async function directPlaylist(player:URL, media:z.infer<typeof playerMedia>, signal:AbortSignal) {
    const pending = new AbortController();
    const timeoutMs = media.kind === 'rockyvideo' ? 3000 : 1200;
    const active = AbortSignal.any([signal, pending.signal, AbortSignal.timeout(timeoutMs)]);
    async function document(url:URL, referer?:URL) {
      const headers = new Headers({Accept:'text/html', 'User-Agent':'Mozilla/5.0'});
      if (referer) headers.set('Referer', referer.href);
      const response = await requester(url, active, headers, timeoutMs);
      if (!/^text\/html(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        await response.body?.cancel();
        throw new Error('Player response changed');
      }
      const page = await boundedText(response, referer ? 1024 * 1024 : 256 * 1024);
      active.throwIfAborted();
      return page;
    }
    try {
      if (media.kind === 'rockyvideo') {
        const frame = publishedFrame('rockyvideo', await document(player));
        if (!frame) return null;
        const page = await document(new URL(frame.url), player);
        const address = nativePlayback().rockyManifest(page, frame.stream, Date.now());
        if (!address) return null;
        const fetcher: typeof fetch = (input, init) => requester(
          new URL(input instanceof Request ? input.url : input), init?.signal ?? signal, new Headers(init?.headers), 10_000);
        return signedResource(address, {stream:frame.stream, host:new URL(address).hostname,
          referer:frame.url, fetcher}, 'playlist', 'rockyvideo');
      }
      const [page, route] = await Promise.all([
        document(player),
        read(media.metadata, active, player),
      ]);
      active.throwIfAborted();
      const address = nativePlayback().streamFreePlaylist(player.href, page, route, Date.now());
      return address ? wrapStreamFreeMedia(resource(new URL(address), player, 'playlist', requester)) : null;
    } catch {
      signal.throwIfAborted();
      return null;
    } finally {
      pending.abort();
    }
  }
  async function selected(locator:Locator,signal:AbortSignal,purpose:ProviderPurpose){
    const catalogUrl=nativeDomain('catalogPlaybackUrl',[locator],z.string().nullable());
    if(!catalogUrl)throw new Error('Unsupported catalog stream');
    const data = await catalog(`${purpose}:${catalogUrl}`, signal, async active =>
      createPlaybackCatalog(catalogUrl, await read(catalogUrl, active)), purpose === 'playback' ? 0 : CATALOG_SNAPSHOT_MS);
    const input=JSON.stringify(locator);
    let stream=selection.parse(JSON.parse(data.select(input)));
    if(stream.kind==='request'){
      const url = stream.url;
      const body = purpose === 'verification' ? await streams(url, signal, active => read(url, active)) : await read(url, signal);
      stream=selection.parse(JSON.parse(data.select(input,body)));
      if(stream.kind==='request')throw new Error('Catalog stream selection changed');
    }
    signal.throwIfAborted();
    return {stream,catalogUrl};
  }
  return {provider:'catalog-stream',async link(locator,signal){
    return new URL((await selected(locator,signal,'playback')).stream.url);
  },async open(locator,signal,purpose='playback'){
    const {stream,catalogUrl}=await selected(locator,signal,purpose);
    const destination=new URL(stream.url);
    if(stream.kind==='player'||(stream.kind==='page' && stream.directPlayer && purpose!=='probe')){
      const root = stream.kind==='player' && stream.media && purpose!=='probe'
        && (purpose==='verification' || stream.media.kind==='rockyvideo')
        ? await directPlaylist(destination, stream.media, signal) : null;
      return {root,player:{url:stream.url,referer:catalogUrl},close(){}};
    }
    if(stream.kind==='playlist'){
      let active=resource(destination,new URL(catalogUrl),'playlist',requester);
      const relay=stream.relay;
      const root:ProviderResource={kind:'playlist',identity:destination.href,
        async read(input){
          try{return await active.read(input);}catch(error){
            if(input.signal.aborted||!relay||!validLiveRelay(relay,destination.href))throw error;
            active=resource(new URL(relay),new URL(catalogUrl),'playlist',requester);
            return active.read(input);
          }
        },
        resolve(reference,expected){return active.resolve(reference,expected);},
      };
      return {root,close(){}};
    }
    const playback=await observe(destination,signal,purpose,stream.embeddedEvent?new URL(stream.embeddedEvent):undefined);
    if(!playback)throw new Error('Catalog stream did not publish supported media');
    return playback;
  }};
}
