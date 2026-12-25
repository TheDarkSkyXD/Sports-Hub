import assert from 'node:assert/strict';
import test from 'node:test';
import { SCHEDULES, createFixtureSchedule } from '../lib/football/adapters/schedule.ts';
import {enqueueSchedule} from './schedule-fixture.ts';
import { SOURCES, allowedDiscoveryUrl, compatiblePlayers, parseListings } from '../lib/football/adapters/sources.ts';
import { createSourceEventMatcher, matchObservation } from '../lib/football/domain/matching.ts';
import { isBasketballLeague, validGameId } from '../lib/sunday.ts';
import { parseScoreboard } from '../lib/football/adapters/schedule.ts';
import { validEventPagePair } from '../lib/playback/providers/event-page-policy.ts';
import type { Game, Observation } from '../lib/football/shared.ts';

const tipoff = Date.parse('2026-10-08T01:30:00Z');
const scoreboard = (id: string, away: string, home: string, at = tipoff, awayId?: string, homeId?: string) => ({events:[{
  id,date:new Date(at).toISOString(),name:`${away} at ${home}`,
  status:{type:{name:'STATUS_SCHEDULED',state:'pre',shortDetail:'9:30 PM ET'}},
  competitions:[{competitors:[
    {homeAway:'away',team:{id:awayId,displayName:away,shortDisplayName:away,abbreviation:'AWY'}},
    {homeAway:'home',team:{id:homeId,displayName:home,shortDisplayName:home,abbreviation:'HME'}},
  ]}],
}]});
const wnba: Game = {...parseScoreboard(scoreboard('401918298','Las Vegas Aces','Golden State Valkyries',tipoff,'17','129689'),'wnba')[0],
  eventRef:{provider:'espn',league:'wnba',id:'401918298'}};

test('a full Los Angeles team name matches the right NBA franchise in either order',()=>{
  const at=Date.parse('2026-12-19T01:00Z');
  const [clippers]=parseScoreboard(scoreboard('401910134','LA Clippers','Miami Heat',at,'12','14'),'nba');
  const [lakers]=parseScoreboard(scoreboard('401910135','Los Angeles Lakers','Miami Heat',at,'13','14'),'nba');
  const now=at-3600000;
  const observation:Observation={
    id:'strikeout-nba:2805728325',sourceId:'strikeout-nba',
    url:'https://strikeout.im/nba/stream-miami-heat-vs-los-angeles-clippers-live',
    title:'Miami Heat vs. Los Angeles Clippers',league:'nba',teams:['Miami Heat','Los Angeles Clippers'],
    kickoff:at,rawTime:'2026-12-19T01:00+00:00',observedAt:now,parserVersion:3,
  };
  const match=(teams:[string,string])=>matchObservation({...observation,teams,title:teams.join(' vs ')},[clippers,lakers],now);
  assert.deepEqual(match(['Miami Heat','Los Angeles Clippers']),{kind:'matched',gameId:clippers.id});
  assert.deepEqual(match(['Los Angeles Clippers','Miami Heat']),{kind:'matched',gameId:clippers.id});
  assert.deepEqual(match(['LA Lakers','Miami Heat']),{kind:'matched',gameId:lakers.id});
  assert.equal(match(['Los Angeles','Miami Heat']).kind,'unmatched');
  assert.equal(match(['LA','Miami Heat']).kind,'unmatched');
  assert.equal(matchObservation(observation,[lakers],now).kind,'unmatched');
  assert.equal(matchObservation({...observation,kickoff:at+86400000},[clippers],now).kind,'unmatched');
});

test('WNBA uses its ESPN partition, ID, and team identities',async()=>{
  assert.equal(wnba.league,'wnba');
  assert.equal(wnba.id,'wnba-401918298');
  assert.equal(wnba.away.id,'espn:wnba:17');
  assert.equal(wnba.redzone,false);
  assert.equal(wnba.down,undefined);
  assert.equal(validGameId(wnba.id),true);
  assert.equal(isBasketballLeague('wnba'),true);
  assert.equal(isBasketballLeague('ncaaf'),false);
  const partition=SCHEDULES.find(item=>item.id==='wnba');
  assert.ok(partition);
  assert.equal(partition.sport,'basketball');
  assert.equal(partition.path,'wnba');
  const fixture=createFixtureSchedule();
  enqueueSchedule(fixture,partition,tipoff+60_000,url=>new URL(url).searchParams.get('dates')==='20261008'?
      scoreboard('401918298','Las Vegas Aces','Golden State Valkyries',tipoff,'17','129689'):{events:[]});  try {
    const result=await fixture.readSchedule(partition,tipoff+60_000,new AbortController().signal);
    const requested=fixture.fixtureRequests().map(request=>request.url);
    assert.deepEqual(result.games.map(game=>game.id),['wnba-401918298']);
    assert.ok(requested.every(url=>new URL(url).pathname==='/apis/site/v2/sports/basketball/wnba/scoreboard'));
  } finally {fixture.close();}
});

test('WNBA PPV and StreamCenter API listings bind only to the WNBA schedule game',()=>{
  const ppv=SOURCES.find(item=>item.id==='ppv');
  const streamcenter=SOURCES.find(item=>item.id==='streamcenter-nba');
  assert.ok(ppv&&streamcenter);
  const event='wnba/2026-10-07/lv-gs';
  const url=`https://ppv.st/live/${event}`;
  assert.equal(allowedDiscoveryUrl(url),true);
  const ppvResult=parseListings(ppv,JSON.stringify({success:true,streams:[
    {category:'Basketball',streams:[{id:30097,name:'Las Vegas Aces vs. Golden State Valkyries',tag:'WNBA',uri_name:event,starts_at:tipoff/1000}]},
  ]}),tipoff);
  assert.equal(ppvResult.outcome,'parsed');
  assert.equal(ppvResult.observations.length,1);
  assert.equal(ppvResult.observations[0].league,'wnba');
  assert.deepEqual(matchObservation(ppvResult.observations[0],[wnba],tipoff),{kind:'matched',gameId:wnba.id});
  const player='https://embedindia.st/embed/wnba/2026-10-07/lv-gs';
  assert.equal(validEventPagePair(url,player),true);
  assert.equal(validEventPagePair(url,player.replace('/wnba/','/nba/')),false);
  const detail=JSON.stringify({id:30097,name:'Las Vegas Aces vs. Golden State Valkyries',tag:'WNBA',
    uri_name:event,starts_at:tipoff/1000,iframe:player,substreams:[]});
  const players=compatiblePlayers(wnba.id,ppvResult.observations[0],detail);
  assert.equal(players.length,1);
  assert.equal(players[0].locator.provider,'event-page');
  const id='event-espn-league-basketball-wnba-401918298';
  const listing=JSON.stringify([{id,title:'Las Vegas Aces vs Golden State Valkyries',category:'basketball',date:tipoff,
    teams:{home:{name:'Las Vegas Aces'},away:{name:'Golden State Valkyries'}},sources:[{source:'iframe',id}]}]);
  const streamResult=parseListings(streamcenter,listing,tipoff);
  assert.equal(streamResult.outcome,'parsed');
  assert.equal(streamResult.observations.length,1);
  assert.equal(streamResult.observations[0].league,'wnba');
  assert.deepEqual(matchObservation(streamResult.observations[0],[wnba],tipoff),{kind:'matched',gameId:wnba.id});
  assert.equal(compatiblePlayers(wnba.id,streamResult.observations[0],'<html></html>').length,0);
});

test('TVApp football scope rejects basketball while an unknown source keeps both sports ambiguous',()=>{
  const source=SOURCES.find(item=>item.id==='tvapp');
  assert.ok(source);
  const basketball=parseScoreboard(scoreboard('401999900','Duke Blue Devils','North Carolina Tar Heels'),'nba')[0];
  const football=parseScoreboard(scoreboard('401999901','Duke Blue Devils','North Carolina Tar Heels',tipoff,'150','153'),'ncaaf')[0];
  const result=parseListings(source,JSON.stringify([{
    id:'duke-vs-north-carolina-12345',title:'Duke Blue Devils vs North Carolina Tar Heels',
    category:'american-football',date:tipoff,
    teams:{away:{name:'Duke Blue Devils'},home:{name:'North Carolina Tar Heels'}},
  }]),tipoff);
  assert.equal(result.outcome,'parsed');
  assert.equal(result.observations.length,1);
  const observation=result.observations[0];
  assert.equal(observation.league,null);
  const evidence={undated:'none' as const,externalGameId:null};
  assert.deepEqual(createSourceEventMatcher([basketball])(observation,evidence,tipoff).match,
    {kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]});
  assert.deepEqual(createSourceEventMatcher([basketball,football])(observation,evidence,tipoff).match,
    {kind:'matched',gameId:football.id});
  assert.deepEqual(createSourceEventMatcher([basketball,football])({...observation,sourceId:'fixture',sport:undefined},evidence,tipoff).match,
    {kind:'unmatched',reason:'ambiguous-matchup',possibleGameIds:[basketball.id,football.id]});
});

test('TVApp basketball rows cannot attach to college football games with the same team names',()=>{
  const source=SOURCES.find(item=>item.id==='tvapp-nba');
  assert.ok(source);
  const basketball=parseScoreboard(scoreboard('401920982','Notre Dame Fighting Irish','Villanova Wildcats',Date.parse('2026-11-01T14:30:00Z')),'nba')[0];
  const collegeFootball=parseScoreboard(scoreboard('401920982','Notre Dame Fighting Irish','Villanova Wildcats',Date.parse('2026-11-01T14:30:00Z')),'ncaaf')[0];
  const result=parseListings(source,JSON.stringify([{
    id:'notre-dame-vs-villanova-2612957',title:'Notre Dame Fighting Irish vs Villanova Wildcats',category:'basketball',
    date:Date.parse('2026-11-01T14:30:00Z'),teams:{away:{name:'Notre Dame Fighting Irish'},home:{name:'Villanova Wildcats'}},
  }]),Date.parse('2026-11-01T14:30:00Z'));
  assert.equal(result.outcome,'parsed');
  assert.equal(result.observations[0].league,null);
  assert.deepEqual(createSourceEventMatcher([collegeFootball,basketball])(result.observations[0],
    {undated:'none',externalGameId:null},Date.parse('2026-11-01T14:30:00Z')).match,{kind:'matched',gameId:basketball.id});
});
