import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { FootballStore } from '../lib/football/adapters/store.ts';
import { FootballCoordinator } from '../lib/football/runtime/coordinator.ts';
import type { CandidateProbeResult } from '../lib/football/domain/ports.ts';
import type { Game, StreameastCatalog } from '../lib/football/shared.ts';

const at = Date.parse('2026-10-07T20:00:00Z');
const minute = 60_000;
// Provider identity comes from streameast-asu-texas-tech-publication-20261017.json; retry times remain synthetic.
const game: Game = {
  id: 'ncaaf-401856828', eventRef: { provider: 'espn', league: 'ncaaf', id: '401856828' },
  league: 'ncaaf', name: 'Arizona State Sun Devils at Texas Tech Red Raiders',
  date: new Date(at - 20 * minute).toISOString(), status: 'in', lifecycle: 'live', detail: 'Q1',
  redzone: false, partitions: ['fbs'],
  away: { id: 'espn:ncaaf:9', name: 'Arizona State Sun Devils', short: 'Arizona St', abbreviation: 'ASU', color: '112233', score: '0' },
  home: { id: 'espn:ncaaf:2641', name: 'Texas Tech Red Raiders', short: 'Texas Tech', abbreviation: 'TTU', color: '112233', score: '0' },
};
const eventUrl = 'https://v2.streameast.ga/cfb/arizona-state-sun-devils-vs-texas-tech-red-raiders/';

function catalog(startedAt: number, detail: StreameastCatalog['events'][number]['detail'],
  options: { title?: string; gameId?: string; categoryAt?: number; state?: 'collecting' | 'complete' } = {}): StreameastCatalog {
  return {
    runId: startedAt === at ? '11111111-1111-4111-8111-111111111111' :
      startedAt === at + 5 * minute ? '22222222-2222-4222-8222-222222222222' :
        startedAt === at + 6 * minute ? '33333333-3333-4333-8333-333333333333' :
          '44444444-4444-4444-8444-444444444444',
    sequence: 0, startedAt,
    state: options.state === 'complete' ? { kind: 'complete', at: startedAt } : { kind: 'collecting' },
    categories: { nfl: { kind: 'collected', at: startedAt }, ncaaf: { kind: 'collected', at: options.categoryAt ?? startedAt } },
    events: [{ id: 'ncaaf:46996', url: eventUrl, league: 'ncaaf', title: options.title ?? game.name,
      teams: [game.away.name, game.home.name], kickoff: Date.parse(game.date!), espnEventId: options.gameId ?? '401856828',
      detail }], rejectedGames: [],
  };
}

function collected(time: number, serverIds = ['1', '2', '3']): StreameastCatalog['events'][number]['detail'] {
  return { kind: 'collected', at: time, servers: serverIds.map(id => ({ id, label: `Server ${id}`,
    url: `${eventUrl}${id}`, availability: { kind: 'free-page' } })) };
}

async function drain() {
  for (let turn = 0; turn < 50; turn++) await new Promise<void>(resolve => setImmediate(resolve));
}

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'streameast-retained-retries-'));
  const path = join(directory, 'state.sqlite');
  let store = new FootballStore(path);
  store.savePartition('fbs', { games: [game], league: 'ncaaf', at });
  let now = at;
  let scheduledGame = game;
  const calls = new Map<string, number>();
  const pending = new Map<string, (result: CandidateProbeResult) => void>();
  const create = () => new FootballCoordinator({
    store, now: () => now, id: () => 'session',
    schedules: [{ id: 'fbs', league: 'ncaaf', path: '', group: 'fbs' }],
    sources: [{ id: 'streameast', url: 'https://v2.streameast.ga/cfb/', family: 'streameast', kind: 'browser-catalog' }],
    readSchedule: async () => ({ games: [scheduledGame], league: 'ncaaf', at: now }),
    readSeasonMembership: async () => { throw new Error('unused'); },
    readHtml: async () => { throw new Error('unused'); },
    parseListings: () => ({ observations: [], outcome: 'empty' }),
    enrichObservation: observation => observation,
    compatiblePlayers: () => [], retryAfterMs: () => 0,
    persistableLocator: () => false,
    probeCandidate: locator => {
      assert.equal(locator.provider, 'streameast-server');
      if (locator.provider !== 'streameast-server') throw new Error('unexpected locator');
      const count = (calls.get(locator.serverId) ?? 0) + 1;
      calls.set(locator.serverId, count);
      if (count === 1) return Promise.resolve({ kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
      if (count === 2) return Promise.resolve({ kind: 'unavailable', reason: 'upstream' });
      return new Promise<CandidateProbeResult>(resolve => { pending.set(locator.serverId, resolve); });
    },
  });
  let coordinator = create();
  const publish = async (value: StreameastCatalog) => {
    const reply = await coordinator.command({ kind: 'streameast-catalog', catalog: value });
    assert.equal(reply.kind, 'catalog-ack');
    await drain();
  };
  const candidates = async () => {
    const reply = await coordinator.command({ kind: 'sources' });
    assert.equal(reply.kind, 'sources');
    if (reply.kind !== 'sources') throw new Error('expected sources');
    return reply.snapshot.games.find(row => row.gameId === game.id)?.candidates ?? [];
  };
  return { calls, pending, publish, candidates, get coordinator() { return coordinator; },
    setGame(value: Game) { scheduledGame = value; },
    clockWithoutProjection(minutes: number) {
      now = at + minutes * minute;
      store.savePartition('fbs', { games: [scheduledGame], league: 'ncaaf', at: now });
    },
    async advance(minutes: number) {
      now = at + minutes * minute;
      await coordinator.refresh(true);
      await drain();
    },
    async restart() {
      for (const resolve of pending.values()) resolve({ kind: 'deferred', retryAfterMs: minute });
      pending.clear();
      await coordinator.stop();
      store = new FootballStore(path);
      coordinator = create();
      await coordinator.refresh(true);
      await drain();
    },
    async stop() {
      for (const resolve of pending.values()) resolve({ kind: 'deferred', retryAfterMs: minute });
      await coordinator.stop();
      rmSync(directory, { recursive: true, force: true });
    } };
}

test('a fresh matched board keeps older published StreamEast servers retryable after detail rate limit', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    assert.equal((await run.candidates()).length, 3);
    await run.advance(30);
    assert.equal((await run.candidates()).filter(row => row.availability.kind === 'unavailable').length, 3);
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'failed', at: at + 31 * minute, reason: 'rate-limited' }));
    await run.advance(35);
    const rows = await run.candidates();
    assert.equal(rows.length, 3);
    assert.ok(rows.every(row => row.availability.kind !== 'playable'));
    assert.ok((run.calls.get('2') ?? 0) >= 3);
    assert.ok(run.pending.has('2'));
    run.pending.get('2')?.({ kind: 'playable', proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4} });
    await drain();
    assert.equal((await run.candidates()).find(row => row.id === 'streameast-server:ncaaf:46996:2')?.availability.kind, 'playable');
  } finally { await run.stop(); }
});

test('retained published servers are rebuilt after restart without restoring stale playable proof', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(25);
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'failed', at: at + 31 * minute, reason: 'rate-limited' }));
    await run.restart();
    const rows = await run.candidates();
    assert.equal(rows.length, 3);
    assert.ok(rows.every(row => row.availability.kind !== 'playable'));
  } finally { await run.stop(); }
});

for (const currentDetail of [collected(at + 31 * minute, []), collected(at + 31 * minute, ['1'])])
  test('a new collected detail replaces historical server publication', async () => {
    const run = fixture();
    try {
      await run.publish(catalog(at, collected(at), { state: 'complete' }));
      await run.advance(31);
      await run.publish(catalog(at + 31 * minute, currentDetail));
      assert.deepEqual((await run.candidates()).map(row => row.id),
        currentDetail.kind === 'collected' && currentDetail.servers.length ? ['streameast-server:ncaaf:46996:1'] : []);
    } finally { await run.stop(); }
  });

test('a changed event identity cannot inherit historical server publication', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'pending' }, { title: `${game.name} alternate` }));
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('an expired current category cannot retain older server publication', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'pending' }));
    assert.equal((await run.candidates()).length, 3);
    run.clockWithoutProjection(62);
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('the newest matching collected-empty detail blocks older server rows', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(5);
    await run.publish(catalog(at + 5 * minute, collected(at + 5 * minute, [])));
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'failed', at: at + 31 * minute, reason: 'rate-limited' }));
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('a fresh collected-empty detail immediately removes unavailable server rows', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(30);
    assert.equal((await run.candidates()).filter(row => row.availability.kind === 'unavailable').length, 3);
    await run.publish(catalog(at + 30 * minute, collected(at + 30 * minute, [])));
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('an ESPN identity change cannot recover an earlier event route', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'pending' }, { gameId: '46297' }));
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('a final game cannot recover an older published server', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(30);
    run.setGame({ ...game, status: 'post', lifecycle: 'final', finalObservedAt: at + 31 * minute });
    await run.advance(31);
    await run.publish(catalog(at + 31 * minute, { kind: 'pending' }));
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('a failed category without a current event does not revive historical servers', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(25);
    await run.advance(31);
    const failed = catalog(at + 31 * minute, { kind: 'pending' });
    failed.state = { kind: 'partial', at: at + 31 * minute, reason: 'rate-limited' };
    failed.categories.ncaaf = { kind: 'failed', at: at + 31 * minute, reason: 'rate-limited' };
    failed.events = [];
    await run.publish(failed);
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});

test('a later run reusing older detail cannot outrank a newer collected-empty detail', async () => {
  const run = fixture();
  try {
    await run.publish(catalog(at, collected(at), { state: 'complete' }));
    await run.advance(30);
    run.clockWithoutProjection(35);
    await run.publish({...catalog(at + 35 * minute, collected(at + 35 * minute, [])),runId:'22222222-2222-4222-8222-222222222222'});
    run.clockWithoutProjection(35.5);
    const collecting = {...catalog(at + 35 * minute + 30_000, { kind: 'pending' }),runId:'33333333-3333-4333-8333-333333333333'};
    const ack = await run.coordinator.command({ kind: 'streameast-catalog', catalog: collecting });
    assert.equal(ack.kind, 'catalog-ack');
    if(ack.kind==='catalog-ack')assert.deepEqual(ack.reuseDetails?.events.map(event=>event.detail),
      [{kind:'collected',at:at+35*minute,servers:[],retainedFromRunId:'22222222-2222-4222-8222-222222222222'}]);
    await run.publish({ ...collecting, sequence: 1, state: { kind: 'complete', at: at + 35 * minute + 30_000 },
      events: [{ ...collecting.events[0], detail: { ...collected(at), retainedFromRunId: '11111111-1111-4111-8111-111111111111' } }] });
    assert.equal((await run.candidates()).filter(row => row.availability.kind === 'playable').length, 0);
    await run.advance(61);
    await run.publish(catalog(at + 61 * minute, { kind: 'failed', at: at + 61 * minute, reason: 'rate-limited' }));
    assert.equal((await run.candidates()).length, 0);
  } finally { await run.stop(); }
});
