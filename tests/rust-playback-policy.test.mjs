import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createRequire} from 'node:module';
import {test} from 'node:test';

const {createNativePipeline}=createRequire(import.meta.url)('../native/collector/bridge.cjs');
const initial=Date.parse('2026-10-22T18:00:00Z');
const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50};
const team=name=>({id:name,name,short:name,abbreviation:name,color:'112233',score:null});
function fixture(count=3,open={}){
  const directory=mkdtempSync(join(tmpdir(),'rust-playback-policy-'));
  const verifications=[];
  let at=initial,requestId=0;
  let game={id:'100',league:'nfl',name:'Away at Home',date:new Date(initial).toISOString(),home:team('Home'),away:team('Away'),
    status:'in',lifecycle:'live',detail:'Q1',redzone:false,partitions:['nfl']};
  const pipeline=createNativePipeline(join(directory,'state.sqlite'),JSON.stringify({now:at,
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    fixtureOperations:['readSchedule','readHtml','parseListings','enrichObservation','compatiblePlayers','probeCandidate']}));
  function step(input){
    const batch=JSON.parse(pipeline.step(JSON.stringify(input),at));
    const replies=[...batch.replies];
    for(const effect of batch.launch){
      let result;
      switch(effect.kind){
        case 'schedule':result={games:[game],league:'nfl',at};break;
        case 'listing':result=[{outcome:'parsed',observations:[{id:'event',sourceId:'fixture',url:'https://fixture.example/game',
          title:game.name,league:'nfl',teams:['Away','Home'],kickoff:initial,observedAt:at,rawTime:'',parserVersion:3}]}];break;
        case 'detail':result={body:'<main>fixture</main>',observation:effect.observation};break;
        case 'resolve':result={players:['a','b','c'].slice(0,count).map((id,index)=>({id,label:id,locator:{provider:'gooz',playerId:String(index+1)}}))};break;
        case 'verify':verifications.push(effect.target);result={kind:'playable',proof};break;
        case 'flush-probes':case 'close-schedule':result=null;break;
        default:throw new Error(`Unexpected fixture effect ${effect.kind}`);
      }
      replies.push(...step({kind:'complete',token:effect.token,result}));
    }
    return replies;
  }
  const command=value=>{
    const id=++requestId;
    return step({kind:'command',requestId:id,value}).find(row=>row.requestId===id)?.value;
  };
  step({kind:'refresh',requestId:++requestId,force:true});
  const opened=command({kind:'open',gameId:'100',...open});
  if(count)assert.equal(opened?.kind,'playback',JSON.stringify(opened));
  const session=opened.playback?.session;
  return {opened,command,verifications,send:(generation,extra={})=>command({kind:'session',sessionId:session.id,generation,...extra}),
    advance(ms){at=initial+ms;},finish(){game={...game,status:'post',lifecycle:'final',finalObservedAt:at,graceEndsAt:at+60_000};
      step({kind:'refresh',requestId:++requestId,force:true});},
    correctHomeId(id){game={...game,home:{...game.home,id}};
      step({kind:'refresh',requestId:++requestId,force:true});},
    scheduleFuture(){game={...game,status:'pre',lifecycle:'scheduled',date:new Date(initial+7*86400_000).toISOString()};
      step({kind:'refresh',requestId:++requestId,force:true});},
    liveReplacement(){game={...game,id:'200',status:'in',lifecycle:'live',finalObservedAt:undefined,graceEndsAt:undefined};
      step({kind:'refresh',requestId:++requestId,force:true});},
    close(){command({kind:'stop'});rmSync(directory,{recursive:true,force:true});}};
}

test('native active ended observation enters recovery without a renderer failure decision',()=>{
  const h=fixture();try{
    const reply=h.send(0,{ended:true});
    assert.equal(reply?.session?.generation,1,'Native session interprets active ended as recoverable interruption');
    assert.equal(reply?.session?.candidateId,h.opened.playback.session.candidateId);
  }finally{h.close();}
});

test('native open disposition ends finalized games after grace',()=>{
  const h=fixture();
  try{
    h.finish();
    const draining=h.send(0);
    assert.equal(draining.session.state,'draining');
    h.advance(draining.session.graceEndsAt-initial);
    assert.deepEqual(h.command({kind:'open',gameId:'100'}).disposition,{kind:'ended',reason:'final'});
  }finally{h.close();}
});

test('native open disposition rejects games outside the feed window',()=>{
  const h=fixture();try{
    h.scheduleFuture();
    assert.deepEqual(h.command({kind:'open',gameId:'100'}).disposition,{kind:'reject'});
  }finally{h.close();}
});

test('native open disposition rejects games without a playable feed',()=>{
  const h=fixture(0);try{
    assert.deepEqual(h.opened.disposition,{kind:'reject'});
  }finally{h.close();}
});

test('native draining ended observation ends media instead of refreshing',()=>{
  const h=fixture();try{
    h.finish();
    assert.equal(h.send(0).session.state,'draining');
    const reply=h.send(0,{ended:true});
    assert.deepEqual(reply?.disposition,{kind:'ended',reason:'media'});
  }finally{h.close();}
});

test('native deferred display retains its exact deadline across open reconciliation',()=>{
  const h=fixture();try{
    const deferred=h.send(0,{retry:true,deferred:{reason:'capacity',retryAfterMs:3000}});
    assert.equal(deferred.kind,'session');
    assert.deepEqual(deferred.display,{kind:'checking',retryAt:initial+3000});
    h.advance(1000);
    const early=h.send(0);
    assert.equal(early.kind,'session');
    assert.deepEqual(early.display,{kind:'checking',retryAt:initial+3000});
    assert.deepEqual(early.session,h.opened.playback.session);
    h.advance(3000);
    assert.equal(h.send(0).session.generation,1);
  }finally{h.close();}
});

test('native next rejects stale generations without replaying a committed mutation',()=>{
  const h=fixture();try{
    const next=h.send(0,{next:true});
    assert.equal(next.session?.generation,1);
    const replay=h.send(0,{next:true});
    assert.equal(replay.status,409);
    assert.deepEqual(replay.disposition,{kind:'reconcile'});
    assert.equal(h.send(1).session.candidateId,next.session.candidateId);
  }finally{h.close();}
});

test('native session capacity waits for resources instead of rejecting user intent',()=>{
  const h=fixture();try{
    for(let count=1;count<32;count++)assert.equal(h.command({kind:'open',gameId:'100'}).kind,'playback');
    const full=h.command({kind:'open',gameId:'100'});
    assert.equal(full.status,429);
    assert.deepEqual(full.disposition,{kind:'reopen'});
  }finally{h.close();}
});

test('closed session metadata cannot block a live open or increase the active session limit',()=>{
  const h=fixture();try{
    const sessions=[h.opened.playback.session];
    for(let count=1;count<32;count++)sessions.push(h.command({kind:'open',gameId:'100'}).playback.session);
    h.finish();
    const draining=h.send(0);
    const heartbeat=session=>h.command({kind:'session',sessionId:session.id,generation:0});
    for(let elapsed=60_000;elapsed<draining.session.graceEndsAt-initial;elapsed+=60_000){
      h.advance(elapsed);sessions.forEach(heartbeat);
    }
    h.advance(draining.session.graceEndsAt-initial);
    assert.deepEqual(heartbeat(sessions[0]).disposition,{kind:'ended',reason:'final'});
    h.liveReplacement();
    const live=h.command({kind:'open',gameId:'200',manual:true});
    assert.equal(live.kind,'playback',`Closed metadata must yield a bounded slot to a new live session. ${JSON.stringify(live)}`);
    const retained=sessions.map(heartbeat).filter(reply=>reply.disposition?.kind==='ended');
    assert.equal(retained.length,31,'Only one closed session needs eviction for one live open');
    for(let count=1;count<32;count++)assert.equal(h.command({kind:'open',gameId:'200',manual:true}).kind,'playback');
    const full=h.command({kind:'open',gameId:'200',manual:true});
    assert.equal(full.status,429,'The active session limit stays at32');
  }finally{h.close();}
});

const stableOpen={kind:'open',gameId:'100',requestId:'00000000-0000-4000-8000-000000000001'};
for(const initialCandidateId of [undefined,'a']){
  test(`native stable open replaces a reassigned owner with ${initialCandidateId?'exact':'automatic'} initial selection`,()=>{
    const open={...stableOpen,...(initialCandidateId?{initialCandidateId}:{})};
    const h=fixture(1,open);
    try{
      const old=h.opened.playback.session;
      assert.equal(old.candidateId,'a');
      assert.equal(h.verifications.length,1);
      h.advance(1000);
      h.correctHomeId('corrected-home-id');
      assert.equal(h.verifications.length,2,'The corrected schedule must complete a fresh native verification');
      assert.equal(h.verifications[1].candidateId,'a','The public candidate ID stays the same');
      const authorize=session=>h.command({kind:'authorize',sessionId:session.id,candidateId:session.candidateId,generation:session.generation});
      assert.equal(authorize(old).status,410,'The previous owner must no longer authorize');
      const replacement=h.command(open);
      assert.equal(replacement.kind,'playback',JSON.stringify(replacement));
      assert.notEqual(replacement.playback.session.id,old.id,'Stable reconciliation must retire the unauthorized prior session');
      assert.equal(replacement.playback.selected?.id,'a');
      assert.equal(replacement.playback.selected.availability.checkedAt,initial+1000);
      assert.equal(authorize(replacement.playback.session).kind,'authorized');
      assert.deepEqual(h.command(open),replacement,'A lost replacement response must reconcile without another open');
      const late=h.send(old.generation,{failure:true});
      assert.equal(late.status,410,'A late callback from the retired session cannot fail the replacement');
      assert.deepEqual(late.disposition,{kind:'reopen'});
      assert.deepEqual(h.command(open),replacement);
    }finally{h.close();}
  });
}

for(const [intent,extra] of [['heartbeat',{}],['same-ID selection',{candidateId:'a'}],['next',{next:true}]]){
  test(`native ${intent} reconciles a reassigned owner instead of returning an unusable session`,()=>{
    const h=fixture(1,stableOpen);
    try{
      h.advance(1000);
      h.correctHomeId('corrected-home-id');
      assert.equal(h.verifications.length,2);
      const reply=h.send(0,extra);
      assert.equal(reply.kind,'error',JSON.stringify(reply));
      assert.equal(reply.status,410);
      assert.deepEqual(reply.disposition,{kind:'reconcile'});
    }finally{h.close();}
  });
}

test('native stable owner replacement frees its slot at the session capacity limit',()=>{
  const h=fixture(1,stableOpen);
  try{
    for(let count=1;count<32;count++)assert.equal(h.command({kind:'open',gameId:'100'}).kind,'playback');
    h.advance(1000);
    h.correctHomeId('corrected-home-id');
    const replacement=h.command(stableOpen);
    assert.equal(replacement.kind,'playback',JSON.stringify(replacement));
    assert.notEqual(replacement.playback.session.id,h.opened.playback.session.id);
    assert.equal(replacement.playback.selected?.id,'a');
    const full=h.command({kind:'open',gameId:'100'});
    assert.equal(full.status,429);
    assert.deepEqual(full.disposition,{kind:'reopen'});
  }finally{h.close();}
});

test('native stable open preserves manual sessions across listed ownership changes',()=>{
  const open={...stableOpen,manual:true};
  const h=fixture(1,open);
  try{
    h.advance(1000);
    h.correctHomeId('corrected-home-id');
    assert.deepEqual(h.command(open).playback.session,h.opened.playback.session);
    assert.deepEqual(h.send(0).session,h.opened.playback.session);
  }finally{h.close();}
});

test('native stable open preserves pending retry deadlines and committed generations',()=>{
  const h=fixture(1,stableOpen);
  try{
    h.send(0,{retry:true,deferred:{reason:'capacity',retryAfterMs:3000}});
    h.advance(1000);
    const pending=h.command(stableOpen).playback;
    assert.deepEqual(pending.session,h.opened.playback.session);
    assert.deepEqual(pending.display,{kind:'checking',retryAt:initial+3000});
    h.advance(3000);
    const committed=h.send(0);
    assert.equal(committed.session.generation,1);
    const reconciled=h.command(stableOpen).playback;
    assert.deepEqual(reconciled.session,committed.session);
    assert.equal(reconciled.selected.id,'a');
  }finally{h.close();}
});
