import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {CandidateSchema,type Reply} from '../lib/football/shared.ts';
import {streamPresentation} from '../lib/stream-server.ts';
import {openGeneration,revokeSession,streamSignal} from '../lib/stream-relay.ts';
import fixture from './fixtures/source-api-review.json' with {type:'json'};
import {streamcenterProvider} from '../lib/playback/providers/streamcenter.ts';

const candidate=CandidateSchema.parse({id:'one',gameId:'nfl-1',label:'One',sourceIds:['gooz'],observedAt:1,
  locator:{provider:'gooz',playerId:'57069'}});
const player={url:'https://gooz.aapmains.net/new-stream-embed/57069',referer:'https://gooz.aapmains.net/new-stream-embed/57069'};

test('verification uses the provider player directly and still requires a current API selection', async () => {
  const requests: string[] = [];
  const streams = 'https://streamcenter.st/api/stream/iframe/event-espn-league-football-college-football-401862800';
  const matches = 'https://streamcenter.st/api/matches/football';
  let published = true;
  const streamcenter = streamcenterProvider(async url => {
    requests.push(String(url));
    if (String(url) === matches) return Response.json(fixture.matches);
    if (String(url) === streams) return Response.json(published ? fixture.streams : []);
    throw new Error('The selected player must go straight to the video decoder');
  });
  const locator = {provider: 'streamcenter', eventId: '401862800', linkId: fixture.streams[0].id} as const;
  const check = () => streamcenter.open(locator, new AbortController().signal, 'verification');
  const selected = await check();
  assert.equal(selected.root, null);
  assert.equal(selected.player?.url, fixture.streams[0].embedUrl);
  assert.deepEqual(requests, [matches, streams]);
  published = false;
  await assert.rejects(check(), /changed/);
  assert.deepEqual(requests, [matches, streams, matches, streams]);
  const grant = {gameId: candidate.gameId, sessionId: randomUUID(), generation: 0, purpose: 'verification', candidateId: candidate.id} as const;
  try {
    const gooz = await openGeneration(grant, candidate.locator, new AbortController().signal, undefined, 'probe', Date.now()+60_000);
    assert.equal(gooz.root, null);
    assert.equal(gooz.player?.url, player.url);
  } finally {
    revokeSession(grant.sessionId);
  }
});

test('overlapping player checks share each StreamCenter API read and keep cancellation local', async () => {
  const calls: string[] = [];
  const first = Promise.withResolvers<void>();
  const provider = streamcenterProvider(async (address, init) => {
    calls.push(String(address));
    await first.promise;
    init?.signal?.throwIfAborted();
    return Response.json(String(address).includes('/matches/') ? fixture.matches : fixture.streams);
  });
  const locator = {provider: 'streamcenter', eventId: '401862800', linkId: fixture.streams[0].id} as const;
  const controller = new AbortController();
  const cancelled = provider.open(locator, controller.signal, 'verification');
  const concurrent = Array.from({length: 100}, () =>
    provider.open(locator, new AbortController().signal, 'verification'));
  const changed = provider.open({...locator, linkId: randomUUID()}, new AbortController().signal, 'verification');
  controller.abort();
  first.resolve();
  await assert.rejects(cancelled, {name: 'AbortError'});
  await assert.rejects(changed, /selected player changed/);
  const players = await Promise.all(concurrent);
  assert.ok(players.every(row => row.player?.url === fixture.streams[0].embedUrl));
  assert.deepEqual(calls, [fixture.provenance.matches.url, fixture.provenance.streams.url]);
  await provider.open(locator, new AbortController().signal, 'verification');
  assert.equal(calls.length, 4, 'A later verification must revalidate both current responses');
});

test('preparing an embed retains its provider without allocating a player, then decoding reuses it',async()=>{
  const sessionId=randomUUID();let deadline=Date.now()+60_000,opens=0,offers=0,closes=0;
  const target={sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:0};
  const input={...target,generation:'0',signal:new AbortController().signal};
  const send=async():Promise<Reply>=>({kind:'verification-authorized',candidate,target,deadline});
  const opener=async()=>{opens++;return {root:null,player,close(){closes++;}};};
  const capability=randomUUID();
  const offer=async(_target:unknown,_player:unknown,expires?:number)=>{
    offers++;assert.equal(expires,deadline);return {capability,close(){}};
  };
  try{
    const prepared=await streamPresentation({...input,intent:'prepare'},{send,opener,offer});
    assert.equal(prepared.status,200);
    assert.deepEqual(await prepared.json(),{kind:'prepared'});
    assert.equal(opens,1);assert.equal(offers,0);assert.equal(closes,0);
    deadline+=30_000;
    const decoded=await streamPresentation({...input,intent:'primary'},{send,opener,offer});
    assert.deepEqual(await decoded.json(),{kind:'isolated-embed',capability});
    assert.equal(opens,1);assert.equal(offers,1);
  }finally{revokeSession(sessionId);}
  assert.equal(closes,1);
});

test('preparation rejects viewer grants before opening a provider',async()=>{
  const sessionId=randomUUID();let opens=0;
  const send=async():Promise<Reply>=>({kind:'authorized',candidate,
    session:{id:sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:0,state:'active',graceEndsAt:null}});
  try{
    const reply=await streamPresentation({sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:'0',
      intent:'prepare',signal:new AbortController().signal},{send,opener:async()=>{opens++;return {root:null,player,close(){}};}});
    assert.equal(reply.status,403);assert.equal(opens,0);
  }finally{revokeSession(sessionId);}
});

test('decoder admission extends a retained generation without reopening or resurrecting it',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const target={sessionId:randomUUID(),gameId:candidate.gameId,candidateId:candidate.id,generation:0,purpose:'verification' as const};
  const signal=new AbortController().signal;let opens=0,closes=0;
  const opener=async()=>{opens++;return {root:null,player,close(){closes++;}};};
  try{
    const started=Date.now();
    await openGeneration(target,candidate.locator,signal,opener,'probe',started+60_000);
    t.mock.timers.tick(30_000);
    await openGeneration(target,candidate.locator,signal,opener,'probe',Date.now()+60_000);
    // A late request carrying the old grant cannot shorten the decoder's lease.
    await openGeneration(target,candidate.locator,signal,opener,'probe',started+60_000);
    t.mock.timers.tick(30_001);
    assert.equal(streamSignal(target).aborted,false);
    assert.equal(opens,1);assert.equal(closes,0);
    t.mock.timers.tick(30_000);
    assert.equal(streamSignal(target).aborted,true);assert.equal(closes,1);
    await assert.rejects(openGeneration(target,candidate.locator,signal,opener,'probe',Date.now()+60_000));
    assert.equal(opens,1);
  }finally{revokeSession(target.sessionId);}
});

test('an overdue generation cannot be revived before its expiration callback runs',async t=>{
  t.mock.timers.enable({apis:['Date']});
  const target={sessionId:randomUUID(),gameId:candidate.gameId,candidateId:candidate.id,generation:0};
  const signal=new AbortController().signal;let closes=0;
  const opener=async()=>({root:null,player,close(){closes++;}});
  try{
    await openGeneration(target,candidate.locator,signal,opener,'probe',Date.now()+60_000);
    t.mock.timers.tick(60_001);
    await assert.rejects(openGeneration(target,candidate.locator,signal,opener,'probe',Date.now()+60_000));
    assert.equal(closes,1);assert.equal(streamSignal(target).aborted,true);
  }finally{revokeSession(target.sessionId);}
});

test('a decoder reaching an expired prepared resource defers capacity instead of failing the feed',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const target={sessionId:randomUUID(),gameId:candidate.gameId,candidateId:candidate.id,generation:0};
  const signal=new AbortController().signal;
  const input={...target,generation:'0',signal};
  const opener=async()=>({root:null,player,close(){}});
  let deadline=Date.now()+60_000;
  const send=async():Promise<Reply>=>({kind:'verification-authorized',candidate,target,deadline});
  try{
    assert.equal((await streamPresentation({...input,intent:'prepare'},{send,opener})).status,200);
    t.mock.timers.tick(60_001);deadline=Date.now()+60_000;
    const reply=await streamPresentation({...input,intent:'primary'},{send,opener});
    assert.equal(reply.status,503);
    assert.deepEqual((await reply.json()).outcome,{kind:'deferred',reason:'capacity',phase:'resolution',retryAfterMs:2000});
  }finally{revokeSession(target.sessionId);}
});
