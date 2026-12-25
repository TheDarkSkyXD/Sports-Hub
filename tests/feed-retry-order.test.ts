import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import type {Game} from '../lib/football/shared.ts';
import type {CandidateProbeResult,FootballDependencies} from '../lib/football/domain/ports.ts';

test('an older due sibling receives admission ahead of more recently due siblings',async()=>{
 const initial=Date.parse('2026-10-24T18:00:00Z');let clock=initial;
 const calls:{id:string;at:number}[]=[];
 const game:Game={id:'100',league:'nfl',name:'Away at Home',date:new Date(initial).toISOString(),status:'in',lifecycle:'live',detail:'Live',redzone:false,partitions:['nfl'],home:{name:'Home',short:'Home',abbreviation:'H',color:'112233',score:null},away:{name:'Away',short:'Away',abbreviation:'A',color:'332211',score:null}};
 const probe:FootballDependencies['probeCandidate']=(locator,signal)=>{
  assert.equal(locator.provider,'gooz');if(locator.provider!=='gooz')throw new Error('Expected fixture provider');
  calls.push({id:locator.playerId,at:clock});
  if(clock===initial)return Promise.resolve({kind:'deferred',reason:'unverified',phase:'ownership',retryAfterMs:locator.playerId==='19'?30000:300000});
  return new Promise<CandidateProbeResult>(resolve=>signal.addEventListener('abort',()=>resolve({kind:'deferred',reason:'cancelled',retryAfterMs:2000}),{once:true}));
 };
 const coordinator=createFootballCoordinator(':memory:',{now:()=>clock,schedules:[{id:'nfl',league:'nfl',path:'',group:null}],sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],readSchedule:async()=>({games:[game],league:'nfl',at:clock}),readHtml:async()=>'<main/>',parseListings:()=>({outcome:'parsed',observations:[{id:'listing',sourceId:'fixture',url:'https://fixture.example/game',title:game.name,league:'nfl',teams:['Away','Home'],kickoff:initial,rawTime:'',observedAt:clock,parserVersion:3}]}),enrichObservation:o=>o,compatiblePlayers:()=>Array.from({length:20},(_,i)=>({id:'server-'+String(i).padStart(2,'0'),label:'Server '+i,locator:{provider:'gooz',playerId:String(i)}})),probeCandidate:Object.assign(probe,{concurrency:4})});
 try{
  await coordinator.refresh(true);
  for(let i=0;i<100&&calls.length<20;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(calls.length,20);
  for(let i=0;i<20;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  clock=initial+300000;await coordinator.refresh(true);
  for(let i=0;i<30;i++)await new Promise<void>(resolve=>setImmediate(resolve));
  const retries=calls.filter(c=>c.at===clock).map(c=>c.id);
  console.log(JSON.stringify({oldestDue:'19',oldestOverdueMs:270000,newerOverdueMs:0,admitted:retries}));
  assert.ok(retries.includes('19'),'The four retry admissions must include the sibling due 4m30s earlier');
 }finally{await coordinator.stop();}
});

