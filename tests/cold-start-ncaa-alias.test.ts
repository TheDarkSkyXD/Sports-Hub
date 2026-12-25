import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {z} from 'zod';
import COLLEGE_TEAM_CATALOG from '../lib/football/domain/college-teams.generated.json' with {type: 'json'};
import {createSourceEventMatcher,detailCandidateGameIds,matchObservation,normalizedName} from '../lib/football/domain/matching.ts';
import {MatchupGameSchema,ObservationSchema,type Game,type Observation} from '../lib/football/shared.ts';

// Captured in cold-start-audit-20261024/warm-games.json and warm-sources.json.
const now=1792894274441;
const date='2026-10-25T00:00Z';
const game=MatchupGameSchema.parse({
  eventRef:{provider:'espn',league:'ncaaf',id:'401908801'},
  id:'ncaaf-401908801',league:'ncaaf',name:'Bethel (MN) Royals at Macalester Scots',date,
  home:{id:'espn:ncaaf:2359',name:'Macalester Scots',short:'Macalester',abbreviation:'MAC',color:'000000',score:'3',
    aliases:['Macalester Scots','Macalester','Macalester','MAC']},
  away:{id:'espn:ncaaf:2802',name:'Bethel (MN) Royals',short:'Bethel (MN)',abbreviation:'BET',color:'002d62',score:'47',
    aliases:['Bethel (MN) Royals','Bethel (MN)','Bethel (MN)','BET']},
  season:2026,partitions:['d2-d3'],detail:'12:52 - 4th',redzone:false,status:'in',lifecycle:'live',
});
const listing=ObservationSchema.parse({
  id:'sportsurge:https://isportsurge.ws/watch/cfb/macalester-scots-bethel-royals/449100964',sourceId:'sportsurge',
  url:'https://isportsurge.ws/watch/cfb/macalester-scots-bethel-royals/449100964',
  title:'Macalester Scots vs Bethel Royals',teams:['Macalester Scots','Bethel Royals'],league:'ncaaf',
  kickoff:null,rawTime:'',observedAt:now,parserVersion:1,
});
const evidence={undated:'published-listing',externalGameId:null} satisfies Parameters<ReturnType<typeof createSourceEventMatcher>>[1];

function renamedListing(first:string,second:string):Observation {
  return {...listing,title:`${first} vs ${second}`,teams:[first,second]};
}

test('captured live Sportsurge Bethel Royals listing matches Minnesota and admits its detail target',()=>{
  const decision=createSourceEventMatcher([game])(listing,evidence,now);
  assert.deepEqual(decision,{kind:'matched',gameId:'ncaaf-401908801',match:{kind:'matched',gameId:'ncaaf-401908801'}});
  assert.deepEqual(detailCandidateGameIds(decision.match),['ncaaf-401908801']);
  assert.deepEqual(matchObservation({...listing,kickoff:Date.parse(date)},[game],now),
    {kind:'matched',gameId:'ncaaf-401908801'});
});

test('Bethel state qualifiers keep Minnesota and Tennessee distinct',()=>{
  const tennessee:Game={...game,id:'control-bethel-tn',name:'Bethel (TN) Wildcats at Macalester Scots',eventRef:undefined,
    away:{id:'espn:ncaaf:2064',name:'Bethel (TN) Wildcats',short:'Bethel (TN)',abbreviation:'BTTN',color:'000000',score:null}};
  const minnesotaListing=renamedListing('Macalester Scots','Bethel (MN) Royals');
  const tennesseeListing=renamedListing('Macalester Scots','Bethel (TN) Wildcats');
  for(const [scheduled,own,other] of [[game,minnesotaListing,tennesseeListing],[tennessee,tennesseeListing,minnesotaListing]] satisfies [Game,Observation,Observation][]){
    const matcher=createSourceEventMatcher([scheduled]);
    assert.deepEqual(matcher(own,evidence,now),{kind:'matched',gameId:scheduled.id,match:{kind:'matched',gameId:scheduled.id}});
    assert.deepEqual(matcher(other,evidence,now),{kind:'rejected',reason:'unknown-teams',match:{kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]}});
  }
  assert.deepEqual(createSourceEventMatcher([tennessee])(listing,evidence,now),
    {kind:'rejected',reason:'unknown-teams',match:{kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]}});
});

test('undated shared BET alias stays unresolved with its other catalog owner off the board',()=>{
  const ambiguous=renamedListing('Macalester Scots','BET');
  assert.deepEqual(createSourceEventMatcher([game])(ambiguous,evidence,now),{
    kind:'possible',gameIds:['ncaaf-401908801'],reason:'unverified-contextual-kickoff',
    match:{kind:'unmatched',reason:'unverified-contextual-kickoff',possibleGameIds:['ncaaf-401908801']},
  });
});

test('Bethel matching rejects a wrong opponent, conflicting date, and another sport',()=>{
  const matcher=createSourceEventMatcher([game]);
  assert.deepEqual(matcher(renamedListing('Bethany (WV) Bison','Bethel Royals'),evidence,now),
    {kind:'rejected',reason:'unknown-teams',match:{kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]}});
  const canonical=renamedListing('Macalester Scots','Bethel (MN) Royals');
  assert.deepEqual(matchObservation({...canonical,kickoff:Date.parse(date)+86400000},[game],now),
    {kind:'unmatched',reason:'conflicting-date',possibleGameIds:['ncaaf-401908801']});
  assert.deepEqual(matchObservation({...canonical,sport:'basketball'},[game],now),
    {kind:'unmatched',reason:'conflicting-scope',possibleGameIds:[]});
});

test('reviewed Bethel Royals input has exactly one owner across the full NCAA catalog and overrides',()=>{
  const overrides=z.array(z.object({espnId:z.string().regex(/^\d+$/),aliases:z.array(z.string().min(1)).nonempty(),
    sourceUrls:z.array(z.string().url().startsWith('https://')).nonempty()}).strict()).parse(
    JSON.parse(readFileSync(new URL('../scripts/college-team-alias-overrides.json',import.meta.url),'utf8')));
  const reviewed=overrides.filter(entry=>entry.espnId==='2802');
  assert.deepEqual(reviewed.map(entry=>entry.aliases),[['Bethel Royals']]);
  const key=normalizedName('Bethel Royals');
  const owners=new Set<string>();
  for(const entry of COLLEGE_TEAM_CATALOG)if(entry.aliases.some(alias=>normalizedName(alias)===key))owners.add(entry.id);
  for(const entry of overrides)if(entry.aliases.some(alias=>normalizedName(alias)===key))owners.add(`espn:ncaaf:${entry.espnId}`);
  assert.deepEqual([...owners],['espn:ncaaf:2802']);
});
