import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {z} from 'zod';
import {parseListings, SOURCES} from '../lib/football/adapters/sources.ts';
import {createSourceEventMatcher, matchObservation} from '../lib/football/domain/matching.ts';
import {GameSchema, ObservationSchema, isMatchupGame} from '../lib/football/shared.ts';

const fixture=z.object({cases:z.array(z.object({operation:z.string(),input:z.record(z.unknown())}))})
  .parse(JSON.parse(readFileSync(new URL('./fixtures/rust-pipeline-domain.json',import.meta.url),'utf8')));
const input=fixture.cases.find(row=>row.operation==='match')?.input;
assert.ok(input);
const game=GameSchema.parse(z.array(z.unknown()).parse(input.games)[0]);
assert.ok(isMatchupGame(game));
const observation=ObservationSchema.parse(input.observation);
const now=z.number().parse(input.now);

test('different Unicode participant names cannot match through a shared Latin suffix',()=>{
  const scheduled='Москва Bears',observed='Казань Bears';
  const scheduledGame={...game,home:{...game.home,name:scheduled,short:scheduled,abbreviation:scheduled}};
  assert.deepEqual(matchObservation({...observation,teams:[scheduled,game.away.name]},[scheduledGame],now),
    {kind:'matched',gameId:game.id});
  assert.deepEqual(matchObservation({...observation,teams:[observed,game.away.name]},[scheduledGame],now),
    {kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]});
});

test('different non-Latin fighter names cannot match through their title separator',()=>{
  const combat=GameSchema.parse({id:'boxing-1',league:'boxing',name:'山田太郎 vs 佐藤健',
    date:game.date,combat:{eventId:'1'},status:'pre',lifecycle:'scheduled',detail:'Scheduled'});
  const row={...observation,league:'boxing' as const,teams:null,title:combat.name};
  assert.deepEqual(matchObservation(row,[combat],now),{kind:'matched',gameId:'boxing-1'});
  assert.deepEqual(matchObservation({...row,title:'張偉 vs 李明'},[combat],now),
    {kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]});
});

test('generic American football listings cannot match a basketball schedule',()=>{
  const source=SOURCES.find(row=>row.id==='livesportpro');
  assert.ok(source);
  const names=['Shared Home','Shared Away'];
  const payload=JSON.stringify([{id:'scope-proof',title:names.join(' vs '),category:'american-football',
    date:now,sources:[],teams:{home:{name:names[0]},away:{name:names[1]}}}]);
  const parsed=parseListings(source,payload,now);
  assert.equal(parsed.outcome,'parsed');
  assert.equal(parsed.observations.length,1);
  const fields={...game,date:new Date(now).toISOString(),home:{...game.home,name:names[0],short:names[0],abbreviation:names[0]},
    away:{...game.away,name:names[1],short:names[1],abbreviation:names[1]}};
  const match=createSourceEventMatcher([fields]);
  assert.equal(match(parsed.observations[0],{undated:'none',externalGameId:null},now).kind,'matched');
  const wrongSport=createSourceEventMatcher([GameSchema.parse({...fields,id:'nba-scope-proof',league:'nba'})]);
  assert.equal(wrongSport(parsed.observations[0],{undated:'none',externalGameId:null},now).kind,'rejected');
});

test('a verified event reference resolves unfamiliar labels without bypassing event dates',()=>{
  const eventRef={provider:'espn' as const,league:game.league,id:'401700001'};
  const match=createSourceEventMatcher([{...game,eventRef}]);
  const row={...observation,eventRef,teams:['Unmapped home label','Unmapped away label'] as [string,string]};
  assert.deepEqual(match(row,{undated:'none',externalGameId:game.id},now).match,
    {kind:'matched',gameId:game.id});
  assert.equal(match({...row,kickoff:(row.kickoff??now)+86400000},
    {undated:'none',externalGameId:game.id},now).kind,'rejected');
});

test('a verified event reference selects its game from overlapping same-team windows',()=>{
  const eventRef={provider:'espn' as const,league:game.league,id:'401700001'};
  const first={...game,eventRef};
  const second={...game,id:'second-event',eventRef:{...eventRef,id:'401700002'},date:new Date(Date.parse(game.date??'')+2*3600000).toISOString()};
  const match=createSourceEventMatcher([first,second]);
  assert.deepEqual(match({...observation,eventRef},{undated:'none',externalGameId:game.id},now).match,
    {kind:'matched',gameId:game.id});
  assert.equal(match(observation,{undated:'none',externalGameId:null},now).kind,'possible');
});

test('global professional alias owners retain ambiguity and allow a verified dated opponent anchor',()=>{
  const team=(id:string,name:string)=>({...game.home,id,name,short:name,abbreviation:name,aliases:[]});
  const mets=team('espn:mlb:21','New York Mets'),cubs=team('espn:mlb:16','Chicago Cubs');
  const braves=team('espn:mlb:15','Atlanta Braves');
  const scheduled={...game,id:'mlb-global',league:'mlb' as const,home:mets,away:braves};
  const row={...observation,league:'mlb' as const,title:'New York vs Braves',teams:['New York','Braves'] as [string,string]};
  assert.deepEqual(matchObservation(row,[scheduled],now),{kind:'matched',gameId:'mlb-global'});
  assert.deepEqual(matchObservation({...row,title:'New York vs Chicago',teams:['New York','Chicago']},
    [{...scheduled,away:cubs}],now),{kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]});
  assert.deepEqual(matchObservation({...row,kickoff:null},[scheduled],now),
    {kind:'unmatched',reason:'unverified-contextual-kickoff',possibleGameIds:['mlb-global']});
});
