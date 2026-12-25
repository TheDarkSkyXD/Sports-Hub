import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {CandidateSchema,type Reply} from '../lib/football/shared.ts';
import {readPresentation} from '../lib/playback/presentation.ts';
import {ProviderDeferredError} from '../lib/playback/provider.ts';
import {observedPublicPage} from '../lib/playback/providers/public-page.ts';
import {revokeSession} from '../lib/stream-relay.ts';
import {streamPresentation} from '../lib/stream-server.ts';

function observerEnvironment(t:TestContext,origin='http://127.0.0.1:9000'){
  const previousOrigin=process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;
  const previousToken=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=origin;
  process.env.SUNDAY_ROOM_CONTROL_TOKEN='fixture-token';
  t.after(()=>{
    if(previousOrigin===undefined)delete process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;
    else process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=previousOrigin;
    if(previousToken===undefined)delete process.env.SUNDAY_ROOM_CONTROL_TOKEN;
    else process.env.SUNDAY_ROOM_CONTROL_TOKEN=previousToken;
  });
}

for(const status of [408,500,502,504]){
  test(`observer HTTP ${status} defers capture and cancels its body once`,async t=>{
    observerEnvironment(t);
    let cancelled=0;
    t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream<Uint8Array>({cancel(){cancelled++;}}),{status}));
    for(const purpose of ['probe','playback'] as const){
      await assert.rejects(observedPublicPage(new URL('https://player.example/watch'),new AbortController().signal,purpose),error=>{
        assert.ok(error instanceof ProviderDeferredError);
        assert.equal(error.phase,'capture');
        assert.equal(error.reason,'upstream');
        assert.equal(error.retryAfterMs,30000);
        assert.ok(error.timings?.captureMs!==undefined);
        return true;
      });
    }
    assert.equal(cancelled,2);
  });

  test(`observer HTTP ${status} reaches the presentation consumer as a capture deferral`,async t=>{
    const server=createServer((_request,response)=>{
      response.writeHead(status,{'content-type':'text/html'});
      response.end('Browser observer failed');
    });
    await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
    t.after(async()=>{
      server.closeAllConnections();
      await new Promise<void>(resolve=>server.close(()=>resolve()));
    });
    const address=server.address();
    assert.ok(address&&typeof address!=='string');
    observerEnvironment(t,`http://127.0.0.1:${address.port}`);
    const sessionId=randomUUID();
    t.after(()=>revokeSession(sessionId));
    const candidate=CandidateSchema.parse({id:'gooz-57069',gameId:'ncaaf-123',label:'Gooz',sourceIds:['gooz'],
      observedAt:1,availability:{kind:'unknown'},locator:{provider:'gooz',playerId:'57069'}});
    const input={gameId:candidate.gameId,sessionId,candidateId:candidate.id,generation:'0',intent:'primary' as const,
      signal:new AbortController().signal};
    const send=async():Promise<Reply>=>({kind:'authorized',candidate,
      session:{id:sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:0,state:'active',graceEndsAt:null}});
    const response=await streamPresentation(input,{send,opener:async(_locator,signal,purpose)=>{
      const playback=await observedPublicPage(new URL('https://player.example/watch'),signal,purpose??'playback');
      assert.ok(playback);
      return playback;
    }});
    assert.equal(response.status,503);
    assert.equal(response.headers.get('Retry-After'),'30');
    const outcome=await readPresentation(response);
    assert.ok(outcome.kind==='deferred');
    assert.equal(outcome.reason,'upstream');
    assert.equal(outcome.phase,'capture');
    assert.equal(outcome.retryAfterMs,30000);
    assert.ok(outcome.timings?.captureMs!==undefined);
  });
}

for(const status of [400,401,403,429])test(`observer HTTP ${status} keeps its existing classification`,async t=>{
  observerEnvironment(t);
  let cancelled=0;
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream<Uint8Array>({cancel(){cancelled++;}}),{status}));
  await assert.rejects(observedPublicPage(new URL('https://player.example/watch'),new AbortController().signal,'probe'),
    status===429?{name:'ProviderCapacityError',retryAfterMs:2000}:{name:'Error',message:'Browser observer failed'});
  assert.equal(cancelled,1);
});

test('caller cancellation during observer response cleanup preserves its cause',async t=>{
  observerEnvironment(t);
  const controller=new AbortController();
  const reason=new DOMException('Cancelled by caller','AbortError');
  let cancelled=0;
  t.mock.method(globalThis,'fetch',async()=>new Response(new ReadableStream<Uint8Array>({cancel(){
    cancelled++;
    controller.abort(reason);
  }}),{status:502}));
  await assert.rejects(observedPublicPage(new URL('https://player.example/watch'),controller.signal,'probe'),error=>error===reason);
  assert.equal(cancelled,1);
});

test('observer completion, incomplete capture, and local capacity reach distinct provider results',async()=>{
  const replies=[
    {status:404,body:{kind:'no-feed',phase:'activation',reason:'offline'}},
    {status:503,body:{kind:'incomplete',phase:'capture',reason:'deadline',retryAfterMs:30000}},
    {status:503,body:{kind:'incomplete',phase:'capture',reason:'upstream-http',retryAfterMs:30000}},
    {status:503,body:null},
    {status:404,body:null},
    {status:503,body:{kind:'incomplete',phase:'capture',reason:'x'.repeat(2048),retryAfterMs:30000}},
  ];
  const server=createServer((_request,response)=>{
    const reply=replies.shift();
    assert.ok(reply);
    response.writeHead(reply.status,{'content-type':'application/json'});
    response.end(reply.body ? JSON.stringify(reply.body) : undefined);
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();
  assert.ok(address&&typeof address!=='string');
  const previousOrigin=process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;
  const previousToken=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=`http://127.0.0.1:${address.port}`;
  process.env.SUNDAY_ROOM_CONTROL_TOKEN='fixture-token';
  const observe=()=>observedPublicPage(new URL('https://player.example/watch'),new AbortController().signal,'probe');
  try {
    await assert.rejects(observe(),{name:'ProviderNoFeedError',phase:'activation'});
    await assert.rejects(observe(),{name:'ProviderDeferredError',phase:'capture',reason:'deadline',retryAfterMs:30000});
    await assert.rejects(observe(),{name:'ProviderDeferredError',phase:'capture',reason:'upstream-http',retryAfterMs:30000});
    await assert.rejects(observe(),{name:'ProviderCapacityError',retryAfterMs:2000});
    assert.equal(await observe(),null);
    await assert.rejects(observe(),{name:'ProviderCapacityError',retryAfterMs:2000});
    assert.equal(replies.length,0);
  }finally{
    if(previousOrigin===undefined)delete process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;
    else process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=previousOrigin;
    if(previousToken===undefined)delete process.env.SUNDAY_ROOM_CONTROL_TOKEN;
    else process.env.SUNDAY_ROOM_CONTROL_TOKEN=previousToken;
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});
