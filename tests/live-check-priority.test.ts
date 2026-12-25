import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import type {CandidateProbeResult,FootballDependencies} from '../lib/football/domain/ports.ts';
import type {Game} from '../lib/football/shared.ts';

const initial=Date.parse('2026-10-21T17:00:00Z');
const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50} as const;
const playable:CandidateProbeResult={kind:'playable',proof};
function game(id:string,offset:number,lifecycle:'live'|'scheduled'|'unknown'):Game {
  const fields={id,league:'nfl' as const,name:`Away ${id} at Home ${id}`,date:new Date(initial+offset).toISOString(),
    home:{name:`Home ${id}`,short:`Home ${id}`,abbreviation:`H${id}`,color:'112233',score:null},
    away:{name:`Away ${id}`,short:`Away ${id}`,abbreviation:`A${id}`,color:'332211',score:null},
    detail:'',redzone:false,partitions:['nfl']};
  if(lifecycle==='live')return {...fields,status:'in',lifecycle};
  if(lifecycle==='scheduled')return {...fields,status:'pre',lifecycle};
  return {...fields,status:'unknown',lifecycle};
}
async function until(check:()=>boolean|Promise<boolean>,message:string){
  for(let turn=0;turn<200;turn++){
    if(await check())return;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  assert.fail(message);
}
function fixture({matches,concurrency,workingGame}:{matches:Game[];concurrency:number;workingGame?:string}){
  let clock=initial;
  const directory=mkdtempSync(join(tmpdir(),'live-check-priority-'));
  const calls:{gameId:string;candidateId:string}[]=[],cancelled:string[]=[];
  const pending=new Map<string,{gameId:string;finish:()=>void}>();
  const probe=Object.assign((...[,signal,onProgress,target]:Parameters<FootballDependencies['probeCandidate']>)=>{
    calls.push({gameId:target.gameId,candidateId:target.candidateId});onProgress({kind:'active',since:clock});
    if(target.gameId===workingGame&&target.candidateId.endsWith('-0'))return Promise.resolve(playable);
    return new Promise<CandidateProbeResult>(resolve=>{
      const finish=()=>{signal.removeEventListener('abort',abort);pending.delete(target.sessionId);resolve(playable);};
      const abort=()=>{cancelled.push(target.gameId);pending.delete(target.sessionId);resolve({kind:'deferred',reason:'cancelled',retryAfterMs:2000});};
      pending.set(target.sessionId,{gameId:target.gameId,finish});signal.addEventListener('abort',abort,{once:true});
    });
  },{concurrency});
  const coordinator=createFootballCoordinator(join(directory,'state.sqlite'),{
    now:()=>clock,schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],
    readSchedule:async()=>({games:matches,league:'nfl',at:clock}),readHtml:async()=>'<main>fixture</main>',
    parseListings:()=>({outcome:'parsed',observations:matches.map(match=>({
      id:`event-${match.id}`,sourceId:'fixture',url:`https://fixture.example/${match.id}`,title:match.name,
      league:'nfl',teams:[match.away.name,match.home.name],kickoff:Date.parse(match.date??''),
      observedAt:clock,rawTime:'',parserVersion:3,
    }))}),enrichObservation:value=>value,
    compatiblePlayers:gameId=>Array.from({length:20},(_,index)=>({id:`route-${gameId}-${index}`,label:`Server ${index}`,
      locator:{provider:'gooz',playerId:`${gameId}${index}`}})),probeCandidate:probe,
  });
  return {coordinator,calls,cancelled,pending,advance(ms:number){clock+=ms;},async close(){
    await coordinator.stop();rmSync(directory,{recursive:true,force:true});
  }};
}

test('a game entering the pregame window gets a verified player before anyone selects it', async () => {
  const matches = [game('100', 0, 'live'), game('200', 31 * 60_000, 'unknown'), game('300', 6 * 3_600_000, 'scheduled')];
  const h = fixture({matches, concurrency: 4, workingGame: '100'});
  try {
    await h.coordinator.refresh();
    await until(() => h.pending.size === 4, 'All check slots should be busy');
    assert.equal(h.calls.some(row => row.gameId === '200'), false);
    matches[1] = game('200', 31 * 60_000, 'scheduled');
    h.advance(60_000);
    await h.coordinator.refresh(true);
    await until(() => [...h.pending.values()].some(row => row.gameId === '200'), 'A pregame check must run automatically');
    const pregame = [...h.pending.values()].find(row => row.gameId === '200');
    assert.ok(pregame);
    assert.equal(h.cancelled.length, 1);
    assert.ok([...h.pending.values()].some(row => row.gameId === '300'));
    pregame.finish();
    await until(async () => {
      const result = await h.coordinator.command({kind: 'room-sources'});
      return result.kind === 'room-sources' && result.snapshot.games.some(row => row.gameId === '200' && row.watchable);
    }, 'The room must have a verified choice before selection');
    const attempts = h.calls.length;
    const opened = await h.coordinator.command({kind: 'open', gameId: '200', manual: false});
    assert.equal(opened.kind, 'playback');
    assert.equal(h.calls.length, attempts);
  } finally {
    await h.close();
  }
});

test('a selected game gets the next check without discarding in-flight first checks', async () => {
  const matches = ['100', '200', '300', '400'].map(id => game(id, 0, 'live'));
  const h = fixture({matches, concurrency: 2});
  try {
    await h.coordinator.refresh();
    await until(() => h.pending.size === 2, 'Two first checks should be active');
    const [oldest, newest] = [...h.pending.values()];
    assert.notEqual(oldest.gameId, newest.gameId);
    const target = matches.findLast(row => !h.calls.some(call => call.gameId === row.id));
    assert.ok(target);
    const select = () => h.coordinator.command({kind: 'check-sources', gameIds: [target.id], retry: false});
    await select();
    await select();
    assert.deepEqual(h.cancelled, []);
    newest.finish();
    await until(() => [...h.pending.values()].some(row => row.gameId === target.id),
      'A selected game should not wait for the entire first pass');
    assert.deepEqual([...h.pending.values()].map(row => row.gameId), [oldest.gameId, target.id]);
    assert.equal(h.calls.filter(call => call.gameId === target.id).length, 1);
  } finally {
    await h.close();
  }
});

test('the first automatic proof wakes the room, including an update between reads', async () => {
  const h = fixture({matches: [game('100', 12 * 60_000, 'scheduled')], concurrency: 2});
  try {
    await h.coordinator.refresh();
    await until(() => h.pending.size === 2, 'Pregame verification must run without a request');
    const before = await h.coordinator.command({kind: 'room-sources'});
    assert.equal(before.kind, 'room-sources');
    assert.equal(before.snapshot.games[0].watchable, false);
    const after = before.snapshot.revision;
    let answered = false;
    const waiting = h.coordinator.command({kind: 'wait-for-feed', after}).then(reply => {
      answered = true;
      return reply;
    });
    await h.coordinator.command({kind: 'sources'});
    assert.equal(answered, false, 'A listing or an active check cannot wake the room');
    h.pending.values().next().value?.finish();
    const notification = await waiting;
    assert.equal(notification.kind, 'feed-ready');
    assert.ok(notification.revision > after);
    assert.deepEqual(await h.coordinator.command({kind: 'wait-for-feed', after}), notification);
    const ready = await h.coordinator.command({kind: 'room-sources'});
    assert.equal(ready.kind, 'room-sources');
    assert.equal(ready.snapshot.games[0].watchable, true);
    const quiet = h.coordinator.command({kind: 'wait-for-feed', after: ready.snapshot.revision});
    h.pending.values().next().value?.finish();
    await h.coordinator.command({kind: 'sources'});
    h.advance(25_001);
    await h.coordinator.command({kind: 'room-sources'});
    assert.deepEqual(await quiet, {kind: 'ok'}, 'Another player for a ready game does not wake the room');
    const closing = h.coordinator.command({kind: 'wait-for-feed', after: ready.snapshot.revision});
    await h.coordinator.stop();
    assert.deepEqual(await closing, {kind: 'ok'});
  } finally {
    await h.close();
  }
});

test('new live work reclaims an active future check while another future check keeps its turn',async()=>{
  const matches=[game('100',0,'unknown'),game('200',86_400_000,'scheduled')];
  const h=fixture({matches,concurrency:4});
  try{
    await h.coordinator.refresh();
    await until(()=>h.pending.size===4,'Four future checks must occupy the shared budget before live work arrives');
    assert.deepEqual([...h.pending.values()].map(row=>row.gameId),['200','200','200','200']);
    matches[0]={...matches[0],lifecycle:'live',status:'in'};
    await h.coordinator.refresh(true);
    await until(()=>h.calls.some(call=>call.gameId==='100'),'New live work must start without waiting for future checks to finish');
    assert.ok(h.cancelled.includes('200'),'A borrowed future slot must yield to live work');
    assert.ok([...h.pending.values()].some(row=>row.gameId==='200'),'A future attempt must retain a bounded background turn');
  }finally{await h.close();}
});

test('live maintenance runs while today still has untouched alternative feeds',async()=>{
  const matches=[game('100',0,'live'),game('200',3_600_000,'scheduled')];
  const h=fixture({matches,concurrency:4,workingGame:'100'});
  try{
    await h.coordinator.refresh();
    await until(async()=>{
      const reply=await h.coordinator.command({kind:'sources'});
      return reply.kind==='sources'&&reply.snapshot.games.some(row=>row.gameId==='100'&&row.workingChoiceCount===1);
    },'The live game must have a confirmed working feed before maintenance becomes due');
    h.advance(30*60_000);
    await h.coordinator.refresh();
    await until(()=>h.calls.filter(call=>call.candidateId==='route-100-0').length===2,
      'Due live maintenance must not wait for all of today\'s alternatives to receive a first attempt');
    const reply=await h.coordinator.command({kind:'sources'});
    assert.equal(reply.kind,'sources');
    if(reply.kind==='sources')assert.equal(reply.snapshot.games.find(row=>row.gameId==='100')?.workingChoiceCount,1);
  }finally{await h.close();}
});

test('opening a viewer reduces already active verification to the viewing budget',async()=>{
  const h=fixture({matches:[game('100',0,'live')],concurrency:16,workingGame:'100'});
  try{
    await h.coordinator.refresh();
    await until(()=>h.pending.size===16,'The idle checker must have sixteen active checks before a viewer opens');
    const opened=await h.coordinator.command({kind:'open',gameId:'100',manual:false});
    assert.equal(opened.kind,'playback');
    await until(async()=>{
      const reply=await h.coordinator.command({kind:'sources'});
      return reply.kind==='sources'&&reply.snapshot.checks.limit===4&&reply.snapshot.checks.active<=4&&h.pending.size<=4;
    },'Existing idle checks must release excess capacity when viewing starts');
    assert.equal(h.pending.size,4);
    assert.equal(h.cancelled.length,12);
  }finally{await h.close();}
});

test('a reserved background attempt survives repeated live replenishment', async () => {
  const matches = [game('100', 0, 'unknown'), game('200', 86_400_000, 'scheduled')];
  const h = fixture({matches, concurrency: 4});
  try {
    await h.coordinator.refresh();
    await until(() => h.pending.size === 4, 'Future checks must borrow the unused live capacity');
    const oldest = h.pending.keys().next().value;
    assert.ok(oldest);
    matches[0] = {...matches[0], lifecycle: 'live', status: 'in'};
    await h.coordinator.refresh(true);
    await until(() => [...h.pending.values()].filter(row => row.gameId === '100').length === 3,
      'Live work must reclaim three borrowed slots');
    assert.equal(h.cancelled.length, 3);
    for (let turn = 0; turn < 5; turn++) {
      const running = [...h.pending.entries()].find(([, row]) => row.gameId === '100');
      assert.ok(running);
      running[1].finish();
      await until(() => !h.pending.has(running[0]) && h.pending.size === 4,
        'The live reservation must refill after a completed check');
      assert.equal(h.pending.get(oldest)?.gameId, '200');
      assert.equal(h.cancelled.length, 3);
    }
    const background = h.pending.get(oldest);
    assert.ok(background);
    background.finish();
    await until(() => !h.pending.has(oldest) && h.pending.size === 4,
      'Live work must borrow the background slot after its protected attempt finishes');
    assert.deepEqual([...h.pending.values()].map(row => row.gameId), ['100', '100', '100', '100']);
  } finally {
    await h.close();
  }
});

test('one configured slot alternates live and today work after completed attempts', async () => {
  const h = fixture({matches: [game('100', 0, 'live'), game('200', 3_600_000, 'scheduled')], concurrency: 1});
  try {
    await h.coordinator.refresh();
    for (const count of [1, 2, 3, 4]) {
      await until(() => h.calls.length === count && h.pending.size === 1, 'Each completed attempt must yield a new turn');
      if (count < 4) h.pending.values().next().value?.finish();
    }
    assert.deepEqual(h.calls.map(row => row.gameId), ['100', '200', '100', '200']);
    assert.deepEqual(h.cancelled, []);
  } finally {
    await h.close();
  }
});

for (const [concurrency, expected] of [[2, ['100', '200']], [3, ['100', '100', '200']]] as const) {
  test(`${concurrency} configured slots admit both live and today work`, async () => {
    const h = fixture({matches: [game('100', 0, 'live'), game('200', 3_600_000, 'scheduled')], concurrency});
    try {
      await h.coordinator.refresh();
      await until(() => h.pending.size === concurrency, 'Both groups must share the configured capacity');
      assert.deepEqual([...h.pending.values()].map(row => row.gameId).sort(), expected);
    } finally {
      await h.close();
    }
  });
}
