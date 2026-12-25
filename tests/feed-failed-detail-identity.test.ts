import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {FootballStore} from '../lib/football/adapters/store.ts';
import {detailIdentity} from '../lib/football/domain/source-policy.ts';
import {FootballCoordinator} from '../lib/football/runtime/coordinator.ts';
import {DetailEvidenceSchema, type Game, type Observation} from '../lib/football/shared.ts';

const at = Date.parse('2026-10-21T17:00:00Z');
const game: Game = {
  id: '100', league: 'nfl', name: 'Denver Broncos at San Francisco 49ers',
  date: new Date(at).toISOString(), status: 'in', lifecycle: 'live', detail: 'Q1',
  redzone: false, partitions: ['nfl'],
  home: {name: 'San Francisco 49ers', short: '49ers', abbreviation: 'SF', color: '112233', score: null},
  away: {name: 'Denver Broncos', short: 'Broncos', abbreviation: 'DEN', color: '332211', score: null},
};
const initial: Observation = {
  id: 'fixture-event', sourceId: 'fixture', url: 'https://fixture.example/detail', title: game.name,
  league: 'nfl', teams: [game.away.name, game.home.name], kickoff: at,
  rawTime: '', observedAt: at, parserVersion: 3,
};
const player = {id: 'player-1', label: 'Player', locator: {provider: 'gooz', playerId: '1'}} as const;
const drain = async () => {
  for (let turn = 0; turn < 80; turn++) await new Promise<void>(resolve => setImmediate(resolve));
};

for (const outcome of ['resolved', 'unresolved', 'failed'] as const) {
  test(`the ${outcome} detail codec preserves every common evidence field`, () => {
    const identity = detailIdentity(initial);
    const event = {gameId: game.id, date: game.date ?? null};
    const common = {
      observationId: initial.id, generation: 'saved-generation', identity, at: at + 60_000,
      nextEligibleAt: at + 360_000, polling: {signature: 'saved-signature', unchangedChecks: 2}, event,
      lastSuccess: {identity, at, count: 1, publication: {players: [player], event}},
    };
    const value = outcome === 'resolved' ? {...common, outcome, players: [player]}
      : outcome === 'unresolved' ? {...common, outcome, reason: 'no-published-player', failures: 0}
      : {...common, outcome, failure: 'network-unavailable', failures: 1};
    assert.deepEqual(DetailEvidenceSchema.parse(value), value);
  });
}

test('the public store preserves a failed semantic identity through read and write', () => {
  const store = new FootballStore(':memory:');
  const value = {
    outcome: 'failed' as const, observationId: initial.id, generation: 'saved-generation',
    identity: detailIdentity(initial), at, failure: 'network-unavailable' as const,
    failures: 1, nextEligibleAt: at + 300_000,
  };
  try {
    store.saveDetailEvidence(value);
    assert.deepEqual(store.detailEvidence(), [value]);
    store.saveDetailEvidence(store.detailEvidence()[0]);
    assert.deepEqual(store.detailEvidence(), [value]);
  } finally {
    store.close();
  }
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), 'feed-failed-identity-'));
  const path = join(directory, 'state.sqlite');
  let clock = at, failed = false, detailReads = 0;
  let observation = initial;
  let store = new FootballStore(path);
  const create = () => new FootballCoordinator({
    store, now: () => clock, id: randomUUID,
    schedules: [{id: 'nfl', league: 'nfl', path: '', group: null}],
    sources: [{id: 'fixture', url: 'https://fixture.example/list', family: 'fixture', leagues: ['nfl']}],
    readSchedule: async () => ({games: [game], league: 'nfl', at: clock}),
    readSeasonMembership: async () => {throw new Error('No membership expected');},
    readHtml: async url => {
      if (url.endsWith('/detail')) {
        detailReads++;
        if (failed) throw new Error('network');
      }
      return '<main/>';
    },
    parseListings: () => ({outcome: 'parsed', observations: [{...observation, observedAt: clock}]}),
    enrichObservation: value => value, compatiblePlayers: () => [player],
    missingPlayerReason: () => 'no-published-player', retryAfterMs: () => 0,
    probeCandidate: async () => ({kind: 'deferred', reason: 'unverified', retryAfterMs: 300_000}),
  });
  let coordinator = create();
  return {
    reads: () => detailReads,
    identity: () => detailIdentity(observation),
    saved: () => store.detailEvidence()[0],
    writeBack() {store.saveDetailEvidence(store.detailEvidence()[0]);},
    fail() {failed = true;},
    change(kind: 'title' | 'kickoff') {
      observation = kind === 'title' ? {...observation, title: `${observation.title} alternate coverage`}
        : {...observation, kickoff: at + 60_000};
    },
    async refresh(elapsed: number) {
      clock = at + elapsed;
      await coordinator.refresh(true);
      await drain();
    },
    async candidates() {
      const reply = await coordinator.command({kind: 'sources'});
      assert.ok(reply.kind === 'sources');
      return reply.snapshot.games.find(row => row.gameId === game.id)?.candidates.map(candidate => candidate.id) ?? [];
    },
    async restart() {
      await coordinator.stop();
      store = new FootballStore(path);
      coordinator = create();
      await coordinator.refresh(true);
      await drain();
    },
    async close() {
      await coordinator.stop();
      rmSync(directory, {recursive: true, force: true});
    },
  };
}

for (const kind of ['title', 'kickoff'] as const) {
  for (const priorFailure of [false, true]) {
    test(`a failed ${kind} refresh rejects an older ${priorFailure ? 'retained' : 'resolved'} publication across restart`, async () => {
      const run = fixture();
      try {
        await run.refresh(0);
        assert.deepEqual(await run.candidates(), ['player-1']);
        const originalIdentity = run.identity();
        run.fail();
        if (priorFailure) {
          await run.refresh(60_000);
          assert.deepEqual(await run.candidates(), ['player-1']);
        }
        run.change(kind);
        assert.notEqual(run.identity(), originalIdentity);
        const failedAt = priorFailure ? 120_000 : 60_000;
        await run.refresh(failedAt);
        assert.equal(run.reads(), priorFailure ? 3 : 2, 'The changed observation must reach the detail reader');
        assert.deepEqual(await run.candidates(), [], 'A failed replacement cannot publish the prior event player');
        const saved = run.saved();
        assert.ok(saved.outcome === 'failed');
        assert.equal(saved.identity, run.identity());
        assert.equal(saved.lastSuccess, undefined, 'A different semantic identity cannot retain the prior publication');
        assert.equal(saved.nextEligibleAt, at + failedAt + 300_000);
        const reads = run.reads();
        await run.refresh(failedAt + 60_000);
        assert.equal(run.reads(), reads);
        await run.restart();
        assert.deepEqual(await run.candidates(), []);
        assert.equal(run.saved().nextEligibleAt, saved.nextEligibleAt);
        await run.refresh(failedAt + 299_999);
        assert.equal(run.reads(), reads, 'A listing timestamp change must preserve the failure cooldown');
        await run.refresh(failedAt + 300_000);
        assert.equal(run.reads(), reads + 1);
        assert.deepEqual(await run.candidates(), []);
      } finally {
        await run.close();
      }
    });
  }
}

test('a same-identity failure keeps publication and cooldown through public-store write-back and restart', async () => {
  const run = fixture();
  try {
    await run.refresh(0);
    assert.deepEqual(await run.candidates(), ['player-1']);
    run.fail();
    await run.refresh(60_000);
    const identity = run.identity();
    const deadline = at + 360_000;
    run.writeBack();
    await run.refresh(120_000);
    assert.equal(run.reads(), 2, 'Public-store write-back must not erase identity and bypass the cooldown');
    assert.deepEqual(await run.candidates(), ['player-1']);
    const saved = run.saved();
    assert.ok(saved.outcome === 'failed');
    assert.equal(saved.identity, identity);
    assert.equal(saved.lastSuccess?.identity, identity);
    assert.equal(saved.nextEligibleAt, deadline);
    await run.restart();
    assert.deepEqual(await run.candidates(), ['player-1']);
    assert.equal(run.saved().nextEligibleAt, deadline);
    await run.refresh(359_999);
    assert.equal(run.reads(), 2);
    await run.refresh(360_000);
    assert.equal(run.reads(), 3);
  } finally {
    await run.close();
  }
});
