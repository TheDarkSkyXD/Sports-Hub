import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeCollector } from '../native/collector/bridge.cjs';
import { FootballStore } from '../lib/football/adapters/store.ts';
import { createFixtureCollector, SOURCES } from '../lib/football/adapters/sources.ts';
import { catalogStreamProvider, durableCatalogStream } from '../lib/playback/providers/catalog-stream.ts';

const collector = createFixtureCollector();
const source = SOURCES.find(row => row.id === 'livesportpro')!;
const signal = new AbortController().signal;
const now = Date.parse('2026-12-18T17:00:00Z');
const refs = (...ids: string[]) => ids.map(id => ({ source: 'ppv:s', id }));
const hockey = {
  id: 'scl-event-espn-league-hockey-nhl-401891810', title: 'Chicago Blackhawks at Ottawa Senators',
  category: 'hockey', date: Date.parse('2026-12-18T18:00:00Z'),
  teams: { home: { name: 'Ottawa Senators' }, away: { name: 'Chicago Blackhawks' } },
  sources: refs('nhl/2026-12-18/chi-ott', 'nhl/2026-12-18/chi-ott_540p'),
};
const college = {
  id: 'scl-event-espn-league-football-college-football-401874406', title: 'Cincinnati Bearcats at Alabama Crimson Tide',
  category: 'football', date: Date.parse('2026-12-18T19:30:00Z'),
  teams: { home: { name: 'Alabama Crimson Tide' }, away: { name: 'Cincinnati Bearcats' } },
  sources: refs('cfb/2026-12-18/cin-ala/skycast_540p'),
};
const nfl = {
  id: 'ppv-33730', title: 'Seattle Seahawks at Philadelphia Eagles', category: 'american-football',
  date: Date.parse('2026-12-19T22:00:00Z'), teams: null, sources: refs('nfl/2026-12-19/sea-phi'),
};
const hoops = {
  id: 'scl-event-espn-league-basketball-nba-401910133', title: 'Oklahoma City Thunder at Charlotte Hornets',
  category: 'basketball', date: Date.parse('2026-12-19T00:00:00Z'),
  teams: { home: { name: 'Charlotte Hornets' }, away: { name: 'Oklahoma City Thunder' } },
  sources: refs('nba/2026-12-18/okc-cha/away'),
};

function listing(...events: unknown[]) {
  return collector.parseListings(source, JSON.stringify(events), now).observations;
}

function response(url: string) {
  const id = decodeURIComponent(url.split('/api/stream/ppv%3As/')[1]);
  return JSON.stringify([{ id, streamNo: 1, source: 'ppv', embedUrl: `https://taifood-blog.asia/embed/${id}` }]);
}

test('LiveSportPro distinguishes college football, soccer and title-only NFL events', () => {
  const soccer = { id: 'scl-event-espn-league-soccer-ita-1-401875016', category: 'football',
    title: 'Lazio at Frosinone', date: college.date, teams: { home: { name: 'Frosinone' }, away: { name: 'Lazio' } }, sources: [] };
  const rows = listing(college, soccer, nfl, { ...nfl, id: 'ppv-33731', sources: refs('nfl/2026-12-19/chi-buf') },
    { ...hoops, category: 'hockey' });
  assert.deepEqual(rows.map(r => r.league), ['ncaaf', 'nfl']);
  assert.deepEqual(rows[0].eventRef, { provider: 'espn', league: 'ncaaf', id: '401874406' });
  assert.deepEqual(rows[1].teams?.toSorted(), ['Philadelphia Eagles', 'Seattle Seahawks']);
});

test('dated LiveSportPro feeds survive collection and playback with their original game and rendition', async () => {
  for (const [gameId, event] of [['nhl-401891810', hockey], ['ncaaf-401874406', college],
    ['401873125', nfl], ['nba-401910133', hoops]] as const) {
    const [observation] = listing(event);
    assert.ok(observation, event.title);
    const players = await collector.resolvePlayers(gameId, observation, JSON.stringify(event), signal, async url => response(url));
    assert.equal(players.length, event.sources.length, event.title);
    assert.equal(new Set(players.map(player => player.label)).size, players.length);
    let current = event;
    const provider = catalogStreamProvider(async url => new Response(
      url.pathname === '/api/matches/all' ? JSON.stringify([current]) : response(url.href),
      { headers: { 'content-type': 'application/json' } }));
    for (const { locator } of players) {
      assert.ok(locator.provider === 'catalog-stream' && durableCatalogStream(locator));
      assert.equal((await provider.link(locator, signal)).href, `https://taifood-blog.asia/embed/${locator.sourceId}`);
      for (const purpose of ['verification', 'playback'] as const) {
        const video = await provider.open(locator, signal, purpose);
        assert.equal(video.player?.url, `https://taifood-blog.asia/embed/${locator.sourceId}`);
        assert.equal(video.root, null);
        video.close();
      }
      current = { ...event, category: 'baseball' };
      await assert.rejects(provider.link(locator, signal), /changed/);
      current = event;
    }
  }
});

test('a title-only schedule stays matched while the publisher withholds player links', () => {
  const pending = { ...nfl, sources: [] };
  const rows = listing(pending, { ...pending, id: 'ppv-33731', title: 'NFL Network' },
    { ...pending, id: 'ppv-33732', title: 'Seattle Seahawks at Chicago Bulls' });
  assert.deepEqual(rows.map(row => [row.title, row.league]), [[nfl.title, 'nfl']]);
  assert.equal(collector.missingPlayerReason(rows[0], JSON.stringify(pending)), 'not-yet-published');
});

test('a catalog refresh reports only changed game details and replaces the cached selection', async () => {
  const client = createFixtureCollector();
  const parse = (rows: unknown[]) => client.parseListings(source, JSON.stringify(rows), now);
  const before = parse([{ ...hockey, sources: [] }, college]);
  assert.deepEqual(JSON.parse(await client.readHtml(before.observations[0].url, signal)).sources, []);
  const changed = parse([hockey, college]);
  assert.deepEqual(changed.changedDetails, [before.observations[0].id]);
  assert.deepEqual(JSON.parse(await client.readHtml(changed.observations[0].url, signal)).sources, hockey.sources);
  assert.equal(parse([college, hockey]).changedDetails, undefined);
  const ambiguous = parse([hockey, hockey]);
  await assert.rejects(client.readHtml(ambiguous.observations[0].url, signal), /parser-changed/);
});

test('the native worker joins a listing to a game and resolves siblings without sending source bodies through JS', async () => {
  const db = new FootballStore(':memory:');
  const native = createNativeCollector(true);
  const game = {
    id: 'nhl-401891810', league: 'nhl' as const, name: hockey.title,
    eventRef: { provider: 'espn' as const, league: 'nhl' as const, id: '401891810' },
    date: '2026-12-18T18:00Z', partitions: ['nhl'], status: 'pre' as const,
    lifecycle: 'scheduled' as const, detail: 'Scheduled', redzone: false,
    home: { ...hockey.teams.home, id: 'espn:nhl:14', short: 'Senators', abbreviation: 'OTT', color: 'dd1a32', score: '0' },
    away: { ...hockey.teams.away, id: 'espn:nhl:4', short: 'Blackhawks', abbreviation: 'CHI', color: 'e31937', score: '0' },
  };
  db.savePartition('nhl', { games: [game], at: now });
  native.enqueueFixture(JSON.stringify({ url: source.url, body: JSON.stringify([hockey]), clockMs: now }));
  for (const [index, ref] of hockey.sources.entries()) {
    const url = `https://api.kultsport.com/api/stream/ppv%3As/${encodeURIComponent(ref.id)}`;
    native.enqueueFixture(JSON.stringify({ url, body: index ? response(url) : 'malformed' }));
  }
  const pipeline = db.nativePipeline(JSON.stringify({ now, sources: [source],
    schedules: [{id: 'nhl', league: 'nhl', path: 'nhl', group: null}] }));
  const step = (input: unknown) => {
    const wire = pipeline.step(JSON.stringify(input), now);
    const { launch }: { launch: { kind: string; token: { id: number } }[] } = JSON.parse(wire);
    for (const effect of launch) {
      assert.ok(!['listing', 'detail', 'resolve'].includes(effect.kind));
      if (effect.kind === 'collect') assert.deepEqual(Object.keys(effect).sort(), ['kind', 'token']);
    }
    return launch;
  };
  try {
    pipeline.attachCollector(native);
    const pending = [...step({kind: 'start'}), ...step({kind: 'wake'})];
    for (const effect of pending) {
      if (effect.kind !== 'collect' && effect.kind !== 'flush-probes') continue;
      const result = effect.kind === 'collect' ? await pipeline.collect(effect.token.id, now) : null;
      assert.equal(result, null);
      pending.push(...step({kind: 'complete', token: effect.token, result}));
    }
    const [detail] = db.detailEvidence();
    assert.ok(detail?.outcome === 'resolved');
    assert.equal(detail.players.length, 1);
    const { locator } = detail.players[0];
    assert.ok(locator.provider === 'catalog-stream');
    assert.equal(locator.gameId, game.id);
    assert.equal(locator.sourceId, hockey.sources[1].id);
    assert.equal(JSON.parse(native.fixtureRequests()).length, 3);
  } finally {
    pipeline.step(JSON.stringify({kind: 'command', requestId: 1, value: {kind: 'stop'}}), now);
    db.close();
  }
});

test('the same host cannot substitute another date, league, team, game ID or unlisted camera', async () => {
  const [observation] = listing(hockey);
  const changed = { ...hockey, sources: refs('nhl/2026-12-19/chi-ott', 'nba/2026-12-18/chi-ott',
    'nhl/2026-12-18/chi-phi', 'nhl/2026-12-18/chi-ott/unknown') };
  for (const [gameId, detail] of [['nhl-401891810', changed], ['nhl-401891811', hockey]] as const) {
    assert.deepEqual(await collector.resolvePlayers(gameId, observation, JSON.stringify(detail), signal, async url => response(url)), []);
  }
});
