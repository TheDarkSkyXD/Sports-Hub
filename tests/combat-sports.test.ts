import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compatiblePlayers,parseListings,SOURCES} from '../lib/football/adapters/sources.ts';
import {createFixtureSchedule,SCHEDULES} from '../lib/football/adapters/schedule.ts';
import {enqueueListings} from './schedule-fixture.ts';
import {createSourceEventMatcher,matchObservation} from '../lib/football/domain/matching.ts';
import {combatListingFeedEligible} from '../lib/football/domain/feed-eligibility.ts';
import {workingFeedMatches,workingFeedOwner} from '../lib/football/domain/working-feed.ts';
import {CatalogStreamLocatorSchema,GameSchema,MatchupGameSchema,isCombatGame} from '../lib/football/shared.ts';
import { parseScoreboard } from '../lib/football/adapters/schedule.ts';
import {gameTiming} from '../lib/game-timing.ts';

const at=Date.parse('2026-10-09T18:00:00Z');
const cardDate='2026-10-10T21:00:00Z';
const card=(name:string,id='600061541',date=cardDate)=>({id,name,date,
  status:{type:{name:'STATUS_SCHEDULED',state:'pre',completed:false,shortDetail:'Sat, Oct 10'}},
  competitions:[{id:'contest-1',date,competitors:[{id:'athlete-1'},{id:'athlete-2'}]}]});
const ufc=()=>GameSchema.parse({id:'ufc-600061541',league:'ufc',name:'UFC Fight Night: Allen vs. Duncan',
  date:cardDate,combat:{eventId:'600061541'},status:'pre',lifecycle:'scheduled',detail:'Scheduled'});
const boxing=()=>GameSchema.parse({id:'boxing-234',league:'boxing',name:'Castillo vs Zarate',
  date:'2026-10-10T01:00:00Z',combat:{eventId:'234'},status:'pre',lifecycle:'scheduled',detail:'Scheduled'});
const listing=(category:string,title:string,date:number,id:string,teams:unknown=null)=>JSON.stringify([{id,title,category,date,teams,sources:[]}]);
const source=(id:string)=>{
  const row=SOURCES.find(candidate=>candidate.id===id);
  assert.ok(row);
  return row;
};

test('UFC scoreboard emits one card without invented teams and excludes non-UFC promotions',()=>{
  const games=parseScoreboard({events:[card('UFC Fight Night: Allen vs. Duncan'),
    card("Dana White's Contender Series: Season 10, Week 10",'600060741'),
    card('BKFC Fight Night Bethlehem', '12345')]},'ufc');
  assert.equal(games.length,2);
  assert.equal(games[0].id,'ufc-600061541');
  assert.equal('home' in games[0],false);
  assert.equal('away' in games[0],false);
  assert.equal(MatchupGameSchema.safeParse(games[0]).success,false);
  const undercardEnded=card('UFC Fight Night: Allen vs. Duncan');
  const withoutCardStatus=parseScoreboard({events:[{...undercardEnded,status:undefined,competitions:[{
    ...undercardEnded.competitions[0],status:{type:{name:'STATUS_FINAL',state:'post',completed:true}}
  }]}]},'ufc');
  assert.equal(withoutCardStatus[0].lifecycle,'unknown');
});

test('combat matching requires exact card identity and bounded start time',()=>{
  const game=ufc();
  const observation={id:'livesportpro:1',sourceId:'livesportpro',url:'https://api.kultsport.com/api/matches/all#ufc-320',
    title:game.name,league:'ufc' as const,teams:null,kickoff:Date.parse(cardDate)+3*60*60_000,
    rawTime:cardDate,observedAt:at,parserVersion:1 as const};
  assert.deepEqual(matchObservation(observation,[game],at),{kind:'matched',gameId:game.id});
  assert.equal(matchObservation({...observation,title:'UFC Fight Night: Other vs. Duncan'},[game],at).kind,'unmatched');
  assert.equal(matchObservation({...observation,kickoff:observation.kickoff+24*60*60_000},[game],at).kind,'unmatched');
  const numbered=GameSchema.parse({...game,id:'ufc-320',name:'UFC 320: Allen vs. Duncan',combat:{eventId:'320'}});
  assert.deepEqual(matchObservation({...observation,title:'UFC 320'},[numbered],at),{kind:'matched',gameId:'ufc-320'});
  assert.equal(matchObservation({...observation,title:'UFC 32: Allen vs. Duncan'},[numbered],at).kind,'unmatched');
  assert.equal(matchObservation({...observation,title:'UFC 3200: Allen vs. Duncan'},[numbered],at).kind,'unmatched');
  assert.equal(matchObservation({...observation,title:'UFC 32'},[numbered],at).kind,'unmatched');
  assert.equal(matchObservation({...observation,title:'UFC 3200'},[numbered],at).kind,'unmatched');
  assert.equal(matchObservation({...observation,title:'UFC 320',kickoff:observation.kickoff+24*60*60_000},[numbered],at).kind,'unmatched');
  const nextWeek=GameSchema.parse({...numbered,id:'ufc-321',name:'UFC 321: Allen vs. Duncan',date:'2026-10-17T21:00:00Z',combat:{eventId:'321'}});
  assert.equal(matchObservation({...observation,title:'UFC 320',kickoff:Date.parse(nextWeek.date)},[numbered,nextWeek],at).kind,'unmatched');
});

const boxingPrelim = {
  id:'markkystreams-boxing:bc07356fd11ba8458578971a',sourceId:'markkystreams-boxing',
  url:'https://ms.buffstream.io/boxing-streams/chase-demoor-live-stream',
  title:'Chase DeMoor vs Andre Arlovksi Prelims',league:'boxing' as const,teams:null,
  kickoff:1797631200000,rawTime:'1797631200000',observedAt:1797627733450,parserVersion:3 as const,
};

test('a dated boxing prelim identifies both fighters even when the schedule uses surnames',()=>{
  const row=boxingPrelim;
  const {kickoff}=row;
  const game=GameSchema.parse({...boxing(),name:'Demoor - Arlovski',date:new Date(kickoff).toISOString()});
  const match=(title:string,time:number|null=kickoff)=>matchObservation({...row,title,kickoff:time},[game],row.observedAt);
  for(const title of [row.title,'Andrei Arlovski vs Chase DeMoor (Main Card)','Chase DeMoor v. Andrei Arlovski']) {
    assert.deepEqual(match(title),{kind:'matched',gameId:game.id});
  }
  for(const title of ['Chase DeMoor vs Nick Ball Prelims','Other vs Andre Arlovksi Prelims','DeMoor vs Arlovski 2',
    'Pre-fight Weigh In Chase DeMoor vs Andrei Arlovski','Chase DeMoor vs Andrei Arlovski Highlights',
    'Chase DeMoor vs Andre Arlovskii Prelims']) assert.equal(match(title).kind,'unmatched',title);
  assert.equal(match(row.title,null).kind,'unmatched');
  assert.equal(match(row.title,kickoff+91*60_000).kind,'unmatched');
  const replay={...game,id:'boxing-345',combat:{eventId:'345'}};
  assert.equal(matchObservation(row,[game,replay],row.observedAt).kind,'unmatched');
});

test('the boxing player retains the segment and must match the published fighter slug',()=>{
  const row=boxingPrelim;
  const html=`<link rel="canonical" href="${row.url}"><iframe src="https://sportsframe.me/boxing/chase-demoor-vs-andre-arlovksi-prelims-stream-1"></iframe>`;
  const players=compatiblePlayers('boxing-234',row,html);
  assert.equal(players.length,1);
  assert.match(players[0].label,/ · Prelims$/);
  assert.deepEqual(compatiblePlayers('boxing-234',row,html.replace('andre-arlovksi','nick-ball')),[]);
});

test('native catalogs classify combat while keeping published fighter metadata',()=>{
  const fight={home:{name:'Castillo'},away:{name:'Zarate'}};
  const unspecified=parseListings(source('livesportpro'),listing('fight','Castillo vs Zarate',Date.parse('2026-10-10T01:00:00Z'),'live-event_castillo-vs-zarate',fight),at);
  const mirror=parseListings(source('livesportpro'),listing('boxing','Castillo vs Zarate',Date.parse('2026-10-10T01:00:00Z'),'live-event_castillo-vs-zarate',fight),at);
  assert.equal(unspecified.observations.length,0);
  assert.equal(mirror.observations[0].league,'boxing');
  assert.deepEqual(mirror.observations[0].teams,['Castillo','Zarate']);
  assert.equal(createSourceEventMatcher([boxing()])(mirror.observations[0],{undated:'none',externalGameId:null},at).kind,'matched');
  const bkfc=parseListings(source('livesportpro'),listing('ufc','BKFC Fight Night Bethlehem',at+60_000,'bkfc-fight-night'),at);
  assert.equal(bkfc.observations[0].league,'boxing');
  const ufcListing=parseListings(source('livesportpro'),listing('ufc','UFC 320: Allen vs. Duncan',at+60_000,'ufc-320'),at);
  assert.equal(ufcListing.observations[0].league,'ufc');
});

test('boxing schedule deduplicates mirrors by card and day',async()=>{
  const start=Date.parse('2026-10-10T01:00:00Z');
  const event=listing('boxing','Castillo vs Zarate',start,'event-1',{home:{name:'Castillo'},away:{name:'Zarate'}});
  const rocky=source('rockyvideo').url;
  const mirror=JSON.stringify({success:true,events:[{id:234,title:'Castillo vs Zarate',league:'BOXING',
    start_timestamp:start/1000,sources:[]}]});
  const first=createFixtureSchedule();
  first.enqueueFixture({url:rocky,body:mirror});
  await enqueueListings(first,async()=>event,false);
  const result=await first.readSchedule(SCHEDULES.find(row=>row.id==='boxing')!,at,new AbortController().signal);
  assert.equal(result.games.length,1);
  assert.equal(result.games[0].name,'Castillo vs Zarate');
  assert.equal(result.games[0].league,'boxing');
  const second=createFixtureSchedule();
  second.enqueueFixture({url:rocky,status:503});
  await enqueueListings(second,async()=>event,false);
  const oneMirror=await second.readSchedule(SCHEDULES.find(row=>row.id==='boxing')!,at,new AbortController().signal);
  assert.equal(oneMirror.games.length,1);
  const shifted=listing('boxing','Castillo vs Zarate',start+4*3600000,'event-2',{home:{name:'Castillo'},away:{name:'Zarate'}});
  const conflicting=createFixtureSchedule();
  conflicting.enqueueFixture({url:rocky,body:mirror});
  await enqueueListings(conflicting,async()=>shifted,false);
  await assert.rejects(conflicting.readSchedule(SCHEDULES.find(row=>row.id==='boxing')!,at,new AbortController().signal),
  /source-schedule-conflicting-event/);
});

test('dated boxing cards count down before their start and show in progress from their start',async()=>{
  const start=Date.parse('2026-10-17T16:00:00Z');
  const partition=SCHEDULES.find(row=>row.id==='boxing');assert.ok(partition);
  const body=listing('boxing','Volkovs vs McIntyre',start,'volkovs-vs-mcintyre');
  const observations=parseListings(source('livesportpro'),body,start-1000).observations;
  assert.equal(observations.length,1);
  for(const [now,status,lifecycle,detail] of [
    [start-1000,'pre','scheduled','Scheduled'],[start,'in','live','In progress'],
    [start+60*60_000,'in','live','In progress'],
  ] as const){
    const fixture=createFixtureSchedule();
    await enqueueListings(fixture,async()=>body,false);
    const result=await fixture.readSchedule(partition,now,new AbortController().signal);
    assert.equal(result.games.length,1);
    const game=result.games[0];
    assert.deepEqual([game.status,game.lifecycle,game.detail],[status,lifecycle,detail],new Date(now).toISOString());
    if(now<start)assert.deepEqual(gameTiming(game,now),{kind:'counting',start,remainingSeconds:1});
  }
});

test('combat owner rejects a reused game ID with a different card identity',()=>{
  const game=boxing();
  assert.ok(isCombatGame(game));
  const owner=workingFeedOwner(game,['boxing']);
  const feed={owner,candidate:{gameId:game.id}};
  assert.equal(workingFeedMatches(feed,game),true);
  assert.equal(workingFeedMatches(feed,{...game,combat:{eventId:'other'}}),false);
  assert.equal(workingFeedMatches(feed,{...game,date:'2026-10-17T01:00:00Z'}),false);
  assert.equal(combatListingFeedEligible({...game,lifecycle:'unknown',status:'unknown'},Date.parse(game.date)+60_000),true);
  assert.equal(CatalogStreamLocatorSchema.safeParse({provider:'catalog-stream',gameId:game.id,
    source:'livesportpro',eventUrl:'https://api.kultsport.com/api/matches/all#event-1',eventId:'event-1',sourceName:'alpha',sourceId:'id-1',
    streamNo:1,kickoff:Date.parse(game.date),title:game.name,teams:['Castillo','Zarate']}).success,true);
});
