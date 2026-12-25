import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import type {CandidatePreparationResult,CandidateProbeResult} from '../lib/football/domain/ports.ts';
import type {Game,VerificationTarget} from '../lib/football/shared.ts';

const at=Date.parse('2026-10-25T18:00:00Z');
const drain=async()=>{for(let index=0;index<80;index++)await new Promise<void>(resolve=>setImmediate(resolve));};

for (const api of [true, false]) test(api
  ? 'published players resolve once per uncovered game independently of other games and active decoders'
  : 'page capture and discovery continue independently of occupied decoders with one retained target', async () => {
  const directory=mkdtempSync(join(tmpdir(),'parallel-verification-'));
  const preparations:Array<{target:VerificationTarget;finish:(value:CandidatePreparationResult)=>void}>=[];
  const decoders:Array<{target:VerificationTarget;finish:(value:CandidateProbeResult)=>void}>=[];
  const released:VerificationTarget[]=[];
  const reads:string[]=[];
  const games:Game[]=Array.from({length:api?49:5},(_,index)=>({id:String(100+index),league:'nfl',name:`Away ${index} at Home ${index}`,
    date:new Date(at).toISOString(),status:'in',lifecycle:'live',detail:'Q1',redzone:false,partitions:['nfl'],
    home:{name:`Home ${index}`,short:`Home ${index}`,abbreviation:`H${index}`,color:'112233',score:'0'},
    away:{name:`Away ${index}`,short:`Away ${index}`,abbreviation:`A${index}`,color:'332211',score:'0'}}));
  const coordinator=createFootballCoordinator(join(directory,'state.sqlite'),{
    now:()=>at,schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],
    readSchedule:async()=>({games,league:'nfl',at}),
    readHtml:async url=>{reads.push(url);return '<main>fixture</main>';},
    parseListings:()=>({outcome:'parsed',observations:games.map(game=>({id:`listing-${game.id}`,sourceId:'fixture',
      url:`https://fixture.example/${game.id}`,title:game.name,league:'nfl',teams:[game.away.name,game.home.name],
      kickoff:at,rawTime:'',observedAt:at,parserVersion:3}))}),
    enrichObservation:value=>value,
    compatiblePlayers:gameId=>[{id:`server-${gameId}`,label:'Server',locator:api
      ? {provider:'gooz',playerId:gameId}
      : {provider:'streameast',channelId:gameId}}],
    prepareCandidate:Object.assign(async(_locator,signal,_progress,target)=>{
      const held=Promise.withResolvers<CandidatePreparationResult>();
      preparations.push({target,finish:held.resolve});
      signal.addEventListener('abort',()=>held.resolve({kind:'deferred',reason:'cancelled',retryAfterMs:2000}),{once:true});
      return held.promise;
    },{concurrency:3}),
    probeCandidate:Object.assign(async(_locator,signal,_progress,target)=>{
      const held=Promise.withResolvers<CandidateProbeResult>();
      decoders.push({target,finish:held.resolve});
      signal.addEventListener('abort',()=>held.resolve({kind:'deferred',reason:'cancelled',retryAfterMs:2000}),{once:true});
      return held.promise;
    },{concurrency:1}),
    releaseVerification:async target=>{released.push(target);},
  });
  try{
    await coordinator.refresh(true);await drain();
    assert.equal(reads.length,games.length+1,'every source event is discovered while preparation is held');
    if (api) {
      assert.deepEqual(preparations.map(row=>row.target.gameId).sort(), games.map(game=>game.id));
      await coordinator.command({kind:'check-sources',gameIds:[games.at(-1)!.id],retry:false});
      await drain();
      assert.equal(preparations.length,games.length,'repeated demand shares the same in-flight lookup');
    } else {
      assert.equal(preparations.length,3,'page capture keeps its separate limit');
    }
    assert.equal(decoders.length,0,'unprepared attempts do not allocate decoders');
    preparations[0].finish({kind:'prepared'});await drain();
    assert.equal(decoders.length,1);assert.deepEqual(decoders[0].target,preparations[0].target);
    preparations[1].finish({kind:'prepared'});await drain();
    assert.equal(decoders.length,1,'ready providers cannot exceed the decoder budget');
    const reply=await coordinator.command({kind:'sources'});assert.equal(reply.kind,'sources');
    if(reply.kind==='sources')assert.equal(reply.snapshot.games.flatMap(game=>game.candidates).some(candidate=>candidate.availability.kind==='playable'),false);
    decoders[0].finish({kind:'unavailable',reason:'playback',phase:'decode'});await drain();
    assert.equal(preparations.length,api?games.length:4,'releasing a decoder only admits outstanding work');
    assert.equal(decoders.length,2);assert.deepEqual(decoders[1].target,preparations[1].target);
  }finally{
    await coordinator.stop();rmSync(directory,{recursive:true,force:true});
  }
  assert.ok(released.length>0,'ready attempts are explicitly released during shutdown');
});
