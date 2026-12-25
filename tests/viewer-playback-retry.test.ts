import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import type {CandidateProbeResult,FootballDependencies} from '../lib/football/domain/ports.ts';
import type {Game,Session} from '../lib/football/shared.ts';

const at=Date.parse('2026-10-19T20:00:00Z');
const playable:CandidateProbeResult={kind:'playable',proof:{kind:'advancing-video',version:1,
  startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}};
const incomplete:CandidateProbeResult={kind:'deferred',reason:'upstream',phase:'capture',retryAfterMs:30_000};
const drain=async()=>{for(let turn=0;turn<80;turn++)await new Promise<void>(resolve=>setImmediate(resolve));};

for(const backgroundCount of [15,16,17,18])test(`watched playback failures receive fair retry turns with ${backgroundCount} older background retries`,async()=>{
  let now=at,publishBackground=false,publishSiblings=false,hold=false,active=0,peak=0;
  const games:Game[]=Array.from({length:backgroundCount+2},(_,index)=>({id:String(100+index),league:'nfl',
    name:`Away ${index} at Home ${index}`,date:new Date(at+20*60_000).toISOString(),status:'pre',
    lifecycle:'scheduled',detail:'Scheduled',redzone:false,partitions:['nfl'],
    home:{name:`Home ${index}`,short:`Home ${index}`,abbreviation:`H${index}`,color:'112233',score:null},
    away:{name:`Away ${index}`,short:`Away ${index}`,abbreviation:`A${index}`,color:'332211',score:null}}));
  const viewed=games.slice(0,2);
  const source={id:'fixture',url:'https://fixture.example/list',family:'fixture',parserVersion:3};
  const attempts:Array<{id:string;at:number}>=[];
  const pending=new Map<string,(result:CandidateProbeResult)=>void>();
  const probe:FootballDependencies['probeCandidate']=Object.assign(async(locator,signal,onProgress)=>{
    assert.ok(locator.provider==='gooz');
    const id=locator.playerId;
    attempts.push({id,at:now});onProgress({kind:'active',since:now});
    peak=Math.max(peak,++active);
    try{
      if(!hold)return viewed.some(game=>id===`${game.id}00`)?playable:incomplete;
      return await new Promise<CandidateProbeResult>(resolve=>{
        const finish=(result:CandidateProbeResult)=>{pending.delete(id);signal.removeEventListener('abort',abort);resolve(result);};
        const abort=()=>finish({kind:'deferred',reason:'cancelled',retryAfterMs:2000});
        pending.set(id,finish);signal.addEventListener('abort',abort,{once:true});
      });
    }finally{active--;}
  },{concurrency:4});
  const coordinator=createFootballCoordinator(':memory:',{now:()=>now,
    schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    sources:[source],
    readSchedule:async()=>({games,league:'nfl',at:now}),readHtml:async()=>'<main/>',
    parseListings:()=>({outcome:'parsed',observations:(publishBackground?games:viewed).map(game=>({
      id:`listing-${game.id}-${publishSiblings?'expanded':'initial'}`,sourceId:'fixture',
      url:`https://fixture.example/game/${game.id}/${publishSiblings?'expanded':'initial'}`,title:game.name,
      league:'nfl',teams:[game.away.name,game.home.name],kickoff:Date.parse(game.date??''),rawTime:'',observedAt:now,parserVersion:3}))}),
    enrichObservation:value=>value,
    compatiblePlayers:gameId=>Array.from({length:publishSiblings&&viewed.some(game=>game.id===gameId)?41:1},(_,index)=>({
      id:`feed-${gameId}-${index}`,label:`Feed ${index}`,locator:{provider:'gooz' as const,playerId:`${gameId}${String(index).padStart(2,'0')}`}})),
    probeCandidate:probe});
  const sessions:Session[]=[];
  const refresh=async()=>{await coordinator.refresh(true);await drain();};
  const renew=async()=>{
    for(const session of sessions){
      const reply=await coordinator.command({kind:'session',sessionId:session.id,generation:session.generation,failure:false,retry:false});
      assert.ok(reply.kind==='session',JSON.stringify(reply));
    }
  };
  try{
    await refresh();
    for(const game of viewed){
      const opened=await coordinator.command({kind:'open',gameId:game.id,manual:false});
      assert.ok(opened.kind==='playback');
      const failed=await coordinator.command({kind:'session',sessionId:opened.playback.session.id,
        generation:opened.playback.session.generation,failure:true,retry:false});
      assert.ok(failed.kind==='session');sessions.push(failed.session);
    }
    publishBackground=true;source.parserVersion++;await refresh();
    assert.equal(attempts.length,backgroundCount+2,'Every background feed completes its first incomplete check');
    hold=true;publishSiblings=true;source.parserVersion++;now=at+1000;await renew();await refresh();
    for(let elapsed=60_000;elapsed<=240_000;elapsed+=60_000){now=at+elapsed;await renew();await refresh();}
    now=at+299_999;await renew();await refresh();
    const published=await coordinator.command({kind:'sources'});
    assert.ok(published.kind==='sources');
    assert.deepEqual(published.snapshot.games.filter(game=>viewed.some(row=>row.id===game.gameId)).map(game=>game.candidates.length),[41,41]);
    for(const game of viewed)assert.equal(attempts.filter(row=>row.id===`${game.id}00`).length,1,
      'Viewer failures must respect the five-minute cooldown');
    assert.equal(pending.size,4);
    now=at+300_000;await renew();await refresh();
    const before=attempts.length;
    for(let turn=0;turn<12;turn++){
      const finish=pending.values().next().value;
      assert.ok(finish);finish(incomplete);await drain();
    }
    const recovered=viewed.map(game=>attempts.filter(row=>row.id===`${game.id}00`).length);
    assert.deepEqual(recovered,[2,2],`Both watched failures should retry within 12 admissions: ${JSON.stringify(attempts.slice(before))}`);
    const firstAttempts=attempts.slice(before).filter(row=>attempts.findIndex(other=>other.id===row.id)===attempts.indexOf(row));
    assert.ok(firstAttempts.length>0,'Untouched feeds keep their fair turns during playback recovery');
    assert.ok(attempts.slice(before).some(row=>!viewed.some(game=>row.id.startsWith(game.id))),
      'Background checks continue during viewer recovery');
    assert.equal(peak,4,'Viewer recovery does not increase the verification concurrency');
  }finally{await coordinator.stop();}
});

test('cancelled verification holds its slot until cleanup acknowledges and cannot publish late proof',async()=>{
  const games:Game[]=['100','200'].map(id=>({id,league:'nfl',name:`Away ${id} at Home ${id}`,
    date:new Date(at+86_400_000).toISOString(),status:'pre',lifecycle:'scheduled',detail:'Scheduled',
    redzone:false,partitions:['nfl'],
    home:{name:`Home ${id}`,short:`Home ${id}`,abbreviation:`H${id}`,color:'112233',score:null},
    away:{name:`Away ${id}`,short:`Away ${id}`,abbreviation:`A${id}`,color:'332211',score:null}}));
  games[0]={...games[0],status:'unknown',lifecycle:'unknown'};
  let active=0,peak=0,closing=false;
  const attempts:Array<{gameId:string;aborted:boolean;finish:()=>void}>=[];
  const probe:FootballDependencies['probeCandidate']=Object.assign(async(_locator,signal,_progress,target)=>{
    peak=Math.max(peak,++active);
    try{
      await new Promise<void>(resolve=>{
        const attempt={gameId:target.gameId,aborted:false,finish:resolve};
        attempts.push(attempt);
        signal.addEventListener('abort',()=>{attempt.aborted=true;if(closing)resolve();},{once:true});
      });
      return playable;
    }finally{active--;}
  },{concurrency:4});
  const coordinator=createFootballCoordinator(':memory:',{now:()=>at,
    schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],
    readSchedule:async()=>({games,league:'nfl',at}),readHtml:async()=>'<main/>',
    parseListings:()=>({outcome:'parsed',observations:games.map(game=>({id:`listing-${game.id}`,
      sourceId:'fixture',url:`https://fixture.example/game/${game.id}`,title:game.name,league:'nfl',
      teams:[game.away.name,game.home.name],kickoff:Date.parse(game.date??''),rawTime:'',observedAt:at,parserVersion:3}))}),
    enrichObservation:value=>value,
    compatiblePlayers:gameId=>Array.from({length:8},(_,index)=>({id:`feed-${gameId}-${index}`,label:`Feed ${index}`,
      locator:{provider:'gooz' as const,playerId:`${gameId}${index}`}})),probeCandidate:probe});
  try{
    await coordinator.refresh(true);await drain();
    assert.equal(attempts.length,4);
    games[0]={...games[0],status:'in',lifecycle:'live'};
    await coordinator.refresh(true);await drain();
    assert.equal(attempts.filter(attempt=>attempt.aborted).length,3);
    assert.equal(attempts.length,4,'Cancellation requests cannot release physical capacity');
    assert.equal(active,4);
    for(let turn=0;turn<3;turn++){await coordinator.command({kind:'sources'});await coordinator.refresh(true);}
    assert.equal(attempts.filter(attempt=>attempt.aborted).length,3,'Repeated planning preserves the background attempt');
    const cancelled=attempts.filter(attempt=>attempt.aborted);
    cancelled[0].finish();await drain();
    assert.equal(attempts.length,5,'One acknowledgement admits exactly one replacement');
    assert.equal(attempts[4].gameId,'100');
    const snapshot=await coordinator.command({kind:'sources'});
    assert.ok(snapshot.kind==='sources');
    assert.equal(snapshot.snapshot.games.find(game=>game.gameId==='200')?.workingChoiceCount,0,
      'A cancelled attempt cannot publish late playable proof');
    for(const attempt of cancelled.slice(1))attempt.finish();
    await drain();
    assert.equal(attempts.length,7);
    assert.equal(peak,4);
    assert.equal(active,4);
  }finally{
    closing=true;
    const stopped=coordinator.stop();
    for(const attempt of attempts)attempt.finish();
    await stopped;
  }
});
