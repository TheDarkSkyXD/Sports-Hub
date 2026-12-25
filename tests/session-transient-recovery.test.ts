import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import {CommandSchema,type Game,type Reply} from '../lib/football/shared.ts';
import {recordFinal} from '../lib/football/domain/lifecycle.ts';

const initial=Date.parse('2026-10-21T17:00:00Z');
const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50} as const;
const team=(name:string)=>({name,short:name,abbreviation:name,color:'112233',score:null});

async function fixture(count=2){
  const directory=mkdtempSync(join(tmpdir(),'session-transient-recovery-'));
  let clock=initial;
  let game:Game={id:'100',league:'nfl',name:'Away at Home',date:new Date(initial).toISOString(),
    home:team('Home'),away:team('Away'),status:'in',lifecycle:'live',detail:'Q1',redzone:false,partitions:['nfl']};
  const coordinator=createFootballCoordinator(join(directory,'state.sqlite'),{
    now:()=>clock,schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],
    readSchedule:async()=>({games:[game],league:'nfl',at:clock}),readHtml:async()=>'<main>fixture</main>',
    parseListings:()=>({outcome:'parsed',observations:[{id:'event',sourceId:'fixture',url:'https://fixture.example/game',
      title:game.name,league:'nfl',teams:['Away','Home'],kickoff:initial,observedAt:clock,rawTime:'',parserVersion:3}]}),
    enrichObservation:value=>value,
    compatiblePlayers:()=>['one','two','three'].slice(0,count).map((id,index)=>({id,label:id,locator:{provider:'gooz',playerId:String(index+1)}})),
    probeCandidate:async()=>({kind:'playable',proof}),
  });
  await coordinator.refresh();
  for(let turn=0;turn<200;turn++){
    const reply=await coordinator.command({kind:'sources'});
    if(reply.kind==='sources'&&reply.snapshot.games[0]?.workingChoiceCount===count)break;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  const opened=await coordinator.command({kind:'open',gameId:game.id,manual:false});
  assert.ok(opened.kind==='playback',JSON.stringify(opened));
  const session=opened.playback.session;
  const send=(generation:number,extra:Record<string,unknown>={})=>coordinator.command(CommandSchema.parse({
    kind:'session',sessionId:session.id,generation,failure:false,retry:false,...extra,
  }));
  return {coordinator,session,send,at(value:number){clock=initial+value;},
    async finish(){game=recordFinal({...game,status:'post',lifecycle:'final'},clock);await coordinator.refresh(true);},
    async close(){await coordinator.stop();rmSync(directory,{recursive:true,force:true});}};
}

function retryDeadline(reply:Reply){
  assert.equal(reply.kind,'session',JSON.stringify(reply));
  assert.ok(reply.kind==='session');
  assert.ok(reply.display.kind==='checking',JSON.stringify(reply));
  return reply.display.retryAt;
}

test('the session boundary retains automatic retry context and rejects contradictory commands',()=>{
  const value={kind:'session',sessionId:'00000000-0000-4000-8000-000000000001',generation:0,
    retry:true,deferred:{reason:'capacity',phase:'capture',retryAfterMs:2000}};
  const parsed=CommandSchema.parse(value);
  assert.ok('deferred' in parsed,'Temporary outcomes must survive parsing');
  assert.deepEqual(parsed.deferred,value.deferred);
  assert.equal(CommandSchema.safeParse({...value,failure:true}).success,false);
  assert.equal(CommandSchema.safeParse({...value,candidateId:'different'}).success,false);
  assert.equal(CommandSchema.safeParse({...value,retry:false}).success,false);
});

for(const reason of ['capacity','upstream','timeout','unverified'])test(`${reason} retries keep their deadline and working proof`,async()=>{
  const h=await fixture();
  try{
    const extra={retry:true,deferred:{reason,phase:'capture',retryAfterMs:3000}};
    const deadline=retryDeadline(await h.send(0,extra));
    assert.equal(deadline,initial+3000);
    h.at(1000);
    assert.equal(retryDeadline(await h.send(0,extra)),deadline,'Duplicate outcome cannot postpone recovery');
    assert.equal(retryDeadline(await h.send(0,{retry:true,deferred:{reason,phase:'decode',retryAfterMs:30_000}})),deadline,
      'A reordered outcome cannot replace the pending deadline');
    assert.equal(retryDeadline(await h.send(0)),deadline,'An early heartbeat cannot bypass recovery');
    const retained=await h.send(0);assert.ok(retained.kind==='session');
    assert.deepEqual(retained.session,h.session);
    assert.equal(retained.selected?.id,h.session.candidateId);
    assert.deepEqual(retained.selectableCandidateIds,retained.candidates.map(candidate=>candidate.id));
    assert.equal(retained.canSwitch,true);
    const authorized=await h.coordinator.command({kind:'authorize',sessionId:h.session.id,
      candidateId:h.session.candidateId,generation:0});
    assert.ok(authorized.kind==='authorized',JSON.stringify(authorized));
    const sources=await h.coordinator.command({kind:'sources'});
    assert.ok(sources.kind==='sources');
    assert.equal(sources.snapshot.games[0].workingChoiceCount,2);
    assert.ok(sources.snapshot.games[0].candidates.every(row=>row.availability.kind==='playable'));
    h.at(3000);
    const resumed=await h.send(0);
    assert.ok(resumed.kind==='session',JSON.stringify(resumed));
    assert.equal(resumed.session.generation,1);
    assert.equal(resumed.session.candidateId,h.session.candidateId);
    assert.deepEqual(resumed.display,{kind:'playing'});
    const stale=await h.send(0,extra);
    assert.ok(stale.kind==='error');assert.equal(stale.status,409);
    assert.deepEqual(stale.disposition,{kind:'reconcile'});
  }finally{await h.close();}
});

test('temporary upstream recovery tries an alternative after one same-feed refresh',async()=>{
  const h=await fixture();
  try{
    const extra={retry:true,deferred:{reason:'upstream',phase:'capture',retryAfterMs:2000}};
    retryDeadline(await h.send(0,extra));h.at(2000);
    const refreshed=await h.send(0);assert.ok(refreshed.kind==='session');
    assert.equal(refreshed.session.candidateId,h.session.candidateId);
    retryDeadline(await h.send(1,extra));h.at(4000);
    const switched=await h.send(1);assert.ok(switched.kind==='session');
    assert.notEqual(switched.session.candidateId,h.session.candidateId);
    const sources=await h.coordinator.command({kind:'sources'});assert.ok(sources.kind==='sources');
    assert.equal(sources.snapshot.games[0].workingChoiceCount,2);
  }finally{await h.close();}
});

test('sustained decoded playback gives a later interruption its own same-feed recovery',async()=>{
  const h=await fixture();
  try{
    const extra={retry:true,deferred:{reason:'upstream',phase:'decode',retryAfterMs:2000}};
    retryDeadline(await h.send(0,extra));h.at(2000);
    const refreshed=await h.send(0);assert.ok(refreshed.kind==='session');
    assert.equal(refreshed.session.candidateId,h.session.candidateId);
    const report=()=>h.coordinator.command({kind:'playback-evidence',sessionId:h.session.id,
      candidateId:h.session.candidateId,generation:1,evidence:proof});
    h.at(3000);assert.equal((await report()).kind,'ok');
    h.at(63000);assert.equal((await report()).kind,'ok');
    h.at(64000);retryDeadline(await h.send(1,extra));
    h.at(66000);const later=await h.send(1);assert.ok(later.kind==='session');
    assert.equal(later.session.candidateId,h.session.candidateId,
      'An interruption after sustained healthy playback must refresh the selected feed before switching sources');
    assert.equal(later.session.generation,2);
  }finally{await h.close();}
});

test('a brief decoded recovery still leaves repeated failures eligible to switch feeds',async()=>{
  const h=await fixture();
  try{
    const extra={retry:true,deferred:{reason:'upstream',phase:'decode',retryAfterMs:2000}};
    retryDeadline(await h.send(0,extra));h.at(2000);await h.send(0);
    h.at(3000);assert.equal((await h.coordinator.command({kind:'playback-evidence',sessionId:h.session.id,
      candidateId:h.session.candidateId,generation:1,evidence:proof})).kind,'ok');
    h.at(4000);retryDeadline(await h.send(1,extra));
    h.at(6000);const later=await h.send(1);assert.ok(later.kind==='session');
    assert.notEqual(later.session.candidateId,h.session.candidateId,
      'A repeatedly failing feed must not restart its recovery allowance after a brief burst of video');
  }finally{await h.close();}
});

test('sustained playback preserves failure penalties for other feeds',async()=>{
  const h=await fixture(3);
  try{
    const extra={retry:true,deferred:{reason:'upstream',phase:'decode',retryAfterMs:2000}};
    retryDeadline(await h.send(0,extra));h.at(2000);await h.send(0);
    retryDeadline(await h.send(1,extra));h.at(4000);
    const alternate=await h.send(1);assert.ok(alternate.kind==='session');
    const id=alternate.session.candidateId;
    h.at(5000);assert.equal((await h.coordinator.command({kind:'playback-evidence',sessionId:h.session.id,
      candidateId:id,generation:2,evidence:proof})).kind,'ok');
    h.at(65000);assert.equal((await h.coordinator.command({kind:'playback-evidence',sessionId:h.session.id,
      candidateId:id,generation:2,evidence:proof})).kind,'ok');
    h.at(66000);retryDeadline(await h.send(2,extra));h.at(68000);await h.send(2);
    h.at(69000);retryDeadline(await h.send(3,extra));h.at(71000);
    const next=await h.send(3);assert.ok(next.kind==='session');
    assert.notEqual(next.session.candidateId,id);
    assert.notEqual(next.session.candidateId,h.session.candidateId,
      'An untouched verified feed must remain preferable to an alternative that already failed');
  }finally{await h.close();}
});

test('capacity recovery retains the selected feed across repeated local contention',async()=>{
  const h=await fixture();
  try{
    for(let generation=0;generation<4;generation++){
      retryDeadline(await h.send(generation,{retry:true,deferred:{reason:'capacity',retryAfterMs:2000}}));
      h.at((generation+1)*2000);
      const resumed=await h.send(generation);assert.ok(resumed.kind==='session');
      assert.equal(resumed.session.candidateId,h.session.candidateId);
      assert.equal(resumed.session.generation,generation+1);
    }
  }finally{await h.close();}
});

for(const extra of [{next:true},{candidateId:'two'},{retry:true}])test(`explicit intent overrides a deferred wait: ${JSON.stringify(extra)}`,async()=>{
  const h=await fixture();
  try{
    retryDeadline(await h.send(0,{retry:true,deferred:{reason:'capacity',retryAfterMs:3000}}));
    h.at(1000);
    const selected=await h.send(0,extra);assert.ok(selected.kind==='session',JSON.stringify(selected));
    assert.equal(selected.session.generation,1);
    assert.deepEqual(selected.display,{kind:'playing'});
    assert.equal(selected.session.candidateId,'retry' in extra?h.session.candidateId:'two');
    h.at(3000);
    const polled=await h.send(1);assert.ok(polled.kind==='session');
    assert.deepEqual(polled.session,selected.session,'The cancelled deadline cannot trigger another retry');
  }finally{await h.close();}
});

test('exhausted recovery returns a checking session until its native retry is due',async()=>{
  const h=await fixture(1);
  try{
    const refreshed=await h.send(0,{failure:true});assert.ok(refreshed.kind==='session');
    assert.equal(refreshed.session.generation,1);
    const deadline=retryDeadline(await h.send(1,{failure:true}));
    assert.equal(deadline,initial+30_000);
    h.at(1000);
    assert.equal(retryDeadline(await h.send(1,{failure:true})),deadline);
    assert.equal(retryDeadline(await h.send(1)),deadline);
    const waiting=await h.send(1);assert.ok(waiting.kind==='session');
    assert.deepEqual(waiting.session,refreshed.session);
    h.at(30_000);
    const stillWaiting=await h.send(1);
    assert.equal(retryDeadline(stillWaiting),initial+60_000);
    for(let elapsed=60_000;elapsed<300_000;elapsed+=30_000){
      h.at(elapsed);
      const waiting=await h.send(1);
      assert.equal(retryDeadline(waiting),initial+elapsed+30_000);
      assert.ok(waiting.kind==='session');
      assert.deepEqual(waiting.session,refreshed.session,'Heartbeats keep the native recovery claim alive');
    }
    h.at(300_000);
    await h.coordinator.refresh(true);
    for(let turn=0;turn<200;turn++){
      const sources=await h.coordinator.command({kind:'sources'});
      if(sources.kind==='sources'&&sources.snapshot.games[0]?.workingChoiceCount===1)break;
      await new Promise<void>(resolve=>setImmediate(resolve));
    }
    const resumed=await h.send(1);assert.ok(resumed.kind==='session',JSON.stringify(resumed));
    assert.equal(resumed.session.candidateId,h.session.candidateId);
    assert.equal(resumed.session.generation,2);
    assert.deepEqual(resumed.display,{kind:'playing'});
  }finally{await h.close();}
});

test('session rejections and stopped pipeline errors retain their typed failure responses',async()=>{
  const h=await fixture();
  try{
    const rejected=await h.send(0,{candidateId:'absent'});assert.ok(rejected.kind==='error');
    assert.equal(rejected.status,404);assert.deepEqual(rejected.disposition,{kind:'reject'});
    await h.coordinator.command({kind:'close',sessionId:h.session.id});
    const expired=await h.send(0);assert.ok(expired.kind==='error');
    assert.equal(expired.status,410);assert.deepEqual(expired.disposition,{kind:'reopen'});
    await h.coordinator.stop();
    const stopped=await h.send(0);assert.ok(stopped.kind==='error');
    assert.equal(stopped.status,503);assert.equal(stopped.message,'Pipeline is stopped.');
  }finally{await h.close();}
});

test('temporary recovery cannot reset a finished games refresh allowance or extend its grace',async()=>{
  const h=await fixture();
  try{
    await h.finish();
    const draining=await h.send(0);assert.ok(draining.kind==='session');
    assert.equal(draining.session.state,'draining');
    const grace=draining.session.graceEndsAt;assert.ok(typeof grace==='number');
    retryDeadline(await h.send(0,{retry:true,deferred:{reason:'timeout',retryAfterMs:2000}}));
    h.at(2000);
    const refreshed=await h.send(0);assert.ok(refreshed.kind==='session');
    assert.equal(refreshed.session.generation,1);
    assert.equal(refreshed.session.graceEndsAt,grace);
    const exhausted=await h.send(1,{retry:true,deferred:{reason:'capacity',retryAfterMs:2000}});
    assert.ok(exhausted.kind==='error');assert.equal(exhausted.code,'drain-exhausted');
    h.at(grace-initial);
    const ended=await h.send(1);assert.ok(ended.kind==='error');assert.equal(ended.status,410);
  }finally{await h.close();}
});
