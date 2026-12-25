import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFootballCoordinator } from '../lib/football/runtime/composition.ts';
import { createProbeResources, probeObserverLease } from '../lib/playback/probe-capacity.ts';
import type { Game, Observation } from '../lib/football/shared.ts';

const at = Date.parse('2026-10-03T18:00:00Z');
const source = { id: 'fixture', url: 'https://fixture.example/list', family: 'fixture' };
const makeGame = (id: string, league: Game['league'], live: boolean): Game => ({
  id, league, name: `Away ${id} at Home ${id}`,
  date: new Date(at + (live ? 0 : 12 * 3600_000)).toISOString(),
  home: { name: `Home ${id}`, short: `Home ${id}`, abbreviation: 'HOM', color: '112233', score: '0' },
  away: { name: `Away ${id}`, short: `Away ${id}`, abbreviation: 'AWY', color: '332211', score: '0' },
  status: live ? 'in' : 'pre', lifecycle: live ? 'live' : 'scheduled',
  detail: live ? 'Q1' : 'Scheduled', redzone: false, partitions: [league === 'nfl' ? 'nfl' : 'fcs'],
});
const future = Array.from({ length: 4 }, (_, index) => makeGame(String(1000 + index), 'nfl', false));
const live = Array.from({ length: 11 }, (_, index) => makeGame(`ncaaf-${2000 + index}`, 'ncaaf', true));
const observation = (game: Game): Observation => ({
  id: `listing-${game.id}`, sourceId: source.id, url: `https://fixture.example/detail/${game.id}`,
  title: game.name, league: game.league, teams: [game.away.name, game.home.name],
  kickoff: Date.parse(game.date || ''), rawTime: '', observedAt: at, parserVersion: 2,
});
async function until(check: () => Promise<boolean> | boolean, message='coordinator did not reach the required state'): Promise<void> {
  for (let index = 0; index < 300; index++) {
    if (await check()) return;
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  assert.fail(message);
}

test('live first checks and reserved background work progress while selected viewers keep their routes', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'future-session-admission-'));
  let clock = at;
  let publishLive = false;
  let listLive = false;
  let hold = false;
  const admissions: Array<{ gameId: string; phase: 'seed' | 'hold' }> = [];
  const pending: Array<() => void> = [];
  const resources=createProbeResources({httpLimit:8,observerLimit:4,activeBudgetMs:65_000});
  const coordinator = createFootballCoordinator(join(directory, 'state.sqlite'), {
    now: () => clock,
    sources: [source],
    readSchedule: async partition => ({
      games: partition.id === 'nfl' ? future : partition.id === 'fcs' && publishLive ? live : [],
      league: partition.league, at: clock,
    }),
    readHtml: async () => '<main>fixture</main>',
    parseListings: () => ({ outcome: 'parsed', observations: [...future, ...(listLive ? live : [])].map(game=>({...observation(game),observedAt:clock})) }),
    enrichObservation: value => value,
    compatiblePlayers: (gameId, listing) => [
      ...(!gameId.startsWith('ncaaf') ? [{ id: `direct-${gameId}`, label: 'Direct', locator: { provider: 'gooz' as const, playerId: gameId } }] : []),
      ...Array.from({ length: !gameId.startsWith('ncaaf') ? 20 : 1 }, (_, index) => ({
        id: `browser-${gameId}-${index}`, label: 'Browser',
        locator: { provider: 'event-page' as const, gameId, eventUrl: listing.url,
          serverUrl: `https://fixture.example/server/${gameId}/${index}` },
      })),
    ],
    probeCandidate: async (locator, signal, onProgress) => {
      if (locator.provider === 'gooz') return { kind: 'playable' as const, proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} as const };
      assert.equal(locator.provider, 'event-page');
      if (!hold) {
        admissions.push({ gameId: locator.gameId, phase: 'seed' });
        return { kind: 'deferred' as const, retryAfterMs: 2000 };
      }
      return resources.run(signal,onProgress,async active=>{
        const release=await probeObserverLease(active);
        try{
          admissions.push({gameId:locator.gameId,phase:'hold'});
          await new Promise<void>(resolve=>{
            pending.push(resolve);
            active.addEventListener('abort',resolve,{once:true});
          });
          return locator.gameId.startsWith('ncaaf')
            ? {kind:'playable' as const,proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} as const}
            : {kind:'unavailable' as const,reason:'upstream' as const};
        }finally{release();}
      });
    },
  });
  try {
    await coordinator.refresh(true);
    await until(async () => {
      const reply = await coordinator.command({ kind: 'sources' });
      return reply.kind === 'sources' && future.every(game =>
        reply.snapshot.games.find(row => row.gameId === game.id)?.workingChoiceCount === 1);
    });
    const sessions: string[] = [];
    for (const game of future) {
      const reply = await coordinator.command({ kind: 'open', gameId: game.id, manual: false });
      assert.equal(reply.kind, 'playback');
      if (reply.kind === 'playback') sessions.push(reply.playback.session.id);
    }
    await until(() => admissions.filter(row => row.phase === 'seed').length >= 4);
    for (let minute = 1; minute <= 30; minute++) {
      clock = at + minute * 60_000;
      for (const sessionId of sessions) {
        const reply = await coordinator.command({ kind: 'session', sessionId, generation: 0, failure: false, retry: false });
        assert.equal(reply.kind, 'session');
      }
    }
    hold = true;
    listLive = true;
    clock += 1;
    await coordinator.refresh(true);
    await until(() => admissions.filter(row => row.phase === 'hold').length >= 2);
    assert.equal(admissions.filter(row=>row.phase==='hold').slice(0,2).every(row=>future.some(game=>game.id===row.gameId)),true);
    clock += 1;
    publishLive = true;
    await coordinator.refresh(true);
    await until(async () => {
      const reply = await coordinator.command({ kind: 'sources' });
      return reply.kind === 'sources' && live.every(game =>
        reply.snapshot.games.find(row => row.gameId === game.id)?.freeChoiceCount === 1);
    });
    for (let expected = 3; expected <= 13; expected++) {
      pending.shift()?.();
      await until(() => admissions.filter(row => row.phase === 'hold').length >= expected,
        `Expected held admission ${expected}, after ${admissions.filter(row=>row.phase==='hold').map(row=>row.gameId).join(', ')}`);
    }
    for(const release of pending.splice(0))release();
    for(let expected=14;expected<=36;expected++){
      if(expected>14)pending.shift()?.();
      await until(()=>admissions.filter(row=>row.phase==='hold').length>=expected);
    }
    const next = admissions.filter(row => row.phase === 'hold').slice(0, 36).map(row => row.gameId);
    const firstLivePositions = live.map(game => next.indexOf(game.id) + 1);
    assert.ok(firstLivePositions.every(position=>position>=3&&position<=24),
      `Every live game receives a first turn within 22 mixed admissions: ${firstLivePositions.join(', ')}`);
    const lastLive=Math.max(...firstLivePositions);
    assert.ok(next.slice(2,lastLive-1).some(id=>future.some(game=>game.id===id)),
      'The reserved background attempt continues while live checks receive their turns');
    assert.ok(next.slice(lastLive).every(id=>future.some(game=>game.id===id)),
      'Background alternatives continue after every live attempt finishes');
    const snapshot=await coordinator.command({kind:'sources'});assert.equal(snapshot.kind,'sources');
    if(snapshot.kind==='sources')assert.deepEqual(live.map(game=>snapshot.snapshot.games.find(row=>row.gameId===game.id)?.workingChoiceCount),Array(11).fill(1));
    for(const [index,sessionId] of sessions.entries()){
      const reply=await coordinator.command({kind:'session',sessionId,generation:0,failure:false,retry:false});
      assert.equal(reply.kind,'session');
      if(reply.kind==='session'){
        assert.equal(reply.session.candidateId,`direct-${future[index].id}`);
        assert.equal(reply.session.generation,0);
      }
    }
  } finally {
    for (const release of pending) release();
    await coordinator.stop();
    rmSync(directory, { recursive: true, force: true });
  }
});
