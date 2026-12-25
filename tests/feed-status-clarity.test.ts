import assert from 'node:assert/strict';
import {test} from 'node:test';
import {z} from 'zod';
import {candidateEvidence,createInventoryPoller,createSourceReader,feedPollDelay,watchRoomFeeds} from '../components/source-inventory-view.ts';
import type {CandidateSummary,FeedHealth} from '../lib/football/shared.ts';

const at=Date.parse('2026-10-21T17:00:00Z');
const candidate=(id:string,availability:CandidateSummary['availability']):CandidateSummary=>({
  id,gameId:'game-1',label:id,sourceIds:['source-1'],observedAt:at,availability,
});
const failed=candidate('failed',{kind:'unavailable',reason:'playback',checkedAt:at,retryAt:at+300_000});

test('a cooldown deadline establishes retry eligibility rather than a promised start time',()=>{
  const deferred=candidate('deferred',{kind:'checking',progress:{
    kind:'deferred',since:at,retryAt:at+30_000,phase:'replay',reason:'timeout',
  }});
  assert.match(candidateEvidence(deferred,at),/Retry eligible in 30s/);
  assert.match(candidateEvidence(deferred,at+30_000),/Waiting for a playback check · Eligible 0s ago/);
  assert.match(candidateEvidence(deferred,at+92_000),/Waiting for a playback check · Eligible 1m 2s ago/);
  assert.match(candidateEvidence(failed,at),/Retry eligible in 5m 0s/);
  assert.match(candidateEvidence(failed,at+300_000),/Retry due/);
});

function nativeHealth(kind:keyof FeedHealth['counts'],nextRetryAt:number|null=null):FeedHealth {
  return {counts:{available:0,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0,[kind]:1},nextRetryAt,
    status:kind==='unavailable'?{kind,checkedAt:at,retryAt:nextRetryAt??at}:{kind,count:1}};
}

test('polling follows returned native counts and bounded eligibility deadlines',()=>{
  const delay=(health:FeedHealth[],collecting=false)=>feedPollDelay({health,collecting},at);
  assert.equal(delay([nativeHealth('available')]),30_000);
  assert.equal(delay([nativeHealth('waiting')]),15_000);
  assert.equal(delay([nativeHealth('queued')]),3000);
  assert.equal(delay([nativeHealth('active')]),3000);
  assert.equal(delay([nativeHealth('deferred',at+20_000)]),20_000);
  assert.equal(delay([nativeHealth('deferred',at+100)]),1000);
  assert.equal(delay([nativeHealth('deferred',at-1000)]),5000);
  assert.equal(delay([nativeHealth('unavailable',at+300_000)]),30_000);
  assert.equal(delay([nativeHealth('available')],true),3000);
  assert.equal(delay([nativeHealth('available'),nativeHealth('deferred',at+8000)]),8000);
});

test('source polling reuses validated JSON and ignores tags on invalid responses',async()=>{
  const versions=[
    new Response(null,{status:304}),
    Response.json({games:2},{headers:{etag:'"first"'}}),
    Response.json({games:'bad'},{headers:{etag:'"bad"'}}),
    new Response(null,{status:304,headers:{etag:'"first"'}}),
    Response.json({games:3},{headers:{etag:'"second"'}}),
  ];
  const tags:(string|null)[]=[];
  const read=createSourceReader('/api/sources',z.object({games:z.number()}),async(_url,options)=>{
    tags.push(new Headers(options?.headers).get('if-none-match'));
    const response=versions.shift();assert.ok(response);return response;
  });
  const {signal}=new AbortController();
  await assert.rejects(read(signal),/unavailable/);
  const original=await read(signal);
  assert.deepEqual(original,{games:2});
  await assert.rejects(read(signal),/changed/);
  assert.strictEqual(await read(signal),original);
  assert.deepEqual(await read(signal),{games:3});
  assert.deepEqual(tags,[null,null,'"first"','"first"','"first"']);
});

test('the room listens from its last snapshot and only refreshes for newer proof', async () => {
  const responses = [{kind:'ok'}, {kind:'feed-ready',revision:11}, {kind:'feed-ready',revision:11}];
  const calls: unknown[] = [];
  let reads = 0;
  await watchRoomFeeds(9, new AbortController().signal, async () => { reads++; }, async (url, init) => {
    assert.equal(url, '/api/sources');
    assert.equal(init?.method, 'POST');
    calls.push(JSON.parse(String(init?.body)));
    const next = responses.shift();
    assert.ok(next);
    return Response.json(next);
  });
  assert.deepEqual(calls, [9, 9, 11].map(after => ({kind: 'wait-for-feed', after})));
  assert.equal(reads, 1);
});

test('a proof published during a room read schedules exactly one newer read', async () => {
  const first = Promise.withResolvers<number>();
  let reads = 0;
  const poller = createInventoryPoller(async () => ++reads === 1 ? first.promise : 30_000);
  try {
    const pending = poller.refresh();
    await Promise.resolve();
    const ready = [poller.refreshAfterChange(), poller.refreshAfterChange()];
    assert.equal(reads, 1);
    first.resolve(30_000);
    await Promise.all([pending, ...ready]);
    assert.equal(reads, 2);
    poller.stop();
    await poller.refreshAfterChange();
    assert.equal(reads, 2);
  } finally {
    poller.stop();
  }
});

test('slow reads finish before another poll and manual refreshes share the healthy read',async context=>{
  context.mock.timers.enable({apis:['setTimeout']});
  const first=Promise.withResolvers<number>();
  const second=Promise.withResolvers<number>();
  const signals:AbortSignal[]=[];
  let reads=0;
  const poller=createInventoryPoller(signal=>{
    signals.push(signal);
    reads++;
    return reads===1?first.promise:second.promise;
  });
  context.mock.timers.tick(0);
  await Promise.resolve();
  assert.equal(reads,1);
  const refresh=poller.refresh();
  assert.strictEqual(poller.refresh(),refresh);
  context.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(reads,1);
  assert.equal(signals[0].aborted,false);
  first.resolve(3000);
  await refresh;
  context.mock.timers.tick(2999);
  await Promise.resolve();
  assert.equal(reads,1);
  context.mock.timers.tick(1);
  await Promise.resolve();
  assert.equal(reads,2);
  const pending=poller.refresh();
  poller.stop();
  assert.equal(signals[1].aborted,true);
  second.resolve(3000);
  await pending;
  context.mock.timers.tick(60_000);
  await Promise.resolve();
  assert.equal(reads,2);
});
