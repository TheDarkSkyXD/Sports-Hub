import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock,test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import {FootballStore} from '../lib/football/adapters/store.ts';
import type {CandidateProbeResult,FootballDependencies} from '../lib/football/domain/ports.ts';
import type {Game,Observation} from '../lib/football/shared.ts';
import {createProbeResources,probeObserverLease} from '../lib/playback/probe-capacity.ts';

const at=Date.parse('2026-10-03T18:00:00Z');
function game(index:number):Game {
  return {id:String(100+index),league:'nfl',name:`Away ${index} at Home ${index}`,
    date:new Date(at).toISOString(),status:'in',lifecycle:'live',detail:'Q1',redzone:false,partitions:['nfl'],
    home:{name:`Home ${index}`,short:`Home ${index}`,abbreviation:`H${index}`,color:'112233',score:null},
    away:{name:`Away ${index}`,short:`Away ${index}`,abbreviation:`A${index}`,color:'332211',score:null}};
}
function fixture(count:number,probe:FootballDependencies['probeCandidate']) {
  const games=Array.from({length:count},(_,index)=>game(index));
  const directory=mkdtempSync(join(tmpdir(),'source-probe-progress-'));
  let clock=at;
  const coordinator=createFootballCoordinator(join(directory,'state.sqlite'),{
    now:()=>clock,schedules:[{id:'nfl',league:'nfl',path:'/fixture',group:null}],
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],
    readSchedule:async()=>({games,league:'nfl',at:clock}),
    readHtml:async()=>'<main>fixture</main>',
    parseListings:()=>({outcome:'parsed',observations:games.map(row=>({
      id:`listing-${row.id}`,sourceId:'fixture',url:`https://fixture.example/detail/${row.id}`,
      title:row.name,teams:[row.away.name,row.home.name],league:'nfl',kickoff:at,
      rawTime:'',observedAt:clock,parserVersion:2,
    } satisfies Observation))}),
    enrichObservation:value=>value,
    compatiblePlayers:gameId=>[{id:`server-${gameId}`,label:'Server',locator:{provider:'gooz',playerId:gameId}}],
    probeCandidate:probe,
  });
  return {coordinator,games,path:join(directory,'state.sqlite'),setClock:(value:number)=>{clock=value;},cleanup:()=>rmSync(directory,{recursive:true,force:true})};
}
async function until(read:()=>Promise<boolean>|boolean,message:string):Promise<void> {
  for(let index=0;index<150;index++){
    if(await read())return;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  assert.fail(message);
}
async function sources(coordinator:ReturnType<typeof createFootballCoordinator>) {
  const reply=await coordinator.command({kind:'sources'});
  assert.equal(reply.kind,'sources');
  if(reply.kind!=='sources')throw new Error('Expected sources');
  return reply.snapshot;
}
function hold() {
  let release:(result:CandidateProbeResult)=>void=()=>{};
  const promise=new Promise<CandidateProbeResult>(resolve=>{release=resolve;});
  return {promise,release};
}
function observed(probe:FootballDependencies['probeCandidate']):FootballDependencies['probeCandidate'] {
  const resources=createProbeResources({httpLimit:8,observerLimit:4,activeBudgetMs:65_000});
  return (locator,signal,onProgress)=>resources.run(signal,onProgress,async active=>{
    const release=await probeObserverLease(active);
    try{return await probe(locator,active,onProgress);}finally{release();}
  });
}
async function withFakeDeadline(run:(advance:(ms:number)=>void)=>Promise<void>) {
  const original=AbortSignal.timeout;
  mock.timers.enable({apis:['setTimeout']});
  AbortSignal.timeout=(ms:number)=>{
    const controller=new AbortController();
    setTimeout(()=>controller.abort(new DOMException('Probe timed out','TimeoutError')),ms);
    return controller.signal;
  };
  try {await run(ms=>mock.timers.tick(ms));}
  finally {AbortSignal.timeout=original;mock.timers.reset();}
}

for(const reactsToAbort of [false,true])test(reactsToAbort ?
  'the active budget defers before an abort-driven result' :
  'two stalled observers defer but retain physical capacity until closed',async()=>{
  const held:Array<ReturnType<typeof hold>>=[],started:string[]=[];
  const run=fixture(5,observed(async (locator,signal)=>{
    assert.equal(locator.provider,'gooz');
    if(locator.provider!=='gooz')throw new Error('Expected gooz');
    started.push(locator.playerId);
    if(started.length===3)return {kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}};
    const gate=hold();held.push(gate);
    if(reactsToAbort)signal.addEventListener('abort',()=>gate.release({kind:'deferred',retryAfterMs:30_000}),{once:true});
    return gate.promise;
  }));
  try {
    await withFakeDeadline(async advance=>{
      await run.coordinator.refresh(true);
      await until(()=>started.length===2,'two observers should occupy the physical slots');
      run.setClock(at+65_000);
      advance(65_000);
      if(reactsToAbort)await until(()=>started.length>=3,'the third check should start after observer close');
      else assert.equal(started.length,2);
      if(!reactsToAbort){held[0].release({kind:'deferred',retryAfterMs:30_000});
        await until(()=>started.length>=3,'the third check should start after physical close');}
      await until(async()=>{
        const snapshot=await sources(run.coordinator);
        return snapshot.games.find(row=>row.gameId===run.games[2].id)?.candidates[0]?.availability.kind==='playable';
      },'the third candidate should become playable');
      const snapshot=await sources(run.coordinator);
      for(const row of snapshot.games.slice(0,2)){
        const availability=row.candidates[0]?.availability;
        assert.deepEqual(availability,{kind:'checking',progress:{kind:'deferred',since:at+65_000,retryAt:at+365_000,retryAfterMs:300_000}});
      }
    });
  } finally {
    for(const gate of held)gate.release({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}});
    await run.coordinator.stop();run.cleanup();
  }
});

test('stop retains cancelled work until cleanup acknowledges and discards its late proof',async()=>{
  const gate=hold();let started=false,aborted=false;
  const run=fixture(1,async(_locator,signal)=>{
    started=true;
    signal.addEventListener('abort',()=>{aborted=true;},{once:true});
    return gate.promise;
  });
  let stopping:Promise<void>|undefined;
  try {
    await run.coordinator.refresh(true);
    await until(()=>started,'the probe should begin');
    stopping=run.coordinator.stop();
    let settled=false;
    void stopping.then(()=>{settled=true;});
    await until(()=>aborted,'stop must request cancellation');
    for(let turn=0;turn<20;turn++)await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(settled,false,'Stop retains ownership until the adapter finishes cleanup');
    gate.release({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}});
    await until(()=>settled,'stop should settle after cleanup acknowledges');
    const store=new FootballStore(run.path);
    try{assert.deepEqual(store.workingFeeds(),[],'Late proof from cancelled work cannot survive stop');}
    finally{store.close();}
  } finally {
    gate.release({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}});
    await (stopping??run.coordinator.stop());run.cleanup();
  }
});

test('a late playable result cannot replace a newer check result',async()=>{
  const first=hold();let calls=0;
  const run=fixture(1,observed(async()=>{calls++;return calls===1?first.promise:{kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}};}));
  try {
    await withFakeDeadline(async advance=>{
      await run.coordinator.refresh(true);
      await until(()=>calls===1,'the first check should begin');
      run.setClock(at+65_000);
      advance(65_000);
      await until(async()=>{
        const availability=(await sources(run.coordinator)).games[0]?.candidates[0]?.availability;
        return availability?.kind==='checking'&&availability.progress.kind==='deferred';
      },'the first check should time out');
      assert.deepEqual(await run.coordinator.command({kind:'check-sources',gameIds:[run.games[0].id],retry:true}),{kind:'ok'});
      await until(()=>calls===2,'the replacement check should begin');
      await until(async()=>{
        const availability=(await sources(run.coordinator)).games[0]?.candidates[0]?.availability;
        return availability?.kind==='playable'&&availability.proof.kind==='advancing-video';
      },'the replacement should record advancing video proof');
      first.release({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}});
      for(let index=0;index<20;index++)await new Promise<void>(resolve=>setImmediate(resolve));
      const availability=(await sources(run.coordinator)).games[0]?.candidates[0]?.availability;
      assert.equal(availability?.kind,'playable');
      if(availability?.kind==='playable')assert.equal(availability.proof.kind,'advancing-video');
    });
  } finally {
    first.release({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}});
    await run.coordinator.stop();run.cleanup();
  }
});
