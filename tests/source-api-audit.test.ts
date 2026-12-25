import assert from 'node:assert/strict';
import test from 'node:test';
import {PartialListingReadError} from '../lib/football/domain/ports.ts';
import {createFixtureCollector, SOURCES} from '../lib/football/adapters/sources.ts';
import type {Observation} from '../lib/football/shared.ts';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import fixture from './fixtures/source-api-audit.json' with {type: 'json'};

const at = Date.parse('2026-10-26T01:20:00Z');
const signal = () => new AbortController().signal;
const source = (id: string) => {
  const found = SOURCES.find(row => row.id === id);
  assert.ok(found);
  return found;
};
const nflCatalog = 'https://nflstreams.org/wp-content/uploads/arenaflex/live-games.json';
const nflTeams = 'https://nflstreams.org/wp-content/uploads/arenaflex/teams.json?v=1792977028-6e747e8eb9';
const nflScoreboard = 'https://nflstreams.org/wp-content/uploads/arenaflex/scoreboard.json';
function enqueueNfl(collector: ReturnType<typeof createFixtureCollector>) {
  collector.enqueueFixture({url: source('nflstreams').url, body: fixture.nfl.home});
  collector.enqueueFixture({url: nflCatalog, body: JSON.stringify(fixture.nfl.catalog)});
  collector.enqueueFixture({url: nflTeams, body: JSON.stringify(fixture.nfl.teams)});
  collector.enqueueFixture({url: nflScoreboard, body: JSON.stringify(fixture.nfl.scoreboard)});
}

test('Trend48 acquires all published matches and reuses the catalog for at least sixty seconds', async () => {
  const collector = createFixtureCollector();
  const endpoint = 'https://trend8.st/api/matches/all';
  collector.enqueueFixture({url: endpoint, body: JSON.stringify(fixture.trend.catalog)});
  const body = await collector.readHtml(source('trend48').url, signal());
  const parsed = collector.parseListings(source('trend48'), body, at);
  assert.equal(parsed.outcome, 'parsed');
  const row = parsed.observations.find(row => row.url.endsWith('/m-kansas-city-chiefs-vs-seattle-seahawks-1026'));
  assert.ok(row);
  assert.equal(row.kickoff, 1792974000000);
  assert.deepEqual(row.teams, ['Kansas City Chiefs', 'Seattle Seahawks']);
  assert.ok(parsed.observations.some(row => row.kickoff !== null && row.kickoff > at));
  assert.ok(parsed.observations.every(row => row.kickoff !== 0));
  assert.equal(await collector.readHtml(source('trend48').url, signal()), body);
  assert.deepEqual(collector.fixtureRequests().map(row => row.url), [endpoint]);
  assert.deepEqual(collector.compatiblePlayers('nfl-401873022', row, fixture.trend.detail), []);
});

test('Trend48 rejects a forged watch origin, mismatched event ID and duplicate publication', () => {
  const collector = createFixtureCollector();
  const event = fixture.trend.catalog.find(row => row.id === 'm-kansas-city-chiefs-vs-seattle-seahawks-1026');
  assert.ok(event);
  for (const rows of [[{...event, watch_url: 'https://evil.example/event/' + event.id}],
    [{...event, watch_url: event.watch_url + '-other'}], [event, event]]) {
    assert.equal(collector.parseListings(source('trend48'), JSON.stringify(rows), at).outcome, 'parser-changed');
  }
});

test('Trend48 preserves valid event siblings beside the captured malformed channel ID', () => {
  const collector = createFixtureCollector();
  const game = fixture.trend.catalog.find(row => row.id === 'm-kansas-city-chiefs-vs-seattle-seahawks-1026');
  const channel = fixture.trend.catalog.find(row => row.id === '-20261101');
  assert.ok(game);
  assert.ok(channel);
  const parsed = collector.parseListings(source('trend48'), JSON.stringify([channel, game]), at);
  assert.equal(parsed.outcome, 'parsed');
  assert.deepEqual(parsed.observations.map(row => row.url), [game.watch_url]);
  assert.equal(collector.parseListings(source('trend48'), JSON.stringify([channel]), at).outcome, 'parser-changed');
});

test('Trend48 excludes every undated channel without discarding dated game siblings', () => {
  const collector = createFixtureCollector();
  const game = fixture.trend.catalog.find(row => row.id === 'm-kansas-city-chiefs-vs-seattle-seahawks-1026');
  const channels = fixture.trend.catalog.filter(row => row.date <= 0);
  assert.ok(game);
  assert.ok(channels.some(row => row.date < 0));
  const parsed = collector.parseListings(source('trend48'), JSON.stringify([game, ...channels]), at);
  assert.equal(parsed.outcome, 'parsed');
  assert.deepEqual(parsed.observations.map(row => row.url), [game.watch_url]);
  assert.equal(collector.parseListings(source('trend48'), JSON.stringify(channels), at).outcome, 'empty');
});

test('Trend48 retains upstream failures and enforces its minimum request cadence after a failure', async () => {
  const collector = createFixtureCollector();
  collector.enqueueFixture({url: 'https://trend8.st/api/matches/all', status: 503, headers: {'retry-after': '90'}});
  for (let index = 0; index < 2; index++) {
    await assert.rejects(collector.readHtml(source('trend48').url, signal()), /http-503/);
  }
  assert.equal(collector.fixtureRequests().length, 1);
});

test('NFLStreams consumes declared catalogs and cached exact links with ESPN and scoreboard ownership', async () => {
  const collector = createFixtureCollector();
  enqueueNfl(collector);
  const body = await collector.readHtml(source('nflstreams').url, signal());
  const parsed = collector.parseListings(source('nflstreams'), body, at);
  assert.equal(parsed.outcome, 'parsed');
  assert.equal(parsed.observations.length, 12);
  const row = parsed.observations.find(row => row.url === 'https://nflstreams.org/teams/seattle-seahawks-live/');
  assert.ok(row);
  assert.deepEqual(row.eventRef, {provider: 'espn', league: 'nfl', id: '401873022'});
  assert.equal(row.kickoff, Date.parse('2026-10-26T00:20Z'));
  const before = collector.fixtureRequests().length;
  const detail = await collector.readHtml(row.url, signal());
  const players = collector.compatiblePlayers('nfl-401873022', row, detail);
  assert.equal(players.length, 6);
  assert.deepEqual(players.map(player => player.locator), fixture.nfl.catalog.live_games.at(-1)?.links.map(link =>
    ({provider: 'event-page', gameId: 'nfl-401873022', eventUrl: row.url, serverUrl: link.url})));
  assert.equal(collector.fixtureRequests().length, before);
  assert.equal(collector.compatiblePlayers('401873022', row, detail).length, 6);
  assert.deepEqual(collector.compatiblePlayers('nfl-401873023', row, detail), []);
  assert.deepEqual(collector.compatiblePlayers('nfl-401873022', {...row, kickoff: at}, detail), []);
  assert.deepEqual(collector.compatiblePlayers('nfl-401873022', {...row, teams: ['Seattle Seahawks', 'Dallas Cowboys']}, detail), []);
  assert.deepEqual(collector.fixtureRequests().map(row => row.url).sort(),
    [source('nflstreams').url, nflCatalog, nflTeams, nflScoreboard].sort());
});

test('NFLStreams follows the moved feed, joins repeated team cards once and excludes channel listings', async () => {
  const collector = createFixtureCollector();
  const nfl = source('nflstreams');
  assert.equal(nfl.url, 'https://go2watch.st/nfl/');
  const team = '<a class="single_club_item" href="/teams/seattle-seahawks-live-stream-online"><div class="club_title">Seattle Seahawks</div></a>';
  collector.enqueueFixture({url: nfl.url, body: team.repeat(2) +
    '<script>window.arenaflex={scoreboardUrl:"/api/scoreboard/nfl"};window.arenaflexOverlay={feed:"/api/live/nfl"}</script>'});
  const game = fixture.nfl.catalog.live_games.at(-1);
  assert.ok(game);
  const live = {live_games: [{...game, links: game.links.map(link => ({URL: link.url}))}], channels: [{links: game.links}]};
  collector.enqueueFixture({url: 'https://go2watch.st/api/live/nfl', body: JSON.stringify(live)});
  collector.enqueueFixture({url: 'https://go2watch.st/api/scoreboard/nfl', body: JSON.stringify(fixture.nfl.scoreboard)});
  const body = await collector.readHtml(nfl.url, signal());
  const rows = collector.parseListings(nfl, body, at).observations;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].url, 'https://go2watch.st/teams/seattle-seahawks-live-stream-online');
  assert.deepEqual(rows[0].eventRef, {provider: 'espn', league: 'nfl', id: game.espn_id});
  const detail = await collector.readHtml(rows[0].url, signal());
  assert.equal(collector.compatiblePlayers('nfl-401873022', rows[0], detail).length, game.links.length);
  assert.deepEqual(collector.compatiblePlayers('nfl-401873023', rows[0], detail), []);
  assert.equal(collector.fixtureRequests().length, 3);
});

test('NFLStreams does not guess a team URL or admit generic channels', () => {
  const collector = createFixtureCollector();
  const body = JSON.stringify({kind: 'nflstreams-api', catalog: fixture.nfl.catalog,
    teams: fixture.nfl.teams.filter(row => row.n !== 'Seattle Seahawks'), scoreboard: fixture.nfl.scoreboard});
  const parsed = collector.parseListings(source('nflstreams'), body, at);
  assert.equal(parsed.outcome, 'parsed');
  assert.ok(parsed.observations.every(row => !row.url.includes('seattle-seahawks')));
  assert.ok(parsed.observations.every(row => row.title.includes(' vs ')));
});

test('NFLStreams keeps every valid game and feed when one published link is unusable', async () => {
  for (const invalid of ['', 'https://example.com/player', fixture.nfl.catalog.live_games[0].links[0].url + '&other=1']) {
    const collector = createFixtureCollector();
    const first = fixture.nfl.catalog.live_games[0];
    const catalog = {...fixture.nfl.catalog, live_games: [
      {...first, links: [...first.links, {name: '', url: invalid}]}, ...fixture.nfl.catalog.live_games.slice(1),
    ]};
    const parsed = collector.parseListings(source('nflstreams'),
      JSON.stringify({kind: 'nflstreams-api', catalog, teams: fixture.nfl.teams, scoreboard: fixture.nfl.scoreboard}), at);
    assert.equal(parsed.outcome, 'parsed');
    assert.equal(parsed.observations.length, fixture.nfl.catalog.live_games.length);
    const row = parsed.observations.find(row => row.eventRef?.id === first.espn_id);
    assert.ok(row);
    const detail = await collector.readHtml(row.url, signal());
    assert.equal(collector.compatiblePlayers(first.espn_id, row, detail).length, first.links.length);
  }
});

for (const capture of fixture.schedules) {
  test(`${capture.name} reads its declared schedule once and joins published provider IDs`, async () => {
    const collector = createFixtureCollector();
    const registered = source(capture.sourceId);
    const endpoint = new URL('/schedule/' + capture.contract.declaration.scheduleData + '/', registered.url).href;
    collector.enqueueFixture({url: registered.url, body: capture.listing});
    collector.enqueueFixture({url: endpoint, method: 'POST', requestBody: '', body: JSON.stringify(capture.api)});
    const body = await collector.readHtml(registered.url, signal());
    const parsed = collector.parseListings(registered, body, at);
    assert.equal(parsed.outcome, 'parsed');
    const row = parsed.observations.find(row => row.url === capture.contract.positive.eventUrl
      && row.kickoff === capture.contract.positive.playerKickoff);
    assert.ok(row);
    collector.enqueueFixture({url: row.url, body: capture.detail});
    const detail = await collector.readHtml(row.url, signal());
    const players = collector.compatiblePlayers('event', row, detail);
    assert.ok(players.some(player => player.locator.provider === 'event-page'
      && player.locator.serverUrl === capture.contract.positive.playerUrl));
    assert.ok(players.every(player => player.locator.provider !== 'event-page'
      || !player.locator.serverUrl.includes(capture.contract.negative.unrelatedSlug)));
    assert.equal(collector.fixtureRequests().filter(row => row.url === endpoint).length, 1);
    assert.ok(row.kickoff !== null);
    assert.deepEqual(collector.compatiblePlayers('event', {...row, kickoff: row.kickoff + 86_400_000}, detail), []);
    if (capture.name === 'mlbbox') {
      const siblings = parsed.observations.filter(candidate => candidate.url === row.url);
      assert.equal(siblings.length, 2);
      assert.equal(new Set(siblings.map(row => row.id)).size, 2);
      const later = siblings.find(candidate => candidate.kickoff === Date.parse('2026-10-28T00:00Z'));
      assert.ok(later);
      assert.deepEqual(collector.compatiblePlayers('another-event', later, detail), []);
    }
  });

  test(`${capture.name} rejects HTTP 200 without useful schedule data`, async () => {
    const collector = createFixtureCollector();
    const registered = source(capture.sourceId);
    collector.enqueueFixture({url: registered.url, body: capture.listing});
    collector.enqueueFixture({url: new URL('/schedule/' + capture.contract.declaration.scheduleData + '/', registered.url).href,
      method: 'POST', requestBody: '', body: '{}'});
    await assert.rejects(collector.readHtml(registered.url, signal()), /parser-changed/);
  });

  test(`${capture.name} rejects an API provider ID that publishes another event slug`, () => {
    const collector = createFixtureCollector();
    const schedule = {...capture.api, slugs: {...capture.api.slugs,
      [capture.contract.positive.providerEventId]: capture.contract.negative.unrelatedSlug}};
    const parsed = collector.parseListings(source(capture.sourceId),
      JSON.stringify({kind: 'schedule-api', listingHtml: capture.listing, schedule}), at);
    assert.ok(parsed.observations.every(row => row.url !== capture.contract.positive.eventUrl
      || row.kickoff !== capture.contract.positive.playerKickoff));
  });
}

test('LiveTV fetches its declared HTML form fragment and checks exact canonical alias ownership', async () => {
  const collector = createFixtureCollector();
  const url = 'https://livetv.sx/enx/eventinfo/572367416_sietl_sihoks_kanzas_siti_chifs/';
  collector.enqueueFixture({url, body: fixture.livetv.detail});
  collector.enqueueFixture({url: 'https://livetv.sx/ajax/renewlinks.php', method: 'POST',
    requestBody: 'eid=572367416&lng=en', body: fixture.livetv.feed});
  const body = await collector.readHtml(url, signal());
  assert.ok(body.includes('3080345'));
  assert.deepEqual(collector.fixtureRequests().map(row => ({method: row.method, url: row.url, body: row.body})), [
    {method: 'GET', url, body: null},
    {method: 'POST', url: 'https://livetv.sx/ajax/renewlinks.php', body: 'eid=572367416&lng=en'},
  ]);
  const row: Observation = {id: 'livetv:572367416', sourceId: 'livetv', url,
    title: 'Seattle Seahawks vs Kansas City Chiefs', teams: ['Seattle Seahawks', 'Kansas City Chiefs'],
    league: 'nfl', kickoff: 1792974000000, rawTime: '', observedAt: at, parserVersion: 2};
  assert.ok(collector.compatiblePlayers('nfl-401873022', row, body).length > 0);
  const shortRow = {...row, url: 'https://livetv.sx/enx/eventinfo/572367416__/', kickoff: null};
  const enriched = collector.enrichObservation(shortRow, body);
  assert.equal(enriched.kickoff, row.kickoff);
  assert.ok(collector.compatiblePlayers('nfl-401873022', enriched, body).length > 0);
  for (const html of [fixture.livetv.detail.replaceAll('https://livetv907.me/enx/', 'https://livetv999.me/enx/'),
    fixture.livetv.detail.replaceAll('572367416_sietl', '572367417_sietl')]) {
    assert.deepEqual(collector.compatiblePlayers('nfl-401873022', row,
      JSON.stringify({kind: 'livetv-api-detail', html, feed: fixture.livetv.feed})), []);
  }
});

test('SportsBite combines a nonempty match list and the board and caches both player catalogs', async () => {
  const collector = createFixtureCollector();
  const registered = source('sportsbite');
  const endpoint = 'https://sportsbite.org/api/forestgump/matches';
  assert.ok(fixture.sportsbite.declaration.includes('/api/forestgump/matches'));
  assert.equal(registered.url, endpoint);
  collector.enqueueFixture({url: endpoint, body: JSON.stringify(fixture.sportsbite.catalog)});
  const board = 'https://sportsbite.org/api/board/streams';
  const player = 'https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27';
  const game = {
    id: 33945, name: 'Chicago Blackhawks vs. Ottawa Senators', tag: 'NHL',
    uri_name: 'nhl/2026-10-26/chi-ott', starts_at: at / 1000 + 3600, iframe: player, substreams: [],
  };
  collector.enqueueFixture({url: board, body: JSON.stringify({
    success: true, timestamp: at / 1000, streams: [{ category: 'Ice Hockey', streams: [game] }],
  })});
  const body = await collector.readHtml(registered.url, signal());
  const parsed = collector.parseListings(registered, body, at);
  assert.equal(parsed.outcome, 'parsed');
  assert.equal(fixture.sportsbite.catalog.days.reduce((total, day) => total + day.events.length, 0), 17);
  const row = parsed.observations.find(row => row.title.includes('Chiefs'));
  assert.ok(row);
  const detail = await collector.readHtml(row.url, signal());
  const players = await collector.resolvePlayers('401873022', row, detail, signal());
  assert.ok(players.length > 0);
  assert.deepEqual(await collector.resolvePlayers('401873022', {...row, kickoff: at}, detail, signal()), []);
  const hockey = parsed.observations.find(row => row.url === 'https://sportsbite.org/watch/ppv-33945');
  assert.ok(hockey);
  const hockeyDetail = await collector.readHtml(hockey.url, signal());
  const hockeyFeeds = await collector.resolvePlayers('nhl-401891810', hockey, hockeyDetail, signal());
  assert.deepEqual(hockeyFeeds.map(feed => feed.locator), [
    { provider: 'event-page', gameId: 'nhl-401891810', eventUrl: hockey.url, serverUrl: player },
  ]);
  const requests = collector.fixtureRequests();
  assert.deepEqual(requests.map(row => row.url).sort(), [board, endpoint]);
  assert.ok(requests.every(row => row.accept === 'application/json'));
});

test('SportsBite preserves published matches and retry timing when the supplemental board fails', async () => {
  const collector = createFixtureCollector();
  const registered = source('sportsbite');
  collector.enqueueFixture({url: registered.url, body: JSON.stringify(fixture.sportsbite.catalog)});
  collector.enqueueFixture({url: 'https://sportsbite.org/api/board/streams', status: 429, headers: {'retry-after': '90'}});
  await assert.rejects(collector.readHtml(registered.url, signal()), error => {
    assert.ok(error instanceof PartialListingReadError);
    assert.equal(error.retryAfterMs, 90_000);
    const parsed = collector.parseListings(registered, error.html, at);
    assert.ok(parsed.observations.some(row => row.title.includes('Chiefs')));
    return true;
  });
});

test('SportsBite uses its dated board when the primary catalog is empty and ignores placeholder frames', async () => {
  const collector = createFixtureCollector();
  const registered = source('sportsbite');
  const board = 'https://sportsbite.org/api/board/streams';
  const at = Date.parse('2026-12-18T13:19:00Z');
  const event = {
    id: 33945, name: 'Chicago Blackhawks vs. Ottawa Senators', tag: 'NHL',
    uri_name: 'nhl/2026-12-18/chi-ott', starts_at: 1797616800, ends_at: 1797627600,
    iframe: '/', substreams: [{ id: 1033945, iframe: '/' }],
  };
  const catalog = { success: true, timestamp: at / 1000, streams: [{ category: 'Ice Hockey', streams: [event] }] };
  collector.enqueueFixture({ url: registered.url, body: JSON.stringify({ days: [], scraped_at: new Date(at).toISOString() }) });
  collector.enqueueFixture({ url: board, body: JSON.stringify(catalog) });
  const body = await collector.readHtml(registered.url, signal());
  const { observations } = collector.parseListings(registered, body, at);
  assert.equal(observations.length, 1);
  const [row] = observations;
  assert.deepEqual([row.league, row.teams, row.kickoff, row.endsAt, row.url], [
    'nhl', ['Chicago Blackhawks', 'Ottawa Senators'], 1797616800000, 1797627600000,
    'https://sportsbite.org/watch/ppv-33945',
  ]);
  const detail = await collector.readHtml(row.url, signal());
  assert.deepEqual(await collector.resolvePlayers('nhl-401891810', row, detail, signal()), []);
  assert.equal(collector.missingPlayerReason(row, detail), 'not-yet-published');
  assert.deepEqual(collector.fixtureRequests().map(request => request.url).sort(), [board, registered.url]);
  assert.equal(collector.parseListings(registered, body, at + 30 * 60_000).outcome, 'parser-changed');
  assert.equal(collector.parseListings(registered, JSON.stringify({ ...catalog, timestamp: undefined }), at).outcome, 'parser-changed');
});

test('SportsBite binds published board players to the selected game and rejects conflicting identities', async () => {
  const collector = createFixtureCollector();
  const registered = source('sportsbite');
  const at = Date.parse('2026-12-18T13:19:00Z');
  const player = 'https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27';
  const game = {
    id: 33945, name: 'Chicago Blackhawks vs. Ottawa Senators', tag: 'NHL',
    uri_name: 'nhl/2026-12-18/chi-ott', starts_at: 1797616800, iframe: player,
    substreams: [{ id: 1033945, iframe: 'https://example.org/other' }],
  };
  const board = (streams: typeof game[]) => JSON.stringify({
    success: true, timestamp: at / 1000, streams: [{ category: 'Ice Hockey', streams }],
  });
  const [row] = collector.parseListings(registered, board([game]), at).observations;
  assert.ok(row);
  const detail = await collector.readHtml(row.url, signal());
  const players = await collector.resolvePlayers('nhl-401891810', row, detail, signal());
  assert.deepEqual(players.map(({locator}) => locator), [
    { provider: 'event-page', gameId: 'nhl-401891810', eventUrl: row.url, serverUrl: player },
  ]);
  assert.deepEqual(await collector.resolvePlayers('nhl-401891810', { ...row, kickoff: at }, detail, signal()), []);
  const conflict = board([game, { ...game, starts_at: game.starts_at + 3600 }]);
  assert.equal(collector.parseListings(registered, conflict, at).outcome, 'parser-changed');
});

test('MLBBox inventory preserves two provider IDs published at one URL on different dates', () => {
  const at = Date.parse('2026-10-27T01:20Z');
  const capture = fixture.schedules.find(row => row.name === 'mlbbox');
  assert.ok(capture);
  const observations: Observation[] = [
    ['40813272', '2026-10-27T00:00Z'], ['2607256418', '2026-10-28T00:00Z'],
  ].map(([id, date]) => ({id: `mlbbox-mlb:${id}`, sourceId: 'mlbbox-mlb', url: capture.contract.positive.eventUrl,
    title: 'Tampa Bay Rays vs Milwaukee Brewers', teams: ['Tampa Bay Rays', 'Milwaukee Brewers'],
    league: 'mlb', kickoff: Date.parse(date), rawTime: date, observedAt: at, parserVersion: 3}));
  const snapshot = sourceInventory({at, revision: 1, lastDiscoveryAt: at, browserCollectorsAvailable: false,
    sources: [source('mlbbox-mlb')], observations: [...observations, observations[0]], games: [], candidates: new Map(), attempts: {},
    sportsurgeCatalog: {current: null, lastComplete: null, previous: null},
    streameastCatalog: {current: null, lastComplete: null, previous: null}});
  const collected = snapshot.sources.find(row => row.id === 'mlbbox-mlb');
  assert.ok(collected);
  assert.equal(collected.links.length, 2);
  assert.deepEqual(collected.links.map(row => row.observationId), observations.map(row => row.id));
  const legacy = sourceInventory({at, revision: 1, lastDiscoveryAt: at, browserCollectorsAvailable: false,
    sources: [source('mlbbox-mlb')], observations: observations.map(row => ({...row, id: 'legacy:' + row.id})),
    games: [], candidates: new Map(), attempts: {},
    sportsurgeCatalog: {current: null, lastComplete: null, previous: null},
    streameastCatalog: {current: null, lastComplete: null, previous: null}});
  assert.equal(legacy.sources[0].links.length, 1);
});
