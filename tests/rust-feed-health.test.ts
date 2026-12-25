import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {z} from 'zod';
import {CandidateSchema,GameSchema,ObservationSchema,StreameastCatalogSchema} from '../lib/football/shared.ts';
import {pipelineView} from '../native/collector/bridge.cjs';
import {roomSourceInventory,sourceInventory} from '../lib/football/domain/source-inventory.ts';
import {policyCandidate,policyInput} from './fixtures/native-policy-ui-input.ts';

const inputSchema=z.object({at:z.number(),games:z.array(GameSchema),candidates:z.array(z.tuple([z.string(),z.array(CandidateSchema)])),
  observations:z.array(ObservationSchema),availability:z.record(z.unknown())}).passthrough();
const corpus=z.object({cases:z.array(z.object({input:z.unknown()}))}).parse(JSON.parse(readFileSync(new URL('./fixtures/rust-pipeline-views.json',import.meta.url),'utf8')));
function fixture(){return inputSchema.parse(structuredClone(corpus.cases[0].input));}
const rowSchema=z.object({gameId:z.string(),health:z.unknown(),watchable:z.unknown(),sources:z.unknown(),sourceLinks:z.array(z.object({health:z.unknown(),evidence:z.unknown()}))}).passthrough();
const outputSchema=z.object({games:z.array(rowSchema),sources:z.array(z.object({summary:z.unknown(),scopes:z.array(z.object({league:z.string(),summary:z.unknown()})),links:z.array(z.object({health:z.unknown(),classification:z.unknown()}))})),overview:z.unknown()});
function full(input:ReturnType<typeof fixture>){return outputSchema.parse(JSON.parse(pipelineView('sourceInventory',JSON.stringify(input))));}
const counts={available:0,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0};
const states=[
  {availability:{kind:'unknown'},kind:'waiting',retry:null},
  {availability:{kind:'checking',progress:{kind:'queued'}},kind:'queued',retry:null},
  {availability:{kind:'checking',progress:{kind:'active',since:10}},kind:'active',retry:null},
  {availability:{kind:'checking',progress:{kind:'deferred',reason:'capacity',retryAt:30}},kind:'deferred',retry:30},
  {availability:{kind:'unavailable',reason:'upstream',checkedAt:10,retryAt:40},kind:'unavailable',retry:40},
  {availability:{kind:'playable',checkedAt:10},kind:'available',retry:null},
];
for(const state of states)test(`native feed health projects ${state.kind} and retry boundary`,()=>{
  const input=fixture();input.availability={'gooz:1':state.availability};
  const expected={counts:{...counts,[state.kind]:1},status:state.kind==='unavailable'?{kind:'unavailable',checkedAt:10,retryAt:40}:{kind:state.kind,count:1},nextRetryAt:state.retry};
  assert.deepEqual(full(input).games[0].health,expected);
});
test('native aliases share a physical check while equal IDs in separate games stay independent',()=>{
  const input=fixture(),candidate=input.candidates[0][1][0];
  input.candidates[0][1].push({...candidate,id:'alias'});
  input.games.push({...input.games[0],id:'second'});
  input.candidates.push(['second',[{...candidate,gameId:'second'}]]);
  input.freshGameIds=['100','second'];input.availability={'gooz:1':{kind:'unknown'},alias:{kind:'unknown'}};
  const snapshot=full(input);
  assert.deepEqual(snapshot.games.map(game=>game.health),Array(2).fill({counts:{...counts,waiting:1},status:{kind:'waiting',count:1},nextRetryAt:null}));
  assert.deepEqual(snapshot.overview&&z.array(z.object({scope:z.string(),health:z.unknown()})).parse(snapshot.overview).find(row=>row.scope==='all')?.health,
    {counts:{...counts,waiting:2},status:{kind:'waiting',count:2},nextRetryAt:null});
});
test('native compact and full room paths agree on locator identity and watchability',()=>{
  const input=fixture(),candidate=input.candidates[0][1][0];input.candidates[0][1].push({...candidate,id:'alias'});
  input.availability={'gooz:1':{kind:'playable',checkedAt:10},alias:{kind:'playable',checkedAt:10}};
  const snapshot:unknown=JSON.parse(pipelineView('sourceInventory',JSON.stringify(input)));
  const compact:unknown=JSON.parse(pipelineView('roomSourceInventory',JSON.stringify(input)));
  assert.deepEqual(compact,JSON.parse(pipelineView('roomSources',JSON.stringify(snapshot))));
  assert.deepEqual(z.object({games:z.array(z.object({health:z.unknown(),watchable:z.boolean()}))}).parse(compact).games,
    [{health:{counts:{...counts,available:1},status:{kind:'available',count:1},nextRetryAt:null},watchable:true}]);
});
test('native watchability preserves source URLs and final grace boundaries',()=>{
  const input=fixture();input.visibleGameIds=['100'];input.candidates=[];
  input.games[0]={...input.games[0],sourceUrl:'https://fixture.example/player'};
  assert.equal(full(input).games[0].watchable,true);
  input.games[0]={...input.games[0],status:'post',lifecycle:'final',finalObservedAt:input.at-1000,graceEndsAt:input.at+1000};
  assert.equal(full(input).games[0].watchable,true);
  input.at+=1000;
  assert.equal(full(input).games[0].watchable,false);
});
test('custom identity callbacks remain full-only while compact health derives native locator identities',()=>{
  const input=policyInput(['1','2'].map(id=>({candidate:policyCandidate(id),availability:{kind:'unknown'}})));
  let calls=0;
  input.candidateIdentity=()=>{calls++;return 'custom-physical-route';};
  assert.equal(sourceInventory(input).games[0].health.counts.waiting,1);
  assert.equal(calls,2);
  assert.equal(roomSourceInventory(input).games[0].health.counts.waiting,2);
  assert.equal(calls,2);
});
test('native source and league summaries retain waiting collection and pending links',()=>{
  const snapshot=full(fixture());
  const health={counts:{...counts,waiting:1},status:{kind:'waiting',count:1},nextRetryAt:null};
  assert.deepEqual(snapshot.sources[0].summary,{status:'parsed',attention:false,health,matchedGameCount:1,incomplete:false});
  assert.deepEqual(snapshot.sources[0].scopes[0].summary,{status:'parsed',attention:false,health,matchedGameCount:1,incomplete:false});
  assert.deepEqual(snapshot.games[0].sources,[{sourceId:'fixture',health,groupedEvidence:null}]);
  assert.deepEqual(snapshot.sources[0].links[0].classification,{kind:'league',league:'nfl'});
  assert.deepEqual(snapshot.sources[0].links[0].health,health);
});
test('native health keeps an empty collection distinct from uncollected references',()=>{
  const input=fixture();input.candidates=[];
  const snapshot=full(input);
  assert.deepEqual(snapshot.games[0].health,{counts,status:{kind:'no-current-feed'},nextRetryAt:null});
  assert.equal(snapshot.games[0].watchable,false);
});

function collectedInput(){
  const input=fixture();
  const observation=input.observations[0];
  input.details=[{observationId:observation.id,sourceId:'fixture',generation:JSON.stringify([
    observation.sourceId,observation.url,observation.teams,observation.kickoff,observation.observedAt,observation.parserVersion]),
    at:input.at,nextEligibleAt:input.at+1800000,outcome:'resolved',players:[{id:'gooz:1',label:'Fixture player',locator:input.candidates[0][1][0].locator}]}];
  return input;
}
for(const published of [true,false])test(`native grouped collection health excludes retained feeds with ${published?'replacement':'empty'} references`,()=>{
  const input=collectedInput(),old=input.candidates[0][1][0],observation=input.observations[0];
  const replacement={...old,id:'replacement',locator:{provider:'gooz',playerId:'2'}};
  input.candidates[0][1].push(replacement);
  input.observations.push({...observation,id:'second-page',url:'https://fixture.example/second-page'});
  input.details=input.observations.map(row=>({observationId:row.id,sourceId:row.sourceId,
    generation:JSON.stringify([row.sourceId,row.url,row.teams,row.kickoff,row.observedAt,row.parserVersion]),
    at:input.at,nextEligibleAt:input.at+1800000,outcome:'resolved',
    players:published?[{id:replacement.id,label:replacement.label,locator:replacement.locator}]:[]}));
  input.availability={[old.id]:{kind:'playable',checkedAt:input.at},replacement:{kind:'playable',checkedAt:input.at}};
  const snapshot=full(input),source=z.array(z.object({health:z.unknown(),groupedEvidence:z.unknown()})).parse(snapshot.games[0].sources)[0];
  const sourceHealth={counts:{...counts,available:2},status:{kind:'available',count:2},nextRetryAt:null};
  const collectedHealth={counts:{...counts,available:published?1:0},status:published?{kind:'available',count:1}:{kind:'no-current-feed'},nextRetryAt:null};
  assert.deepEqual(snapshot.games[0].health,sourceHealth);
  assert.deepEqual(source.health,sourceHealth);
  assert.equal(snapshot.games[0].watchable,true);
  assert.deepEqual(snapshot.games[0].sourceLinks.map(link=>link.health),[collectedHealth,collectedHealth]);
  assert.deepEqual(source.groupedEvidence,{kind:'collected',checkedAt:input.at,candidateIds:published?['replacement']:[],health:collectedHealth});
});

test('native collected links restrict health and group all collected aliases',()=>{
  const input=collectedInput();
  input.candidates[0][1].push({...input.candidates[0][1][0],id:'unrelated',locator:{provider:'gooz',playerId:'2'}});
  input.availability={'gooz:1':{kind:'unavailable',reason:'upstream',checkedAt:10,retryAt:40},unrelated:{kind:'unknown'}};
  const snapshot=full(input);
  assert.deepEqual(snapshot.games[0].sourceLinks[0].health,{counts:{...counts,unavailable:1},status:{kind:'unavailable',checkedAt:10,retryAt:40},nextRetryAt:40});
  assert.deepEqual(z.array(z.object({groupedEvidence:z.unknown()})).parse(snapshot.games[0].sources)[0].groupedEvidence,
    {kind:'collected',checkedAt:input.at,candidateIds:['gooz:1'],
      health:{counts:{...counts,unavailable:1},status:{kind:'unavailable',checkedAt:10,retryAt:40},nextRetryAt:40}});
});
test('native status precedence keeps a working feed and still marks failed siblings for attention',()=>{
  const input=fixture(),candidate=input.candidates[0][1][0];
  input.candidates[0][1].push({...candidate,id:'failed',locator:{provider:'gooz',playerId:'2'}});
  input.availability={'gooz:1':{kind:'playable',checkedAt:10},failed:{kind:'unavailable',reason:'upstream',checkedAt:11,retryAt:40}};
  const snapshot=full(input);
  assert.deepEqual(snapshot.games[0].health,{counts:{...counts,available:1,unavailable:1},status:{kind:'available',count:1},nextRetryAt:40});
  assert.equal(z.object({attention:z.boolean()}).parse(snapshot.sources[0].summary).attention,true);
});
test('native retained detail references the newest exact collected history including empty results',()=>{
  const input=fixture();input.sources=[{id:'streameast',url:'https://v2.streameast.ga/nfl-streams/',family:'streameast',kind:'browser-catalog',leagues:['nfl']}];
  input.observations=[];input.candidates=[];
  const url='https://v2.streameast.ga/nfl/away-vs-home-1792432800/';
  function stored(at:number,detail:unknown){return {receivedAt:at,catalog:StreameastCatalogSchema.parse({runId:'4564a0ae-7171-4efa-a0ad-e86c58b6931e',sequence:0,startedAt:input.at-1000,
    state:{kind:'complete',at},categories:{nfl:{kind:'collected',at},ncaaf:{kind:'collected',at}},rejectedGames:[],events:[{id:'nfl:100',espnEventId:null,url,title:'Away at Home',league:'nfl',teams:['Away','Home'],kickoff:input.at,detail}]})};}
  const current=stored(input.at,{kind:'failed',at:input.at,reason:'rate-limited'});
  const previous=stored(input.at-100,{kind:'collected',at:input.at-100,servers:[]});
  const lastComplete=stored(input.at-500,{kind:'collected',at:input.at-500,servers:[]});
  input.streameastCatalog={current,previous,lastComplete};
  const read=()=>z.object({streameast:z.object({current:z.object({games:z.array(z.object({gameId:z.string().nullable(),retainedDetail:z.unknown()}))})})}).parse(JSON.parse(pipelineView('sourceInventory',JSON.stringify(input)))).streameast.current.games[0];
  const row=read();assert.equal(row.gameId,'100');
  assert.deepEqual(row.retainedDetail,{run:'previous',eventId:'nfl:100',eventUrl:url});
  current.catalog.events[0].detail={kind:'collected',at:input.at,servers:[]};
  assert.equal(read().retainedDetail,null);
});
