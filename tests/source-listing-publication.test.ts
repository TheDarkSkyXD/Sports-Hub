import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import {FootballStore} from '../lib/football/adapters/store.ts';
import {detailIdentity} from '../lib/football/domain/source-policy.ts';
import type {CandidateLocator,Game,Observation} from '../lib/football/shared.ts';

const at=Date.parse('2026-10-25T17:00:00Z');
const game:Game={id:'401873017',league:'nfl',name:'San Francisco 49ers at Atlanta Falcons',date:new Date(at).toISOString(),
  away:{name:'San Francisco 49ers',short:'49ers',abbreviation:'SF',color:'112233',score:null},
  home:{name:'Atlanta Falcons',short:'Falcons',abbreviation:'ATL',color:'332211',score:null},
  status:'in',lifecycle:'live',detail:'Q1',redzone:false};
const source={id:'fixture',url:'https://fixture.example/list',family:'fixture',parserVersion:2,leagues:['nfl' as const]};

const scenarios=[
  {name:'a listing accepted after parsing still publishes its resolved feeds',acceptanceDelay:1,
    locator:{provider:'gooz',playerId:'101'}},
  {name:'a provider revision retries previously missing feeds before their old cooldown expires',acceptanceDelay:0,cachedMissing:true,
    locator:{provider:'gooz',playerId:'101'}},
  {name:'TVApp source health retains its feed after event identity is attached',acceptanceDelay:0,
    locator:{provider:'tvapp',gameId:game.id,eventUrl:'https://fixture.example/event',source:'admin',sourceId:'nfl-1',
      streamNo:1,kickoff:at,title:game.name,teams:[game.away.name,game.home.name]}},
  {name:'catalog source health retains its feed after event identity is attached',acceptanceDelay:0,
    locator:{provider:'catalog-stream',gameId:game.id,eventUrl:'https://fixture.example/event',source:'livesportpro',
      eventId:'falcons-49ers',sourceName:'admin',sourceId:'nfl-1',streamNo:1,kickoff:at,title:game.name,
      teams:[game.away.name,game.home.name]}},
] satisfies {name:string;acceptanceDelay:number;cachedMissing?:boolean;locator:CandidateLocator}[];

for(const scenario of scenarios)test(scenario.name,async()=>{
  const directory=mkdtempSync(join(tmpdir(),'source-listing-publication-'));
  let clock=at;
  const observation:Observation={id:'fixture:event',sourceId:source.id,url:'https://fixture.example/event',
    title:game.name,league:'nfl',teams:[game.away.name,game.home.name],kickoff:at,rawTime:game.date,observedAt:at,parserVersion:1};
  const path=join(directory,'state.sqlite');
  if('cachedMissing' in scenario&&scenario.cachedMissing){
    const store=new FootballStore(path),previous={...observation,observedAt:at-1000};
    store.savePartition('nfl',{at:at-1000,games:[game]});
    store.saveListingAttempt(source.id,{at:at-1000,outcome:'parsed',count:1,parserVersion:1,nextEligibleAt:at+1_800_000},
      [{observation:previous,result:{kind:'matched',gameId:game.id}}]);
    store.saveDetailEvidence({observationId:observation.id,generation:'previous',identity:detailIdentity(previous),
      at:at-1000,nextEligibleAt:at+1_800_000,outcome:'unresolved',reason:'no-compatible-media',failures:0});
    store.close();
  }
  const coordinator=createFootballCoordinator(path,{
    now:()=>clock,sources:[source],schedules:[{id:'nfl',league:'nfl',sport:'football',path:'football/nfl',group:null}],
    readSchedule:async()=>({games:[game],league:'nfl',at:clock}),readHtml:async()=>'<main>fixture</main>',
    parseListings:()=>{clock=at+scenario.acceptanceDelay;return {outcome:'parsed',observations:[observation]};},
    enrichObservation:value=>value,
    compatiblePlayers:()=>[{id:'feed',label:'Feed',locator:scenario.locator}],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
  });
  try{
    await coordinator.refresh(true);
    for(let turn=0;turn<30;turn++)await new Promise<void>(resolve=>setImmediate(resolve));
    const reply=await coordinator.command({kind:'sources'});
    assert.equal(reply.kind,'sources');
    if(reply.kind!=='sources')return;
    const published=reply.snapshot.games.find(row=>row.gameId===game.id);
    assert.deepEqual(published?.candidates.map(candidate=>candidate.id),['feed']);
    assert.equal(published?.health.counts.available,1);
    assert.equal(reply.snapshot.sources[0].matchedGameCount,1);
    assert.deepEqual(reply.snapshot.sources[0].links[0].evidence,{kind:'collected',checkedAt:clock,candidateIds:['feed']});
    assert.equal(reply.snapshot.sources[0].links[0].health.counts.available,1);
  }finally{
    await coordinator.stop();
    rmSync(directory,{recursive:true,force:true});
  }
});
