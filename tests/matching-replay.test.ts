import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {z} from 'zod';
import {createSourceEventMatcher} from '../lib/football/domain/matching.ts';
import {GameSchema,ObservationSchema} from '../lib/football/shared.ts';
import {captureReplaySnapshot,evaluateReplaySnapshot} from '../scripts/replay-college-team-catalog.mjs';

type ReplaySnapshot=Parameters<typeof evaluateReplaySnapshot>[0];

const fixture=z.object({now:z.number(),games:z.array(GameSchema),observations:z.array(ObservationSchema)}).parse(
  JSON.parse(readFileSync(new URL('./fixtures/sportsurge-matching-variants.json',import.meta.url),'utf8')));

test('the six captured games and every observation round-trip through their schemas',()=>{
  const captured=JSON.parse(JSON.stringify(captureReplaySnapshot(fixture)));
  assert.equal(captured.games.length,6);
  assert.equal(captured.observations.length,9);
  assert.deepEqual(z.array(GameSchema).parse(captured.games),fixture.games);
  assert.deepEqual(z.array(ObservationSchema).parse(captured.observations),fixture.observations.map(observation=>
    ({...observation,url:'https://example.invalid/event'})));
});

test('all six combat title decisions survive capture and retain the ordinary matcher baseline format',()=>{
  const observations=fixture.observations.filter(observation=>observation.teams===null);
  const snapshot={...fixture,observations};
  const expected=[
    {id:observations[0].id,kind:'matched',gameId:'boxing-26306077464387'},
    {id:observations[1].id,kind:'matched',gameId:'ufc-600060773'},
    {id:observations[2].id,kind:'matched',gameId:'boxing-26306077464387'},
    {id:observations[3].id,kind:'matched',gameId:'ufc-600060773'},
    {id:observations[4].id,kind:'matched',gameId:'boxing-218065792495125'},
    {id:observations[5].id,kind:'matched',gameId:'boxing-218065792495125'},
  ];
  const result=(input:ReplaySnapshot)=>evaluateReplaySnapshot(input).map(({id,match})=>({id,...match}));
  assert.deepEqual(result(snapshot),expected);
  const captured=captureReplaySnapshot(snapshot);
  assert.deepEqual(captured.baseline.result,expected);
  assert.deepEqual(captured.observations.map(observation=>observation.title),observations.map(observation=>observation.title));
  assert.deepEqual(result(captured),expected);
});

test('capture removes URL and logo assets without inventing participants or dropping typed observation evidence',()=>{
  const first=fixture.observations[0];
  const games=[...fixture.games,
    GameSchema.parse({id:'f1-1',league:'f1',name:'United States Grand Prix',date:'2026-10-18T19:00:00Z',
      race:{eventId:'1',sessionId:'2',session:'race',round:'United States Grand Prix'},status:'pre',lifecycle:'scheduled',detail:'Scheduled'}),
    GameSchema.parse({id:'wwe-1',league:'wwe',name:'WWE Raw',date:'2026-10-19T23:00:00Z',
      wrestling:{eventId:'1',endsAt:fixture.now+60_000},status:'pre',lifecycle:'scheduled',detail:'Scheduled'}),
  ].map(game=>GameSchema.parse({...game,sourceUrl:'https://example.com/event',sourceUrls:['https://example.com/feed'],
    ...('home' in game?{home:{...game.home,logo:'https://example.com/home.png'},away:{...game.away,logo:'https://example.com/away.png'}}:{})}));
  const observation=ObservationSchema.parse({...first,legacyId:'retained-event',endsAt:fixture.now+60_000,
    kickoffLineage:{observedAt:fixture.now-1000,rawTime:'published kickoff'}});
  const captured=JSON.parse(JSON.stringify(captureReplaySnapshot({...fixture,games,observations:[observation]})));
  assert.deepEqual(ObservationSchema.parse(captured.observations[0]),{...observation,url:'https://example.invalid/event'});
  const restored=z.array(GameSchema).parse(captured.games);
  assert.equal(restored.length,8);
  assert.deepEqual(restored,structuredClone(games).map(game=>{
    delete game.sourceUrl;
    delete game.sourceUrls;
    if('home' in game){
      delete game.home.logo;
      delete game.away.logo;
    }
    return game;
  }));
  assert.deepEqual(games[0].sourceUrls,['https://example.com/feed']);
  assert.equal(observation.url,first.url);
});

test('explicit source evidence preserves undated decisions and exact freshness boundaries through capture',()=>{
  const game=fixture.games[0];
  assert.ok(game.date);
  const now=Date.parse(game.date)-10_000;
  const original=fixture.observations.find(observation=>observation.league==='ncaaf');
  assert.ok(original);
  const observation=ObservationSchema.parse({...original,observedAt:now-31*60_000,kickoff:null});
  const evidence={undated:'published-listing',externalGameId:null} as const;
  const snapshot:ReplaySnapshot={now,games:[game],observations:[observation],sourceEvents:{
    [observation.id]:{evidence,freshUntil:now},
  }};
  const captured=JSON.parse(JSON.stringify(captureReplaySnapshot(snapshot)));
  assert.deepEqual(captured.sourceEvents,snapshot.sourceEvents);
  const matched={kind:'matched',gameId:'ncaaf-401856809',match:{kind:'matched',gameId:'ncaaf-401856809'}};
  const stale={kind:'rejected',reason:'stale-observation',match:{kind:'unmatched',reason:'stale-observation',possibleGameIds:[]}};
  for(const [clock,expected] of [[now,matched],[now+1,stale]] as const){
    const direct=createSourceEventMatcher([game],'current',()=>now)(observation,evidence,clock);
    assert.deepEqual(direct,expected);
    assert.deepEqual(evaluateReplaySnapshot({...captured,now:clock}),[
      {id:observation.id,match:expected.match,sourceDecision:direct},
    ]);
  }
  assert.deepEqual(captured.baseline.result,[{id:observation.id,kind:'matched',gameId:'ncaaf-401856809'}]);
});

test('source evidence is explicit and plain matcher results do not claim source decisions',()=>{
  const game=fixture.games[0];
  assert.ok(game.date);
  const now=Date.parse(game.date)-10_000;
  const original=fixture.observations.find(observation=>observation.league==='ncaaf');
  assert.ok(original);
  const observation={...original,observedAt:now};
  const snapshot={now,games:[game],observations:[observation]};
  const possible={kind:'unmatched',reason:'unverified-kickoff',possibleGameIds:['ncaaf-401856809']};
  assert.deepEqual(evaluateReplaySnapshot(captureReplaySnapshot(snapshot)),[{id:observation.id,match:possible}]);
  for(const evidence of [
    {undated:'none',externalGameId:null},
    {undated:'live-claim',externalGameId:null},
    {undated:'retained-live-detail',externalGameId:null},
    {undated:'published-listing',externalGameId:'ncaaf-other'},
  ] as const){
    const captured=captureReplaySnapshot({...snapshot,sourceEvents:{[observation.id]:{evidence}}});
    const direct=createSourceEventMatcher([game])(observation,evidence,now);
    assert.deepEqual(evaluateReplaySnapshot(captured),[{id:observation.id,match:direct.match,sourceDecision:direct}]);
  }
});
