import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {CandidateSchema,type Reply} from '../lib/football/shared.ts';
import {readPresentation} from '../lib/playback/presentation.ts';
import {boundedText,ProviderDeferredError,ProviderHttpError} from '../lib/playback/provider.ts';
import {streameastProvider} from '../lib/playback/providers/streameast.ts';
import {streamcenterProvider} from '../lib/playback/providers/streamcenter.ts';
import {revokeSession} from '../lib/stream-relay.ts';
import {streamPresentation} from '../lib/stream-server.ts';

const locator={provider:'streameast' as const,channelId:'1'};

test('a non-JSON StreamCenter API outage remains a temporary acquisition failure',async()=>{
  const provider=streamcenterProvider(async()=>new Response('Busy',{status:503,
    headers:{'Content-Type':'text/html','Retry-After':'90'}}));
  await assert.rejects(provider.link({provider:'streamcenter',eventId:'401870001',linkId:randomUUID()},
    new AbortController().signal),error=>error instanceof ProviderDeferredError&&error.reason==='upstream'&&error.retryAfterMs===90000);
});

test('a temporary player-page response reaches the presentation consumer as an upstream deferral',async()=>{
  const sessionId=randomUUID();
  const candidate=CandidateSchema.parse({id:'streameast-1',gameId:'ncaaf-123',label:'StreamEast',sourceIds:['streameast'],
    observedAt:1,availability:{kind:'unknown'},locator});
  const input={gameId:candidate.gameId,sessionId,candidateId:candidate.id,generation:'0',intent:'primary' as const,
    signal:new AbortController().signal};
  const send=async():Promise<Reply>=>({kind:'authorized',candidate,
    session:{id:sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:0,state:'active',graceEndsAt:null}});
  const provider=streameastProvider(async()=>new Response('Busy',{status:503,headers:{'Retry-After':'90'}}));
  try{
    const response=await streamPresentation(input,{send,opener:(_locator,signal)=>provider.open(locator,signal)});
    assert.equal(response.status,503);
    assert.deepEqual(await readPresentation(response),{kind:'deferred',reason:'upstream',phase:'resolution',retryAfterMs:90000});
  }finally{revokeSession(sessionId);}
});

for(const status of [408,425,429,500,502,503,504])test(`player-page HTTP ${status} defers with a bounded retry`,async()=>{
  const provider=streameastProvider(async()=>new Response('Temporary',{status,headers:{'Retry-After':'900'}}));
  await assert.rejects(provider.open(locator,new AbortController().signal),error=>
    error instanceof ProviderDeferredError&&error.phase==='resolution'&&error.reason==='upstream'&&error.retryAfterMs===120000);
});

for(const status of [403,404])test(`player-page HTTP ${status} stays conclusive`,async()=>{
  const provider=streameastProvider(async()=>new Response('Denied',{status}));
  await assert.rejects(provider.open(locator,new AbortController().signal),error=>
    error instanceof ProviderHttpError&&error.status===status);
});

test('a missing or invalid retry header uses the bounded default',async()=>{
  for(const retryAfter of [null,'Infinity','-5']){
    const response=new Response(null,{status:503,headers:retryAfter===null?{}:{'Retry-After':retryAfter}});
    await assert.rejects(boundedText(response),error=>error instanceof ProviderDeferredError&&error.retryAfterMs===30000);
  }
});

test('an explicitly readable error body remains available to its caller',async()=>{
  assert.equal(await boundedText(new Response('diagnostic',{status:503}),1024,true),'diagnostic');
});

test('a rejected page response cancels its body',async()=>{
  let cancelled=0;
  const body=new ReadableStream<Uint8Array>({cancel(){cancelled++;}});
  await assert.rejects(boundedText(new Response(body,{status:503})),ProviderDeferredError);
  assert.equal(cancelled,1);
});

test('an aborted provider fetch keeps its abort reason',async()=>{
  const controller=new AbortController();
  const reason=new DOMException('Cancelled by caller','AbortError');
  const provider=streameastProvider(async(_input,init)=>new Promise<Response>((_resolve,reject)=>{
    init?.signal?.addEventListener('abort',()=>reject(init.signal?.reason),{once:true});
  }));
  const pending=provider.open(locator,controller.signal);
  controller.abort(reason);
  await assert.rejects(pending,error=>error===reason);
});
