import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import type {Game} from '../lib/football/shared.ts';

const at = Date.parse('2026-10-21T17:00:00Z');

for (const scenario of ['empty-live', 'failing-live', 'covered-live', 'near-start', 'tomorrow', 'cooldown'] as const) {
  test(`targeted rediscovery preserves cadence for ${scenario}`, async () => {
    let clock = at;
    let listings = 0;
    let details = 0;
    const scheduled = scenario === 'near-start' || scenario === 'tomorrow';
    const kickoff = at + (scenario === 'tomorrow' ? 24 * 60 * 60_000 : scheduled ? 60 * 60_000 : 0);
    const game: Game = {
      id: '100', league: 'nfl', name: 'Denver Broncos at San Francisco 49ers',
      date: new Date(kickoff).toISOString(), status: scheduled ? 'pre' : 'in',
      lifecycle: scheduled ? 'scheduled' : 'live', detail: scheduled ? 'Scheduled' : 'Q1',
      redzone: false, partitions: ['nfl'],
      home: {name: 'San Francisco 49ers', short: '49ers', abbreviation: 'SF', color: '112233', score: null},
      away: {name: 'Denver Broncos', short: 'Broncos', abbreviation: 'DEN', color: '332211', score: null},
    };
    const coordinator = createFootballCoordinator(':memory:', {
      now: () => clock,
      schedules: [{id: 'nfl', league: 'nfl', path: '', group: null}],
      sources: [{id: 'fixture', url: 'https://fixture.example/list', family: 'fixture', leagues: ['nfl']}],
      readSchedule: async () => ({games: [game], league: 'nfl', at: clock}),
      readHtml: async url => {
        if (url.endsWith('/list')) {
          listings++;
          if (scenario === 'cooldown') throw new Error('rate-limited');
        } else details++;
        return '<main/>';
      },
      parseListings: () => ({outcome: 'parsed', observations: [{
        id: 'fixture-event', sourceId: 'fixture', url: 'https://fixture.example/detail',
        title: game.name, league: 'nfl', teams: [game.away.name, game.home.name],
        kickoff, rawTime: '', observedAt: clock, parserVersion: 3,
      }]}),
      enrichObservation: observation => observation,
      compatiblePlayers: () => scenario === 'covered-live' || scenario === 'failing-live'
        ? [{id: 'route', label: 'Route', locator: {provider: 'gooz', playerId: '1'}}] : [],
      probeCandidate: async () => scenario === 'covered-live'
        ? {kind: 'playable', proof: {kind: 'advancing-video', version: 1, startupMs: 3000, observedMs: 3000, mediaAdvanceMs: 3000, presentedFrames: 4}}
        : {kind: 'unavailable', reason: 'upstream'},
      retryAfterMs: () => 5 * 60_000,
    });
    const drain = async () => {
      for (let turn = 0; turn < 80; turn++) await new Promise<void>(resolve => setImmediate(resolve));
    };
    try {
      await coordinator.refresh();
      await drain();
      assert.equal(listings, 1);
      assert.equal(details, scenario === 'cooldown' ? 0 : 1);
      clock = at + 59_000;
      await coordinator.refresh();
      await drain();
      assert.equal(listings, 1, 'Rediscovery must not spin before the one-minute deadline');
      clock = at + 60_000;
      await coordinator.refresh();
      await drain();
      const urgent = scenario === 'empty-live' || scenario === 'failing-live' || scenario === 'near-start';
      assert.equal(listings, urgent ? 2 : 1, 'Only uncovered live or near-start games need one-minute listings');
      assert.equal(details, scenario === 'cooldown' ? 0 : urgent ? 2 : 1);
    } finally {
      await coordinator.stop();
    }
  });
}
