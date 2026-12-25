import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Candidate,Reply} from '../lib/football/shared.ts';
import {readPresentation} from '../lib/playback/presentation.ts';
import {ProviderDeferredError,ProviderHttpError} from '../lib/playback/provider.ts';
import {validLiveRelay,validStreamTarget} from '../lib/playback/providers/catalog-stream-policy.ts';
import {resource,type Requester} from '../lib/playback/providers/public-page.ts';
import {revokeSession} from '../lib/stream-relay.ts';
import {streamIndex,streamPresentation} from '../lib/stream-server.ts';

const now=1792961800000;

function relayFixture(){
  const media=`https://lb18.strmd.st/secure/${'s'.repeat(32)}/hotel/stream/fixture/1/playlist.m3u8`;
  const relay=new URL('https://api.kultsport.com/api/hls/playlist.m3u8');
  relay.search=new URLSearchParams({url:media,exp:String(now+60000),sig:'s'.repeat(43)}).toString();
  return {media,relay};
}

test('the captured three-field LiveSportPro relay shape admits its matching direct HLS target',context=>{
  context.mock.method(Date,'now',()=>now);
  const {media,relay}=relayFixture();
  assert.equal(validStreamTarget('livesportpro','sp:hotel','fixture',1,media),true);
  assert.equal(validLiveRelay(relay.href,media),true);
});

test('the legacy four-field relay still admits the fixed referer',context=>{
  context.mock.method(Date,'now',()=>now);
  const {media,relay}=relayFixture();
  relay.searchParams.set('referer','https://exposestrat.com/');
  assert.equal(validLiveRelay(relay.href,media),true);
});

const malformedRelays:ReadonlyArray<{name:string;change:(relay:URL)=>string}>=[
  {name:'insecure origin',change:relay=>{relay.protocol='http:';return relay.href;}},
  {name:'unrelated origin',change:relay=>{relay.hostname='example.com';return relay.href;}},
  {name:'lookalike origin',change:relay=>{relay.hostname+='.example';return relay.href;}},
  {name:'wrong path',change:relay=>{relay.pathname='/api/hls/other.m3u8';return relay.href;}},
  {name:'username',change:relay=>{relay.username='fixture';return relay.href;}},
  {name:'password',change:relay=>{relay.password='fixture';return relay.href;}},
  {name:'port',change:relay=>{relay.port='8443';return relay.href;}},
  {name:'fragment',change:relay=>{relay.hash='fixture';return relay.href;}},
  {name:'noncanonical host',change:relay=>relay.href.replace('api.kultsport.com','API.KULTSPORT.COM')},
  {name:'noncanonical default port',change:relay=>relay.href.replace('api.kultsport.com','api.kultsport.com:443')},
  {name:'noncanonical path',change:relay=>relay.href.replace('/api/hls/','/api/./hls/')},
  {name:'extra field',change:relay=>{relay.searchParams.set('extra','fixture');return relay.href;}},
  {name:'wrong referer',change:relay=>{relay.searchParams.set('referer','https://example.com/');return relay.href;}},
  {name:'empty referer',change:relay=>{relay.searchParams.set('referer','');return relay.href;}},
  {name:'referer without trailing slash',change:relay=>{relay.searchParams.set('referer','https://exposestrat.com');return relay.href;}},
  {name:'mismatched target',change:relay=>{relay.searchParams.set('url','https://example.com/playlist.m3u8');return relay.href;}},
  {name:'expired expiry',change:relay=>{relay.searchParams.set('exp',String(now-1));return relay.href;}},
  {name:'expiry at current time',change:relay=>{relay.searchParams.set('exp',String(now));return relay.href;}},
  {name:'short expiry',change:relay=>{relay.searchParams.set('exp','1234567890');return relay.href;}},
  {name:'long expiry',change:relay=>{relay.searchParams.set('exp','12345678901234');return relay.href;}},
  {name:'nonnumeric expiry',change:relay=>{relay.searchParams.set('exp','future');return relay.href;}},
  {name:'short signature',change:relay=>{relay.searchParams.set('sig','s'.repeat(19));return relay.href;}},
  {name:'long signature',change:relay=>{relay.searchParams.set('sig','s'.repeat(201));return relay.href;}},
  {name:'invalid signature alphabet',change:relay=>{relay.searchParams.set('sig','+'.repeat(43));return relay.href;}},
  ...['url','exp','sig'].flatMap(key=>[
    {name:`missing ${key}`,change:(relay:URL)=>{relay.searchParams.delete(key);return relay.href;}},
    {name:`empty ${key}`,change:(relay:URL)=>{relay.searchParams.set(key,'');return relay.href;}},
    {name:`duplicate ${key}`,change:(relay:URL)=>{relay.searchParams.append(key,relay.searchParams.get(key)??'');return relay.href;}},
  ]),
  {name:'duplicate referer',change:relay=>{
    relay.searchParams.append('referer','https://exposestrat.com/');
    relay.searchParams.append('referer','https://exposestrat.com/');return relay.href;
  }},
  {name:'extra legacy field',change:relay=>{
    relay.searchParams.set('referer','https://exposestrat.com/');relay.searchParams.set('extra','fixture');return relay.href;
  }},
  {name:'invalid URL',change:()=> 'not a URL'},
];

for(const {name,change} of malformedRelays)test(`LiveSportPro relay rejects ${name}`,context=>{
  context.mock.method(Date,'now',()=>now);
  const {media,relay}=relayFixture();
  assert.equal(validLiveRelay(change(relay),media),false);
});

function playlistResource(requester:Requester){
  return resource(new URL('https://media.example/playlist.m3u8'),new URL('https://player.example/'),'playlist',requester);
}

function htmlResponse(status:number){
  let cancelled=0;
  const body=new ReadableStream<Uint8Array>({cancel(){cancelled++;}});
  return {response:new Response(body,{status,headers:{'Content-Type':'text/html','Retry-After':'90'}}),
    cancelled:()=>cancelled};
}

for(const status of [503,403,404])test(`playlist resource classifies HTTP ${status} before HTML and cancels its body`,async()=>{
  const fixture=htmlResponse(status);
  const root=playlistResource(async()=>fixture.response);
  await assert.rejects(root.read({signal:new AbortController().signal}),error=>status===503?
    error instanceof ProviderDeferredError&&error.phase==='replay'&&error.retryAfterMs===90000:
    error instanceof ProviderHttpError&&error.status===status);
  assert.equal(fixture.cancelled(),1);
});

for(const status of [503,403,404,200])test(`HTTP ${status} HTML survives the real resource and presentation consumer boundary`,async()=>{
  const sessionId=randomUUID();
  const candidate:Candidate={id:'one',gameId:'100',label:'One',sourceIds:['fixture'],observedAt:1,
    locator:{provider:'gooz',playerId:'1'}};
  const input={gameId:candidate.gameId,sessionId,candidateId:candidate.id,generation:'0',intent:'primary' as const,
    signal:new AbortController().signal};
  const send=async():Promise<Reply>=>({kind:'authorized',candidate,
    session:{id:sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:0,state:'active',graceEndsAt:null}});
  const fixture=htmlResponse(status);
  let reads=0;
  const root=playlistResource(async()=>{reads++;return fixture.response;});
  try{
    const presentation=await readPresentation(await streamPresentation(input,{send,opener:async()=>({root,close(){}})}));
    assert.equal(presentation.kind,'ready');
    assert.equal(reads,0);
    const response=await streamIndex(input.gameId,sessionId,input.candidateId,'0',input.signal,send);
    assert.equal(response.status,status===200?502:status);
    assert.equal(response.headers.get('Retry-After'),status===503?'90':null);
    assert.deepEqual(await readPresentation(response),status===503?
      {kind:'deferred',reason:'upstream',phase:'replay',retryAfterMs:90000}:
      {kind:'unavailable',reason:status===403?'blocked':status===404?'not-found':'upstream',phase:'replay'});
    assert.equal(reads,1);
    assert.equal(fixture.cancelled(),1);
  }finally{revokeSession(sessionId);}
});

test('a successful HTML response is still rejected as non-HLS and cleaned up',async()=>{
  const fixture=htmlResponse(200);
  await assert.rejects(playlistResource(async()=>fixture.response).read({signal:new AbortController().signal}),
    /Provider did not return HLS/);
  assert.equal(fixture.cancelled(),1);
});

test('caller cancellation keeps its original reason through the playlist resource read',async()=>{
  const controller=new AbortController();
  const reason=new DOMException('Cancelled by caller','AbortError');
  const root=playlistResource(async(_url,signal)=>new Promise<Response>((_resolve,reject)=>{
    assert.equal(signal,controller.signal);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const pending=root.read({signal:controller.signal});
  controller.abort(reason);
  await assert.rejects(pending,error=>error===reason);
});
