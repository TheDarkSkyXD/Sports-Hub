import assert from 'node:assert/strict';
import test from 'node:test';
import {nativePlayback} from '../native/collector/bridge.cjs';
import {createFixtureCollector, SOURCES} from '../lib/football/adapters/sources.ts';
import {createFixtureSchedule, SCHEDULES} from '../lib/football/adapters/schedule.ts';
import {matchObservation} from '../lib/football/domain/matching.ts';
import {catalogStreamProvider, durableCatalogStream} from '../lib/playback/providers/catalog-stream.ts';

const at = Date.parse('2026-12-18T18:30:00Z');
const signal = new AbortController().signal;
const hockeyId = 'nhl-401891810';
const rocky = {
  id: 4078, title: 'Ottawa Senators - Chicago Blackhawks', league: 'NHL', sport: 'ICE HOCKEY',
  start_timestamp: 1797616800, start_utc: '2026-12-18T18:00:00+00:00', hd: 239,
  sources: [
    {source: 'Alpha', embed_url: 'https://rockyvideo.st/embed/alpha.php?id=4078', external_embed_allowed: true},
    {source: 'Charlie', embed_url: 'https://rockyvideo.st/fetch/rocky.php?hd=239', external_embed_allowed: true},
    {source: 'Echo', embed_url: 'https://rockyvideo.st/embed/echo.php?id=4078', external_embed_allowed: true},
  ],
};
const free = {
  id: 'chicago-blackhawks-vs-ottawa-senators', name: 'Chicago Blackhawks vs Ottawa Senators',
  stream_key: 'chicago-blackhawks-vs-ottawa-senators', league: 'NHL', category: 'hockey', match_timestamp: 1797616800,
  team1: {name: 'Chicago Blackhawks'}, team2: {name: 'Ottawa Senators'},
  iframe: 'https://strmfree.st/embed/hockey/chicago-blackhawks-vs-ottawa-senators1080p',
  additional_sources: [],
};
const college = {
  id: 'cincinnati-bearcats-vs-alabama-crimson-tide', name: 'Cincinnati Bearcats vs Alabama Crimson Tide',
  stream_key: 'cincinnati-bearcats-vs-alabama-crimson-tide', league: 'NCAAF', category: 'football', match_timestamp: 1797622200,
  team1: {name: 'Cincinnati Bearcats'}, team2: {name: 'Alabama Crimson Tide'},
  iframe: 'https://strmfree.st/embed/football/cincinnati-bearcats-vs-alabama-crimson-tide1080p',
  additional_sources: [],
};
const rockyBody = (...events: unknown[]) => JSON.stringify({success: true, count: events.length, events});
const freeBody = (...streams: unknown[]) => JSON.stringify({count: streams.length, streams});

test('the isolated player recognizes publisher embeds without treating watch pages as players', () => {
  const runtime = nativePlayback();
  for (const url of [...rocky.sources.map(r => r.embed_url), 'https://rockyvideo.st/embed/delta.php?id=4100',
    free.iframe, free.iframe + '2', free.iframe.replace('1080p', '540p'), college.iframe]) {
    assert.equal(runtime.isPlayerDocument(url), true, url);
    for (const invalid of [url + '&next=other', url.replace('.st/', '.st.example/'), url + '#other']) {
      assert.equal(runtime.isPlayerDocument(invalid), false, invalid);
    }
  }
  for (const invalid of ['https://rockyvideo.st/embed/alpha.php?id=0', 'https://rockyvideo.st/embed/alpha.php?hd=239',
    'https://rockyvideo.st/fetch/rocky.php?hd=239&hd=276', free.iframe.replace('/hockey/', '/other/'),
    'https://strmfree.pk/player/hockey/chicago-blackhawks-vs-ottawa-senators']) {
    assert.equal(runtime.isPlayerDocument(invalid), false, invalid);
  }
});

function source(id: string) {
  const row = SOURCES.find(s => s.id === id);
  assert.ok(row, id);
  return row;
}

function playback(endpoint: string, body: string) {
  return catalogStreamProvider(async url => {
    assert.equal(url.href, endpoint);
    return new Response(body, {headers: {'content-type': 'application/json'}});
  });
}

test('RockyVideo validates the published event, channel and external embed before each selection', async () => {
  const catalog = source('rockyvideo');
  const collector = createFixtureCollector();
  const body = rockyBody(rocky);
  const [game] = collector.parseListings(catalog, body, at).observations;
  assert.equal(game.url, 'https://rockyvideo.st/watch/4078/ottawa-senators-vs-chicago-blackhawks/');
  assert.deepEqual(game.teams, ['Ottawa Senators', 'Chicago Blackhawks']);
  assert.equal(game.kickoff, 1797616800000);
  const detail = await collector.readHtml(game.url, signal);
  const players = await collector.resolvePlayers(hockeyId, game, detail, signal);
  assert.equal(players.length, 3);
  assert.equal(new Set(players.map(p => p.id)).size, 3);
  const page = playback(catalog.url, body);
  for (const [index, {locator}] of players.entries()) {
    assert.ok(locator.provider === 'catalog-stream' && durableCatalogStream(locator));
    assert.equal((await page.link(locator, signal)).href, rocky.sources[index].embed_url);
    const changed = rockyBody({...rocky, sources: rocky.sources.filter((_, i) => i !== index)});
    await assert.rejects(playback(catalog.url, changed).link(locator, signal), /changed/);
  }
  assert.deepEqual(collector.fixtureRequests(), []);
  assert.deepEqual(collector.compatiblePlayers(hockeyId, {...game, kickoff: at}, detail), []);
  const bad = {...rocky, sources: [
    {...rocky.sources[0], external_embed_allowed: false},
    {...rocky.sources[1], embed_url: 'https://rockyvideo.st/fetch/rocky.php?hd=276'},
    {...rocky.sources[2], embed_url: 'https://rockyvideo.st/embed/echo.php?id=4085'},
  ]};
  collector.parseListings(catalog, rockyBody(bad), at + 1);
  assert.deepEqual(collector.compatiblePlayers(hockeyId, game, await collector.readHtml(game.url, signal)), []);
});

test('StreamFree obtains two games in one read, preserves only live alternates and rejects rematches', async () => {
  const catalog = source('streamfree');
  const collector = createFixtureCollector();
  const body = freeBody(free, college, {name: 'RedZone', league: 'NFL', category: 'football', stream_key: 'redzone'});
  collector.enqueueFixture({url: catalog.url, body});
  const [game, cfb] = collector.parseListings(catalog, await collector.readHtml(catalog.url, signal), at).observations;
  assert.equal(game.url, 'https://strmfree.pk/player/hockey/chicago-blackhawks-vs-ottawa-senators');
  assert.deepEqual([game.league, cfb.league, cfb.kickoff], ['nhl', 'ncaaf', 1797622200000]);
  for (const [row, id, target] of [[game, hockeyId, free.iframe], [cfb, 'ncaaf-401874406', college.iframe]] as const) {
    const detail = await collector.readHtml(row.url, signal);
    const [player] = await collector.resolvePlayers(id, row, detail, signal);
    const locator = player.locator;
    assert.ok(locator.provider === 'catalog-stream' && durableCatalogStream(locator));
    assert.equal((await playback(catalog.url, body).link(locator, signal)).href, target);
    const rematch = freeBody(...[free, college].map(r => ({...r, match_timestamp: r.match_timestamp + 86400})));
    await assert.rejects(playback(catalog.url, rematch).link(locator, signal), /changed/);
  }
  assert.deepEqual(collector.fixtureRequests().map(r => r.url), [catalog.url]);
  const changed = freeBody({...free, additional_sources: [
    {live: true, quality: 'SD', url: free.iframe.replace('1080p', '540p2')},
    {live: false, quality: 'FHD', url: free.iframe + '3'},
    {live: true, quality: 'FHD', url: college.iframe},
  ]}, college);
  assert.deepEqual(collector.parseListings(catalog, changed, at + 1).changedDetails, [game.id]);
  const players = collector.compatiblePlayers(hockeyId, game, await collector.readHtml(game.url, signal));
  assert.equal(players.length, 2);
  assert.equal(new Set(players.map(p => p.label)).size, 2);
});

for (const [name, body, expected] of [
  ['streamfree', freeBody(free), [free.iframe]],
  ['rockyvideo', rockyBody(rocky), rocky.sources.map(entry => entry.embed_url)],
] as const) test(`${name} sends the current published players straight to isolated decoding`, async () => {
  const catalog = source(name);
  const collector = createFixtureCollector();
  const [row] = collector.parseListings(catalog, body, at).observations;
  const players = collector.compatiblePlayers(hockeyId, row, await collector.readHtml(row.url, signal));
  assert.equal(players.length, expected.length);
  const provider = catalogStreamProvider(async url => {
    assert.equal(url.href, catalog.url);
    return new Response(body, {headers: {'content-type': 'application/json'}});
  }, async () => assert.fail('the API already supplied the player document'));
  for (const [index, {locator}] of players.entries()) {
    assert.ok(locator.provider === 'catalog-stream');
    for (const purpose of ['probe', 'playback'] as const) {
      const result = await provider.open(locator, signal, purpose);
      assert.equal(result.root, null);
      assert.deepEqual(result.player, {url: expected[index], referer: catalog.url});
      assert.equal(nativePlayback().isPlayerDocument(result.player.url), true);
      result.close();
    }
    const changed = name === 'streamfree' ? freeBody({...free, iframe: college.iframe}) : rockyBody({...rocky, sources: []});
    await assert.rejects(playback(catalog.url, changed).open(locator, signal), /changed/);
  }
});

test('RockyVideo follows the single published Charlie channel and retains the selected player', async () => {
  const catalog = source('rockyvideo');
  const collector = createFixtureCollector();
  const body = rockyBody(rocky);
  const [game] = collector.parseListings(catalog, body, at).observations;
  const players = collector.compatiblePlayers(hockeyId, game, await collector.readHtml(game.url, signal));
  const locator = players[1].locator;
  assert.ok(locator.provider === 'catalog-stream' && locator.sourceName === 'Charlie');
  const wrapper = rocky.sources[1].embed_url;
  const channel = 'streamedevent5';
  const frame = 'https://luvas.click/rocky/clappr.php?stream=' + channel;
  const expires = Math.floor(Date.now()/1000) + 600;
  const query = '?st=' + 'a'.repeat(22) + '&e=' + expires;
  const url = 'https://edge3.candyshop.st/live3/' + channel + '/index.m3u8' + query;
  const published = {channel, expires, urls:[url]};
  const iframe = '<iframe src="' + frame + '"></iframe>';
  let page = iframe;
  let config = published;
  const requests: string[] = [];
  const html = (text: string) => new Response(text, {headers:{'content-type':'text/html; charset=UTF-8'}});
  const adapter = catalogStreamProvider(async (target, _signal, headers) => {
    requests.push(target.href);
    if (target.href === catalog.url) return Response.json(JSON.parse(body));
    if (target.href === wrapper) return html(page);
    if (target.href === frame) return html('<script>const CONFIG=' + JSON.stringify(config) + ';</script>');
    assert.equal(target.href, url);
    assert.equal(headers.get('Referer'), frame);
    assert.equal(headers.get('Origin'), new URL(frame).origin);
    return new Response('#EXTM3U\n', {headers:{'content-type':'application/vnd.apple.mpegurl'}});
  }, async () => assert.fail('Charlie already selected its own player'));
  for (const purpose of ['verification', 'playback'] as const) {
    const video = await adapter.open(locator, signal, purpose);
    assert.deepEqual(video.player, {url:wrapper, referer:catalog.url});
    assert.equal(video.root?.kind, 'playlist');
    assert.equal(video.root.playerUsesSameStream, true);
    assert.equal(video.root.identity, url);
    assert.ok(video.root.resolve('143926.js' + query, 'media'));
    assert.equal(video.root.resolve('../another/143926.js' + query, 'media'), null);
    assert.equal(video.root.resolve('143926.js' + query + '&e=1', 'media'), null);
    const playlist = await video.root.read({signal});
    await playlist.body?.cancel();
    assert.deepEqual(requests.splice(0), [catalog.url, wrapper, frame, url]);
    video.close();
  }
  for (const invalid of [
    {...published, channel:'another'},
    {...published, expires:1},
    {...published, urls:[url.replace('edge3.', 'unlisted.')]},
    {...published, urls:[url.replace(channel, 'another')]},
    {...published, urls:[url.replace(query, '')]},
    {...published, urls:[url.replace(String(expires), String(expires+1))]},
  ]) {
    config = invalid;
    const fallback = await adapter.open(locator, signal, 'verification');
    assert.equal(fallback.root, null);
    assert.equal(fallback.player.url, wrapper);
    fallback.close();
  }
  config = published;
  for (page of [iframe + iframe, iframe.replace('luvas.click', 'luvas.click.example')]) {
    requests.length = 0;
    const fallback = await adapter.open(locator, signal, 'verification');
    assert.equal(fallback.root, null);
    assert.equal(fallback.player.url, wrapper);
    assert.deepEqual(requests, [wrapper]);
    fallback.close();
  }
});

test('StreamFree verification resolves only the selected live variant and retains its player', async () => {
  const catalog = source('streamfree');
  const collector = createFixtureCollector();
  const body = freeBody(free);
  const [game] = collector.parseListings(catalog, body, at).observations;
  const [{locator}] = collector.compatiblePlayers(hockeyId, game, await collector.readHtml(game.url, signal));
  assert.ok(locator.provider === 'catalog-stream');
  const key = free.stream_key;
  const variant = key + '1080p';
  const api = 'https://strmfree.st/get-stream-key/' + key;
  const published = {_e: Math.floor(Date.now()/1000) + 600, _t: 'a'.repeat(22), _ta: 'b'.repeat(22), _s: 'c'.repeat(22), _sa: 'd'.repeat(22)};
  const page = (name: string, expires = published._e) => `<script>
    const STREAM_KEY = '${key}';
    const SOURCE_SUFFIX = '';
    const QUALITY = '1080p';
    const _0x = ${JSON.stringify({[name]: {...published, _e: expires}})};
  </script>`;
  const route = {stream_key: key, is_external: false, server_name: 'externalcdn'};
  const ts = Buffer.alloc(3 * 188);
  for (let i = 0; i < ts.length; i += 188) ts[i] = 0x47;
  const header = Buffer.alloc(20);
  header.write('RIFF');
  header.writeUInt32LE(12 + ts.length, 4);
  header.write('WEBPEXIF', 8);
  header.writeUInt32LE(ts.length, 16);
  let metadata = route;
  let html = page(variant);
  let mime = 'text/html; charset=UTF-8';
  const requests: string[] = [];
  const adapter = catalogStreamProvider(async url => {
    requests.push(url.href);
    if (url.href === catalog.url) return new Response(body, {headers:{'content-type':'application/json'}});
    if (url.href === api) return Response.json(metadata);
    if (url.href === free.iframe) return new Response(html, {headers:{'content-type':mime}});
    if (url.pathname.endsWith('/part')) return new Response(Buffer.concat([header, ts]), {headers:{'content-type':'image/webp'}});
    return new Response('#EXTM3U\n', {headers:{'content-type':'application/vnd.apple.mpegurl'}});
  }, async () => assert.fail('a selected embed does not need observer capture'));
  const open = () => adapter.open(locator, signal, 'verification');
  const current = await open();
  assert.equal(current.root?.kind, 'playlist');
  assert.deepEqual(current.player, {url: free.iframe, referer: catalog.url});
  assert.deepEqual(requests.slice(1).sort(), [api, free.iframe].sort());
  await current.root.read({signal});
  const media = new URL(requests.at(-1)!);
  assert.equal(media.origin + media.pathname, 'https://strmfree.st/live-externalcdn/' + variant + '/index.m3u8');
  assert.deepEqual(Object.fromEntries(media.searchParams), {...published, _e: String(published._e)});
  const part = current.root.resolve('part', 'media');
  assert.ok(part);
  const result = await part.read({signal});
  assert.equal(result.contentType, 'video/mp2t');
  assert.deepEqual(Buffer.from(await new Response(result.body).arrayBuffer()), ts);
  current.close();
  mime = 'text/plain';
  const changed = await open();
  assert.equal(changed.root, null);
  assert.equal(changed.player.url, free.iframe);
  changed.close();
  mime = 'text/html';
  for (const [reply, document] of [
    [{...route, stream_key: college.stream_key}, page(variant)],
    [{...route, is_external: true}, page(variant)],
    [route, page(key + '540p2')],
    [route, page(variant, 1)],
    [route, page(variant) + page(variant)],
  ] as const) {
    metadata = reply;
    html = document;
    const fallback = await open();
    assert.equal(fallback.root, null);
    assert.equal(fallback.player.url, free.iframe);
    fallback.close();
  }
});

test('a malformed event cannot hide another game or disambiguate a duplicate event ID', async () => {
  for (const [name, item, broken, encode] of [
    ['rockyvideo', rocky, {id: rocky.id}, rockyBody],
    ['streamfree', free, {id: free.id, stream_key: free.stream_key, category: free.category}, freeBody],
  ] as const) {
    const catalog = source(name);
    const collector = createFixtureCollector();
    const invalid = {unrelated: null};
    const body = encode(invalid, item);
    const {observations, outcome} = collector.parseListings(catalog, body, at);
    assert.equal(outcome, 'parsed', name);
    assert.equal(observations.length, 1);
    const [row] = observations;
    const [{locator}] = collector.compatiblePlayers(hockeyId, row, await collector.readHtml(row.url, signal));
    assert.ok(locator.provider === 'catalog-stream');
    assert.equal((await playback(catalog.url, body).link(locator, signal)).href, locator.sourceId);
    assert.equal(collector.parseListings(catalog, encode(invalid), at + 1).outcome, 'parser-changed');
    const duplicate = encode(item, broken);
    assert.equal(collector.parseListings(catalog, duplicate, at + 2).observations.length, 0);
    await assert.rejects(playback(catalog.url, duplicate).link(locator, signal), /changed/);
  }
});

test('StreamFree rejects keys that describe a different matchup even when the iframe matches the key', () => {
  const catalog = source('streamfree');
  for (const changed of [
    {...free, id: college.id},
    {...free, id: college.id, stream_key: college.stream_key, iframe: college.iframe.replace('/football/', '/hockey/')},
  ]) {
    const {observations} = createFixtureCollector().parseListings(catalog, freeBody(changed, college), at);
    assert.deepEqual(observations.map(row => row.title), [college.name]);
  }
});

test('a malformed alternate does not hide the other published players for the same game', async () => {
  for (const [name, body, expected] of [
    ['rockyvideo', rockyBody({...rocky, sources: [null, ...rocky.sources]}), 3],
    ['streamfree', freeBody({...free, additional_sources: [null, {live: true, quality: 'FHD', url: free.iframe + '2'}]}), 2],
  ] as const) {
    const collector = createFixtureCollector();
    const [row] = collector.parseListings(source(name), body, at).observations;
    assert.ok(row, name);
    const detail = await collector.readHtml(row.url, signal);
    assert.equal(collector.compatiblePlayers(hockeyId, row, detail).length, expected);
  }
});

test('RockyVideo supplies boxing and wrestling games when the other schedules are unavailable', async () => {
  const publisher = source('rockyvideo');
  const body = rockyBody({
    id: 4232, title: 'Demoor - Arlovski', sport: 'FIGHT', league: 'BOXING',
    start_timestamp: 1797631200, start_utc: '2026-12-18T22:00:00+00:00', hd: 111,
    sources: [{source: 'Charlie', embed_url: 'https://rockyvideo.st/fetch/rocky.php?hd=111', external_embed_allowed: true}],
  }, {
    id: 1000033844, title: 'WWE Friday Night Smackdown', sport: 'Wrestling', league: 'Wrestling',
    start_timestamp: 1797642000, start_utc: '2026-12-19T01:00:00+00:00', hd: 0,
    sources: [{source: 'Alpha', embed_url: 'https://rockyvideo.st/embed/alpha.php?id=1000033844', external_embed_allowed: true}],
  }, rocky);
  const collector = createFixtureCollector();
  const {observations} = collector.parseListings(publisher, body, at);
  for (const league of ['boxing', 'wwe'] as const) {
    const schedule = createFixtureSchedule();
    try {
      const partition = SCHEDULES.find(row => row.id === league);
      const row = observations.find(value => value.league === league);
      assert.ok(partition && row);
      schedule.enqueueFixture({url: publisher.url, body});
      const {games} = await schedule.readSchedule(partition, at, signal);
      assert.equal(games.length, 1);
      assert.equal(games[0].name, row.title);
      assert.deepEqual(matchObservation(row, games, at), {kind: 'matched', gameId: games[0].id});
      const detail = await collector.readHtml(row.url, signal);
      assert.equal(collector.compatiblePlayers(games[0].id, row, detail).length, 1);
    } finally { schedule.close(); }
  }
});

test('a cold event read uses the catalog, and duplicate IDs cannot authorize another event', async () => {
  for (const [name, item, encode] of [['rockyvideo', rocky, rockyBody], ['streamfree', free, freeBody]] as const) {
    const catalog = source(name);
    const body = encode(item);
    const [row] = createFixtureCollector().parseListings(catalog, body, at).observations;
    const cold = createFixtureCollector();
    assert.ok(cold.allowedDiscoveryUrl(row.url));
    assert.ok(!cold.allowedDiscoveryUrl(row.url + '?external=1'));
    assert.ok(!cold.allowedDiscoveryUrl(catalog.url + '&external=1'));
    cold.enqueueFixture({url: catalog.url, body});
    const detail = await cold.readHtml(row.url, signal);
    assert.ok(cold.compatiblePlayers(hockeyId, row, detail).length);
    assert.deepEqual(cold.fixtureRequests().map(r => r.url), [catalog.url]);
    assert.equal(cold.parseListings(catalog, encode(item, item), at + 1).observations.length, 0);
    assert.equal(cold.parseListings(catalog, encode(), at + 2).outcome, 'empty');
    assert.equal(cold.parseListings(catalog, '{}', at + 3).outcome, 'parser-changed');
  }
});
