import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createFootballCoordinator } from '../lib/football/runtime/composition.ts';
import { createProbeResources, probeObserverLease } from '../lib/playback/probe-capacity.ts';
import type { CandidateProbeResult } from '../lib/football/domain/ports.ts';
import type { Game } from '../lib/football/shared.ts';

const at = Date.parse('2026-10-04T17:00:00Z');
const live: Game = {
  id: '10001', league: 'nfl', name: 'Denver Broncos at San Francisco 49ers',
  date: new Date(at).toISOString(), lifecycle: 'live', status: 'in', detail: 'Q1',
  redzone: false, partitions: ['nfl'],
  home: { name: 'San Francisco 49ers', short: '49ers', abbreviation: 'SF', color: '112233', score: '0' },
  away: { name: 'Denver Broncos', short: 'Broncos', abbreviation: 'DEN', color: '332211', score: '0' },
};

async function drain() {
  for (let index = 0; index < 40; index++) await new Promise<void>(resolve => setImmediate(resolve));
}

function fixture(options: { game?: Game; count?: number; persistable?: boolean; initialFailuresFrom?: number } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'working-feed-rechecks-'));
  const path = join(directory, 'state.sqlite');
  let clock = at;
  let game = options.game ?? live;
  let listed = true;
  let holdRechecks = false;
  let queueRechecks = false;
  let releaseObserver = () => {};
  const resources = createProbeResources({ httpLimit: 8, observerLimit: 1, activeBudgetMs: 65_000 });
  const nextResult: CandidateProbeResult = { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} };
  const calls: string[] = [];
  const pending = new Map<string, (result: CandidateProbeResult) => void>();
  const start = () => createFootballCoordinator(path, {
    now: () => clock,
    schedules: [{ id: 'nfl', league: 'nfl', path: '/fixture', group: null }],
    sources: [{ id: 'fixture', url: 'https://fixture.example/list', family: 'fixture' }],
    readSchedule: async () => ({ games: [game], league: 'nfl', at: clock }),
    readHtml: async () => '<main>fixture</main>',
    parseListings: () => ({ outcome: listed ? 'parsed' : 'empty', observations: listed ? [{
      id: 'event-10001', sourceId: 'fixture', url: 'https://fixture.example/event/10001',
      title: game.name, league: 'nfl', teams: [game.away.name, game.home.name],
      kickoff: Date.parse(game.date!), rawTime: '', observedAt: clock, parserVersion: 2,
    }] : [] }),
    enrichObservation: value => value,
    persistableLocator: () => options.persistable ?? true,
    compatiblePlayers: () => listed ? Array.from({ length: options.count ?? 1 }, (_, index) => ({
      id: `route-${index}`, label: `Route ${index}`, locator: { provider: 'gooz' as const, playerId: String(index + 100) },
    })) : [],
    probeCandidate: (locator, signal, onProgress) => {
      assert.ok(locator.provider === 'gooz', 'Expected gooz locator');
      calls.push(locator.playerId);
      const attempts = calls.filter(id => id === locator.playerId).length;
      if (options.initialFailuresFrom !== undefined && Number(locator.playerId) >= 100 + options.initialFailuresFrom &&
        attempts === 1) return Promise.resolve({ kind: 'unavailable', reason: 'upstream' });
      if (attempts === 1) return Promise.resolve(nextResult);
      if (!holdRechecks) return Promise.resolve(nextResult);
      if (queueRechecks) return resources.run(signal, onProgress, async active => {
        const release = await probeObserverLease(active);
        try { return await new Promise<CandidateProbeResult>(resolve => { pending.set(locator.playerId, resolve); }); }
        finally { release(); }
      });
      return new Promise<CandidateProbeResult>(resolve => { pending.set(locator.playerId, resolve); });
    },
  });
  const snapshot = async (coordinator: ReturnType<typeof start>) => {
    const reply = await coordinator.command({ kind: 'sources' });
    assert.ok(reply.kind === 'sources', 'Expected sources');
    return reply.snapshot;
  };
  const rows = () => {
    const db = new DatabaseSync(path);
    try { return db.prepare('SELECT payload FROM working_feeds').all(); }
    finally { db.close(); }
  };
  return {
    calls, pending, rows, snapshot, start,
    hold: () => { holdRechecks = true; },
    releaseQueued: () => releaseObserver(),
    async holdQueued() {
      holdRechecks = true;
      queueRechecks = true;
      const acquired = Promise.withResolvers<void>();
      const held = Promise.withResolvers<void>();
      void resources.run(new AbortController().signal, () => {}, async active => {
        const release = await probeObserverLease(active);
        releaseObserver = () => held.resolve();
        acquired.resolve();
        try { await held.promise; }
        finally { release(); }
      });
      await acquired.promise;
    },
    hidePublication: () => { listed = false; },
    failCacheWrites: () => {
      const db = new DatabaseSync(path);
      try { db.exec("CREATE TRIGGER fail_working_feed_insert BEFORE INSERT ON working_feeds BEGIN SELECT RAISE(ABORT, 'cache-write-failed'); END"); }
      finally { db.close(); }
    },
    setGame: (value: Game) => { game = value; },
    setClock: (elapsed: number) => { clock = at + elapsed; },
    async refresh(coordinator: ReturnType<typeof start>, elapsed: number) {
      clock = at + elapsed;
      await coordinator.refresh(true);
      await drain();
    },
    release(id: string, result: CandidateProbeResult) {
      const resolve = pending.get(id);
      assert.ok(resolve, `Expected pending probe ${id}`);
      pending.delete(id);
      resolve(result);
    },
    async stop(coordinator: ReturnType<typeof start>) {
      releaseObserver();
      for (const resolve of pending.values()) resolve({ kind: 'deferred', retryAfterMs: 1000 });
      pending.clear();
      await coordinator.stop();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('a fresh confirmation ranks by provider and playback time without switching an open player', async () => {
  const run = fixture({ count: 2 });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    run.hold();
    await run.refresh(coordinator, 30 * 60_000);
    const open = (initialCandidateId?: string) => coordinator.command({kind:'open',gameId:live.id,manual:false,initialCandidateId});
    const active = await open('route-0');
    assert.ok(active.kind === 'playback');
    for (const [id, resolutionMs, decodeMs] of [['100',4000,2200],['101',500,3000]] as const) {
      run.release(id,{kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:decodeMs,
        observedMs:2000,mediaAdvanceMs:2000,presentedFrames:60},
        timings:{path:'progressive',resolutionMs,decodeMs}});
    }
    await drain();
    const automatic = await open();
    assert.ok(automatic.kind === 'playback');
    assert.equal(automatic.playback.session.candidateId,'route-1');
    const selected = await open('route-0');
    assert.ok(selected.kind === 'playback');
    assert.equal(selected.playback.session.candidateId,'route-0');
    const same = await coordinator.command({kind:'session',sessionId:active.playback.session.id,generation:0,
      failure:false,retry:false});
    assert.ok(same.kind === 'session');
    assert.equal(same.session.candidateId,'route-0');
    assert.equal(same.session.generation,0);
    run.setClock(40 * 60_000);
    const expired = await open();
    assert.ok(expired.kind === 'playback');
    assert.equal(expired.playback.session.candidateId,'route-0');
  } finally { await run.stop(coordinator); }
});

test('a working feed starts renewing at thirty minutes while playback keeps its route', async () => {
  const run = fixture();
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    run.hold();
    await run.refresh(coordinator, 299_999);
    assert.deepEqual(run.calls, ['100']);
    await run.refresh(coordinator, 300_000);
    assert.deepEqual(run.calls, ['100'], 'A verified feed must not be checked again after only five minutes');
    await run.refresh(coordinator, 1_799_999);
    assert.deepEqual(run.calls, ['100']);
    const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false });
    assert.ok(opened.kind === 'playback');
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at });
    await run.refresh(coordinator, 1_800_000);
    assert.deepEqual(run.calls, ['100', '100']);
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at });
    const continuing = await coordinator.command({ kind: 'session', sessionId: opened.playback.session.id, generation: 0,
      failure: false, retry: false });
    assert.ok(continuing.kind === 'session');
    assert.equal(continuing.session.candidateId, opened.playback.session.candidateId);
    assert.equal(continuing.session.generation, opened.playback.session.generation);
    const authorized = await coordinator.command({ kind: 'authorize', sessionId: opened.playback.session.id,
      candidateId: opened.playback.session.candidateId, generation: opened.playback.session.generation });
    assert.equal(authorized.kind, 'authorized');
    run.release('100', { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
    await drain();
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at + 1_800_000 });
    assert.equal(run.rows().length, 1);
  } finally { await run.stop(coordinator); }
});

test('an admitted working route stays selectable while waiting for a verifier without extending its deadline', async () => {
  const run = fixture({ count: 3 });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    run.hold();
    await run.refresh(coordinator, 30 * 60_000);
    assert.equal(run.pending.size, 2);
    const snapshot = await run.snapshot(coordinator);
    assert.equal(snapshot.checks.queued, 1);
    const waiting = [100, 101, 102].find(id => !run.pending.has(String(id)));
    assert.ok(waiting);
    const candidateId = 'route-' + (waiting - 100);
    await run.refresh(coordinator, 30 * 60_000 + 11_000);
    const selected = await coordinator.command({kind:'open',gameId:live.id,manual:false,initialCandidateId:candidateId});
    assert.equal(selected.kind,'playback');
    const current = (await run.snapshot(coordinator)).games[0].candidates.find(row => row.id === candidateId);
    assert.ok(current?.availability.kind === 'playable');
    assert.equal(current.availability.checkedAt,at);
    await run.refresh(coordinator,31 * 60_000);
    assert.equal((await run.snapshot(coordinator)).games[0].workingChoiceCount,0);
  } finally { await run.stop(coordinator); }
});

test('an active renewal keeps its route selectable for at most one minute without changing its proof', async () => {
  const run = fixture();
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    run.hold();
    await run.refresh(coordinator, 25 * 60_000);
    assert.deepEqual(run.calls, ['100']);
    await run.refresh(coordinator, 30 * 60_000);
    assert.deepEqual(run.calls, ['100', '100']);
    let game = (await run.snapshot(coordinator)).games[0];
    assert.equal(game.workingChoiceCount, 1);
    assert.equal(game.candidates[0].availability.kind, 'playable');
    await run.refresh(coordinator, 31 * 60_000 - 1);
    const selected = await coordinator.command({ kind: 'open', gameId: live.id, manual: false });
    assert.equal(selected.kind, 'playback');
    game = (await run.snapshot(coordinator)).games[0];
    assert.equal(game.workingChoiceCount, 1);
    assert.equal(game.candidates[0].availability.kind, 'playable');
    await run.refresh(coordinator, 31 * 60_000);
    game = (await run.snapshot(coordinator)).games[0];
    assert.equal(game.workingChoiceCount, 0);
    assert.equal(game.candidates[0].availability.kind, 'checking');
  } finally { await run.stop(coordinator); }
});

test('a playable route without durable proof is still rechecked at the saved interval', async () => {
  const run = fixture({ persistable: false });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    assert.equal(run.rows().length, 0);
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at });
    await run.refresh(coordinator, 1_799_999);
    assert.deepEqual(run.calls, ['100']);
    await run.refresh(coordinator, 1_800_000);
    assert.deepEqual(run.calls, ['100', '100']);
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at + 1_800_000 });
    assert.equal(run.rows().length, 0);
  } finally { await run.stop(coordinator); }
});

for (const daysUntilKickoff of [0, 1]) for (const phase of ['queued', 'active', 'deferred'] as const)
  test(`an unpersisted scheduled route stays eligible for recheck after publication disappears during ${phase} recheck on day ${daysUntilKickoff}`, async () => {
    const scheduled: Game = { ...live, lifecycle: 'scheduled', status: 'pre',
      date: new Date(at + (daysUntilKickoff * 24 + 1) * 60 * 60_000).toISOString() };
    const run = fixture({ game: scheduled, count: 6, persistable: false });
    const coordinator = run.start();
    try {
      await run.refresh(coordinator, 0);
      assert.equal(run.rows().length, 0);
      assert.equal((await run.snapshot(coordinator)).games[0].workingChoiceCount, 6);
      if (phase === 'queued') await run.holdQueued();
      else run.hold();
      await run.refresh(coordinator, 1_800_000);
      assert.equal(run.pending.size, phase === 'queued' ? 0 : 2);
      const targetRoute = 'route-0';
      assert.equal((await run.snapshot(coordinator)).games[0].candidates.find(row => row.id === targetRoute)?.availability.kind,
        'playable');
      if (phase === 'deferred') {
        run.release('100', { kind: 'deferred', retryAfterMs: 30_000 });
        await drain();
      }
      run.hidePublication();
      await run.refresh(coordinator, 31 * 60_000);
      const candidate = (await run.snapshot(coordinator)).games[0]?.candidates.find(row => row.id === targetRoute);
      assert.ok(candidate);
      assert.notEqual(candidate.availability.kind, 'playable');
      const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false, initialCandidateId: targetRoute });
      assert.equal(opened.kind, 'error');
    } finally { await run.stop(coordinator); }
  });

for (const daysUntilKickoff of [0, 1]) test(`an idle unpersisted working route remains eligible after its ${daysUntilKickoff ? 'tomorrow' : 'today'} listing disappears`, async () => {
  const scheduled: Game = { ...live, lifecycle: 'scheduled', status: 'pre',
    date: new Date(at + (daysUntilKickoff * 24 + 1) * 60 * 60_000).toISOString() };
  const run = fixture({ game: scheduled, persistable: false });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    assert.equal(run.rows().length, 0);
    run.hold();
    await run.refresh(coordinator, 1_800_000);
    assert.equal(run.pending.size, 1);
    run.hidePublication();
    await run.refresh(coordinator, 31 * 60_000);
    assert.deepEqual((await run.snapshot(coordinator)).games[0]?.candidates.find(row => row.id === 'route-0')?.availability,
      { kind: 'checking', progress:{kind:'active',since:at+1_800_000} });
    const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false,
      initialCandidateId: 'route-0' });
    assert.equal(opened.kind, 'error');
  } finally { await run.stop(coordinator); }
});

test('a conclusive negative removes an unpersisted scheduled route from playable choices', async () => {
  const scheduled: Game = { ...live, lifecycle: 'scheduled', status: 'pre',
    date: new Date(at + 25 * 60 * 60_000).toISOString() };
  const run = fixture({ game: scheduled, persistable: false });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    run.hold();
    await run.refresh(coordinator, 1_799_999);
    const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false });
    assert.ok(opened.kind === 'playback');
    await run.refresh(coordinator, 1_800_000);
    run.release('100', { kind: 'unavailable', reason: 'invalid-media' });
    await drain();
    assert.equal((await run.snapshot(coordinator)).games[0].workingChoiceCount, 0);
    assert.equal((await coordinator.command({ kind: 'open', gameId: live.id, manual: false })).kind, 'error');
    const continuing = await coordinator.command({ kind: 'session', sessionId: opened.playback.session.id,
      generation: 0, failure: false, retry: false });
    assert.ok(continuing.kind === 'session');
    assert.equal(continuing.candidates.some(row => row.availability.kind === 'playable'), false);
    assert.equal(continuing.session.candidateId, opened.playback.session.candidateId);
    assert.equal(continuing.session.generation, opened.playback.session.generation);
    assert.equal((await coordinator.command({ kind: 'authorize', sessionId: continuing.session.id,
      candidateId: continuing.session.candidateId, generation: continuing.session.generation })).kind, 'authorized');
  } finally { await run.stop(coordinator); }
});

test('a cache write failure retains an unselected route for recheck after an empty publication', async () => {
  const scheduled: Game = { ...live, lifecycle: 'scheduled', status: 'pre', date: new Date(at + 60 * 60_000).toISOString() };
  const run = fixture({ game: scheduled, count: 2 });
  const coordinator = run.start();
  try {
    run.failCacheWrites();
    await run.refresh(coordinator, 0);
    assert.equal(run.rows().length, 0);
    const viewer = await coordinator.command({ kind: 'open', gameId: live.id, manual: false, initialCandidateId: 'route-0' });
    assert.ok(viewer.kind === 'playback');
    run.hold();
    for(let elapsed=60_000;elapsed<=31*60_000;elapsed+=60_000) {
      run.setClock(elapsed);
      const heartbeat=await coordinator.command({kind:'authorize',sessionId:viewer.playback.session.id,candidateId:'route-0',generation:0});
      assert.equal(heartbeat.kind,'authorized');
    }
    run.hidePublication();
    await run.refresh(coordinator,31*60_000);
    const continuing=await coordinator.command({kind:'session',sessionId:viewer.playback.session.id,generation:0,failure:false,retry:false});
    assert.ok(continuing.kind==='session');
    assert.equal(continuing.session.candidateId,'route-0');
    assert.equal(continuing.candidates.find(candidate=>candidate.id==='route-1')?.availability.kind,'checking');
    const alternative=await coordinator.command({kind:'open',gameId:live.id,manual:false,initialCandidateId:'route-1'});
    assert.equal(alternative.kind,'error');
    assert.equal(run.rows().length,0);
  } finally { await run.stop(coordinator); }
});

for (const result of [{kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}},{kind:'unavailable',reason:'invalid-media'}] as const)
  test(`an old matchup ${result.kind} result cannot change proof after its game ID is reused`, async () => {
    const run=fixture({persistable:false});
    const coordinator=run.start();
    try {
      await run.refresh(coordinator,0);
      const viewer=await coordinator.command({kind:'open',gameId:live.id,manual:false});
      assert.ok(viewer.kind==='playback');
      run.hold();
      for(let elapsed=60_000;elapsed<=1_799_999;elapsed+=60_000) {
        run.setClock(elapsed);
        assert.equal((await coordinator.command({kind:'authorize',sessionId:viewer.playback.session.id,
          candidateId:'route-0',generation:0})).kind,'authorized');
      }
      await run.refresh(coordinator,1_800_000);
      const oldResult=run.pending.get('100');
      assert.ok(oldResult);
      const changed:Game={...live,name:'Seattle Seahawks at San Francisco 49ers',
        away:{...live.away,name:'Seattle Seahawks',short:'Seahawks',abbreviation:'SEA'}};
      run.setGame(changed);
      await run.refresh(coordinator,1_801_000);
      oldResult(result);
      await drain();
      assert.equal((await run.snapshot(coordinator)).games.find(game=>game.gameId===live.id)?.workingChoiceCount??0,0);
      assert.equal((await coordinator.command({kind:'playback-evidence',sessionId:viewer.playback.session.id,
        candidateId:'route-0',generation:0,evidence:{kind:'advancing-video',version:1,startupMs:100,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}})).kind,'error');
      assert.ok(run.calls.filter(id=>id==='100').length>=3);
      run.release('100',{kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}});
      await drain();
      assert.equal((await run.snapshot(coordinator)).games[0].candidates.find(candidate=>candidate.id==='route-0')?.availability.kind,'playable');
      await coordinator.command({kind:'session',sessionId:viewer.playback.session.id,generation:0,failure:true,retry:false});
      assert.equal((await run.snapshot(coordinator)).games[0].candidates.find(candidate=>candidate.id==='route-0')?.availability.kind,'playable');
    } finally { await run.stop(coordinator); }
  });

test('a failed recheck removes durable proof and the route recovers on its next interval', async () => {
  const run = fixture();
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    assert.equal(run.rows().length, 1);
    run.hold();
    await run.refresh(coordinator, 1_800_000);
    const renewing = (await run.snapshot(coordinator)).games[0].candidates[0].availability;
    assert.equal(renewing.kind, 'playable');
    assert.equal(renewing.checkedAt, at);
    run.release('100', { kind: 'unavailable', reason: 'invalid-media' });
    await drain();
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'unavailable', reason: 'invalid-media', checkedAt: at + 1_800_000, retryAt: at + 2_100_000 });
    assert.equal(run.rows().length, 0);
    await run.refresh(coordinator, 2_099_999);
    assert.deepEqual(run.calls, ['100', '100']);
    await run.refresh(coordinator, 2_100_000);
    assert.deepEqual(run.calls, ['100', '100', '100']);
    run.release('100', { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
    await drain();
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at + 2_100_000 });
    assert.equal(run.rows().length, 1);
  } finally { await run.stop(coordinator); }
});

test('a deferred recheck keeps its route for retry without claiming fresh playback', async () => {
  const run = fixture();
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    run.hold();
    await run.refresh(coordinator, 1_799_999);
    const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false });
    assert.ok(opened.kind === 'playback');
    await run.refresh(coordinator, 1_800_000);
    run.release('100', { kind: 'deferred', retryAfterMs: 30_000 });
    await drain();
    await run.refresh(coordinator, 1_800_001);
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'checking', progress:{kind:'deferred',since:at+1_800_000,retryAt:at+1_830_000,retryAfterMs:30_000} });
    assert.equal(run.rows().length, 1);
    assert.deepEqual(run.calls, ['100', '100']);
    const continuing = await coordinator.command({ kind: 'session', sessionId: opened.playback.session.id,
      generation: opened.playback.session.generation, failure: false, retry: false });
    assert.ok(continuing.kind === 'session');
    assert.equal(continuing.session.candidateId, opened.playback.session.candidateId);
    assert.equal(continuing.session.generation, opened.playback.session.generation);
    assert.equal((await coordinator.command({ kind: 'authorize', sessionId: continuing.session.id,
      candidateId: continuing.session.candidateId, generation: continuing.session.generation })).kind, 'authorized');
  } finally { await run.stop(coordinator); }
});

test('advancing playback postpones renewal of the watched route without postponing other feeds', async () => {
  const run = fixture({ count: 2 });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    await run.refresh(coordinator, 29 * 60_000);
    const opened = await coordinator.command({kind:'open',gameId:live.id,initialCandidateId:'route-0',manual:false});
    assert.ok(opened.kind === 'playback');
    const {id, candidateId, generation} = opened.playback.session;
    const reply = await coordinator.command({kind:'playback-evidence',sessionId:id,candidateId,generation,
      evidence:{kind:'advancing-video',version:1,startupMs:1200,observedMs:2200,mediaAdvanceMs:2200,presentedFrames:66}});
    assert.equal(reply.kind, 'ok');
    await run.refresh(coordinator, 30 * 60_000);
    assert.deepEqual(run.calls, ['100', '101', '101']);
    const continuing = await coordinator.command({kind:'authorize',sessionId:id,candidateId,generation});
    assert.equal(continuing.kind, 'authorized');
    await run.refresh(coordinator, 59 * 60_000 - 1);
    assert.deepEqual(run.calls, ['100', '101', '101']);
    await run.refresh(coordinator, 59 * 60_000);
    assert.deepEqual(run.calls, ['100', '101', '101', '100']);
  } finally { await run.stop(coordinator); }
});

test('decoded playback wins over an active working-feed recheck', async () => {
  const run = fixture();
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    await run.refresh(coordinator, 1_799_999);
    const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false });
    assert.ok(opened.kind === 'playback');
    run.hold();
    await run.refresh(coordinator, 1_800_000);
    assert.deepEqual(run.calls, ['100', '100']);
    const session = opened.playback.session;
    const reply = await coordinator.command({ kind: 'playback-evidence', sessionId: session.id,
      candidateId: session.candidateId, generation: 0, evidence:{kind:'advancing-video',version:1,startupMs:100,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
    assert.equal(reply.kind, 'ok');
    run.release('100', { kind: 'unavailable', reason: 'invalid-media' });
    await drain();
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates[0].availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:100,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at + 1_800_000 });
    assert.equal(run.rows().length, 1);
  } finally { await run.stop(coordinator); }
});

test('decoded playback removes its queued recheck while other due routes proceed', async () => {
  const run = fixture({ count: 6 });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    const opened = await coordinator.command({ kind: 'open', gameId: live.id, manual: false,
      initialCandidateId: 'route-0' });
    assert.ok(opened.kind === 'playback');
    for(let elapsed=60_000;elapsed<=1_799_999;elapsed+=60_000){
      run.setClock(elapsed);
      assert.equal((await coordinator.command({kind:'authorize',sessionId:opened.playback.session.id,
        candidateId:'route-0',generation:0})).kind,'authorized');
    }
    await run.holdQueued();
    await run.refresh(coordinator, 1_800_000);
    assert.deepEqual(run.calls, ['100', '101', '102', '103', '104', '105', '100', '101']);
    const session = opened.playback.session;
    const reply = await coordinator.command({ kind: 'playback-evidence', sessionId: session.id,
      candidateId: session.candidateId, generation: 0, evidence:{kind:'advancing-video',version:1,startupMs:100,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
    assert.equal(reply.kind, 'ok');
    run.releaseQueued();
    for (let round = 0; round < 10 && run.calls.filter(id => id === '105').length < 2; round++) {
      for (const id of [...run.pending.keys()]) run.release(id, { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
      await drain();
    }
    await drain();
    assert.equal(run.pending.has('100'), false);
    assert.equal(run.calls.filter(id => id === '104').length, 2);
    assert.equal(run.calls.filter(id => id === '105').length, 2);
    assert.deepEqual((await run.snapshot(coordinator)).games[0].candidates.find(row => row.id === 'route-0')?.availability,
      { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:100,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}, checkedAt: at + 1_800_000 });
  } finally { await run.stop(coordinator); }
});

test('automatic discovery and restart preserve thirty-minute media rechecks', async () => {
  const run = fixture();
  let coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    assert.equal(run.rows().length, 1);
    await run.refresh(coordinator, 1_799_999);
    assert.equal(run.calls.length, 1);
    await run.refresh(coordinator, 1_800_000);
    assert.equal(run.calls.length, 2);
    await run.refresh(coordinator, 3_599_999);
    assert.equal(run.calls.length, 2);
    await run.refresh(coordinator, 3_600_000);
    assert.equal(run.calls.length, 3);
    await coordinator.stop();
    coordinator = run.start();
    await run.refresh(coordinator, 5_399_999);
    assert.equal(run.calls.length, 3);
    await run.refresh(coordinator, 5_400_000);
    assert.equal(run.calls.length, 4);
  } finally { await run.stop(coordinator); }
});

test('maintenance waiting outside the bounded queue is not reported as queued', async () => {
  const run = fixture({count:270});
  const coordinator=run.start();
  try {
    await run.refresh(coordinator,0);
    for(let round=0;run.calls.length<270&&round<300;round++)await drain();
    assert.equal(run.calls.length,270);
    run.hold();
    await run.refresh(coordinator,1_800_000);
    const snapshot=await run.snapshot(coordinator);
    assert.equal(snapshot.checks.queued,256);
    assert.equal(snapshot.games[0].workingChoiceCount,snapshot.checks.queued+snapshot.checks.active);
    const waiting=snapshot.games[0].candidates.filter(candidate=>candidate.availability.kind==='checking');
    assert.equal(waiting.length,270-snapshot.games[0].workingChoiceCount);
    assert.ok(waiting.every(row=>row.availability.kind==='checking'&&row.availability.progress.kind==='deferred'));
  } finally {await run.stop(coordinator);}
});

test('a full maintenance queue eventually checks both working and failed routes', async () => {
  const run = fixture({ count: 270, initialFailuresFrom: 135 });
  const coordinator = run.start();
  try {
    await run.refresh(coordinator, 0);
    for(let round=0;run.calls.length<270&&round<300;round++)await drain();
    assert.equal(run.calls.length, 270);
    assert.equal((await run.snapshot(coordinator)).games[0].workingChoiceCount, 135);
    run.hold();
    await run.refresh(coordinator, 1_800_000);
    for(let round=0;run.pending.size<2&&round<20;round++)await drain();
    assert.equal(run.pending.size, 2);
    const snapshot = await run.snapshot(coordinator);
    assert.equal(snapshot.games[0].workingChoiceCount, 135);
    assert.equal(snapshot.games[0].candidates.filter(row => row.availability.kind === 'unavailable').length, 135);
    assert.equal(snapshot.checks.queued, 133, 'two of the 135 working routes are already active');
    for (let round = 0; round < 280 && (run.calls.length < 540 || run.pending.size > 0); round++) {
      for (const id of [...run.pending.keys()]) run.release(id, { kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
      await drain();
    }
    assert.equal(run.calls.length, 540);
    const attempts = new Map<string, number>();
    for (const id of run.calls) attempts.set(id, (attempts.get(id) ?? 0) + 1);
    assert.equal(attempts.size, 270);
    assert.deepEqual([...new Set(attempts.values())], [2]);
    assert.equal(run.calls.filter(id => id === '100').length, 2);
    assert.equal(run.calls.filter(id => id === '369').length, 2);
    assert.equal((await run.snapshot(coordinator)).games[0].workingChoiceCount, 270);
  } finally { await run.stop(coordinator); }
});

test('today and tomorrow games recheck working feeds, but final games schedule no new probes', async () => {
  for (const days of [0, 1]) {
    const date = new Date(at + days * 86_400_000).toISOString();
    const run = fixture({ game: { ...live, date, lifecycle: 'scheduled', status: 'pre' } });
    const coordinator = run.start();
    try {
      await run.refresh(coordinator, 0);
      assert.deepEqual(run.calls, ['100']);
      await run.refresh(coordinator, 1_800_000);
      assert.deepEqual(run.calls, ['100', '100']);
      run.setGame({ ...live, date, lifecycle: 'final', status: 'post' });
      await run.refresh(coordinator, 3_600_000);
      assert.deepEqual(run.calls, ['100', '100']);
    } finally { await run.stop(coordinator); }
  }
});
