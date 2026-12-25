import assert from 'node:assert/strict';
import { test } from 'node:test';
import { roomSources } from '../lib/football/domain/source-inventory.ts';
import { SourcesSnapshotSchema, type CandidateAvailability, type FeedHealth } from '../lib/football/shared.ts';

const noCurrentFeed = {
  counts: { available: 0, waiting: 0, queued: 0, active: 0, deferred: 0, scheduled: 0, unavailable: 0 },
  status: { kind: 'no-current-feed' }, nextRetryAt: null,
} satisfies FeedHealth;
const pendingCollection = {
  counts: { available: 0, waiting: 0, queued: 0, active: 0, deferred: 0, scheduled: 0, unavailable: 0 },
  status: { kind: 'pending-collection', count: 1 }, nextRetryAt: null,
} satisfies FeedHealth;

test('room summaries retain server choices and collection progress without diagnostic history', () => {
  const snapshot = SourcesSnapshotSchema.parse({
    at: 1000, revision: 7, windowStartAt: 0, lastDiscoveryAt: 900,
    browserCollectorsAvailable: true, sources: [],
    overview: [{ scope: 'all', gameCount: 3, unclassifiedGameCount: 3,
      health: pendingCollection, scheduleComplete: false }],
    sportsurgeV2: { current: null, lastComplete: null, previous: null },
    streameast: { current: null, lastComplete: null, previous: null },
    games: [
      { gameId: 'pending', name: 'Pending', sourceCount: 0, uniqueFeedCount: 0,
        health: noCurrentFeed, watchable: false, sources: [],
        candidates: [], sourceLinks: [{ sourceId: 'source', title: 'Published event',
          url: 'https://example.com/event', observedAt: 900, freshness: 'fresh', evidence: { kind: 'pending' },
          health: noCurrentFeed, classification: { kind: 'other-event' } }] },
      { gameId: 'stale', name: 'Stale schedule', sourceCount: 0, uniqueFeedCount: 0,
        health: noCurrentFeed, watchable: false, sources: [],
        feeds: { kind: 'incomplete', reason: 'schedule' }, candidates: [],
        sourceLinks: [{ sourceId: 'source', title: 'Published event', url: 'https://example.com/other',
          observedAt: 900, freshness: 'fresh', evidence: { kind: 'pending' },
          health: noCurrentFeed, classification: { kind: 'other-event' } }] },
      { gameId: 'empty', name: 'No feeds', sourceCount: 0, uniqueFeedCount: 0,
        health: noCurrentFeed, watchable: false, sources: [],
        feeds: { kind: 'no-feeds', checkedAt: 900 }, candidates: [], sourceLinks: [] },
    ],
  });
  assert.deepEqual(roomSources(snapshot), {
    revision: 7, collecting: false,
    games: [
      { gameId: 'pending', candidates: [], pending: true, health: noCurrentFeed, watchable: false },
      { gameId: 'stale', candidates: [], pending: false, health: noCurrentFeed, watchable: false },
      { gameId: 'empty', candidates: [], pending: false, health: noCurrentFeed, watchable: false },
    ],
  });
});

test('room polling follows unresolved checks and retains every selectable server', () => {
  const availabilities:CandidateAvailability[] = [
    { kind: 'unknown' },
    { kind: 'checking', progress: { kind: 'queued', since: 900 } },
    { kind: 'checking', progress: { kind: 'active', since: 900 } },
    { kind: 'checking', progress: { kind: 'deferred', since: 900, retryAt: 2000 } },
    { kind: 'playable', checkedAt: 900, proof: { kind: 'advancing-video', version: 1,
      startupMs: 3000, observedMs: 3000, mediaAdvanceMs: 3000, presentedFrames: 4 } },
    { kind: 'unavailable', reason: 'upstream', checkedAt: 900, retryAt: 2000 },
  ];
  const health = [
    { counts: { available: 0, waiting: 1, queued: 0, active: 0, deferred: 0, scheduled: 0, unavailable: 0 },
      status: { kind: 'waiting', count: 1 }, nextRetryAt: null },
    { counts: { available: 0, waiting: 0, queued: 1, active: 0, deferred: 0, scheduled: 0, unavailable: 0 },
      status: { kind: 'queued', count: 1 }, nextRetryAt: null },
    { counts: { available: 0, waiting: 0, queued: 0, active: 1, deferred: 0, scheduled: 0, unavailable: 0 },
      status: { kind: 'active', count: 1 }, nextRetryAt: null },
    { counts: { available: 0, waiting: 0, queued: 0, active: 0, deferred: 1, scheduled: 0, unavailable: 0 },
      status: { kind: 'deferred', count: 1 }, nextRetryAt: 2000 },
    { counts: { available: 1, waiting: 0, queued: 0, active: 0, deferred: 0, scheduled: 0, unavailable: 0 },
      status: { kind: 'available', count: 1 }, nextRetryAt: null },
    { counts: { available: 0, waiting: 0, queued: 0, active: 0, deferred: 0, scheduled: 0, unavailable: 1 },
      status: { kind: 'unavailable', checkedAt: 900, retryAt: 2000 }, nextRetryAt: 2000 },
  ] satisfies FeedHealth[];
  const snapshot = SourcesSnapshotSchema.parse({
    at: 1000, revision: 8, windowStartAt: 0, lastDiscoveryAt: 900,
    browserCollectorsAvailable: true, sources: [],
    overview: [{ scope: 'all', gameCount: 6, unclassifiedGameCount: 6,
      health: { counts: { available: 1, waiting: 1, queued: 1, active: 1, deferred: 1, scheduled: 0, unavailable: 1 },
        status: { kind: 'available', count: 1 }, nextRetryAt: 2000 }, scheduleComplete: false }],
    sportsurgeV2: { current: null, lastComplete: null, previous: null },
    streameast: { current: null, lastComplete: null, previous: null },
    games: availabilities.map((availability, index) => ({
      gameId: String(index), name: 'Event', sourceCount: 1, uniqueFeedCount: 1,
      health: health[index], watchable: index === 4,
      sources: [{ sourceId: 'source', health: health[index], groupedEvidence: null }],
      candidates: [{ id: `server-${index}`, gameId: String(index), label: 'Server',
        sourceIds: ['source'], observedAt: 900, availability }], sourceLinks: [],
    })),
  });
  const summary = roomSources(snapshot);
  assert.deepEqual(summary.games.map(game => game.pending), [true, true, true, false, false, false]);
  assert.deepEqual(summary.games[4].candidates, [{ id: 'server-4', gameId: '4', label: 'Server',
    sourceIds: ['source'], observedAt: 900, availability: { kind: 'playable', checkedAt: 900,
      proof: { kind: 'advancing-video', version: 1, startupMs: 3000, observedMs: 3000,
        mediaAdvanceMs: 3000, presentedFrames: 4 } } }]);
});
