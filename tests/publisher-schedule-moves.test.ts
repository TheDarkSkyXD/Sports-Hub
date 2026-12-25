import assert from 'node:assert/strict';
import test from 'node:test';
import { createFixtureCollector, SOURCES } from '../lib/football/adapters/sources.ts';
import { validEventPagePair } from '../lib/playback/providers/event-page-policy.ts';

const now = Date.parse('2026-12-18T18:00:00Z');
const collector = createFixtureCollector();
const uconn = '/event/m-uconn-huskies-vs-florida-atlantic-owls-1218';
const knicks = '/event/m-new-york-knicks-vs-washington-wizards-1219';
const uconnTitle = 'UConn Huskies vs Florida Atlantic Owls';
const knicksTitle = 'New York Knicks vs Washington Wizards';
const football = { t: uconnTitle, u: uconn, g: 'College Football', w: 1797609600000 };
const basketball = { t: knicksTitle, u: 'https://methstreams1.st' + knicks, g: 'NBA', w: 1797638400000 };

function source(id: string) {
  const source = SOURCES.find(row => row.id === id);
  assert.ok(source);
  return source;
}

function publishedPlayer(host: string, game: typeof football, style: 'sl' | 'fl') {
  const event = new URL(game.u, host);
  const name = game.t;
  const watch = event.hostname === 'methstreams1.st' ? `Open Main 1 for ${name} in a new tab` :
    `Watch ${name} on Main 1 (player starts in a new tab)`;
  return `<link rel="canonical" href="${event}"><meta property="og:url" content="${event}">
    <script type="application/ld+json">${JSON.stringify({
      '@type': 'SportsEvent', name, url: event.href, startDate: new Date(game.w).toISOString(),
      performer: [{name}], offers: {price:'0'},
    })}</script>
    <a class="${style}-row ${style}-lead" href="https://ftrnd.st${event.pathname}/main/1" aria-label="${watch}">
      <span class="${style}-nm">Main 1</span></a>`;
}

test('the five MLBBite categories share the redirected league reads and preserve MLBBite attribution', () => {
  for (const [id, owner, path] of [
    ['mlbbite-nfl', 'methstreams', '/NFL'], ['mlbbite-nba', 'methstreams-nba', '/NBA'],
    ['mlbbite-mlb', 'methstreams-mlb', '/MLB'], ['mlbbite-fight', 'methstreams-fight', '/MMA-Boxing'],
    ['mlbbite-motor-sports', 'methstreams-f1', '/F1'],
  ]) {
    const moved = source(id);
    assert.equal(moved.url, 'https://methstreams.st' + path);
    assert.equal(moved.url, source(owner).url);
    assert.equal(moved.family, source(owner).family);
    assert.ok(collector.allowedDiscoveryUrl(moved.url));
  }

  const html = `<section class="lg" id="g-lg-college-football-20261218">
    <a class="ev ev-plain" href="${uconn}" title="${uconnTitle}" data-start="1797609600">
    <span class="ev-t">${uconnTitle}</span><time datetime="2026-12-18T16:00:00Z">16:00 UTC</time></a></section>`;
  const sources = [source('mlbbite-nfl'), source('methstreams')];
  const [first, second] = collector.parseListingBatch(sources, html, now);
  assert.deepEqual([first, second], sources.map(row => collector.parseListings(row, html, now)));
  const [row] = first.observations;
  assert.equal(row.sourceId, 'mlbbite-nfl');
  assert.equal(row.league, 'ncaaf');
  assert.equal(row.url, 'https://methstreams.st' + uconn);
  const detail = publishedPlayer('https://methstreams.st', football, 'sl');
  const [player] = collector.compatiblePlayers('ncaaf-401874405', row, detail);
  assert.match(player.label, /MLBBite/);
  assert.ok(player.locator.provider === 'event-page');
  assert.equal(player.locator.serverUrl, 'https://ftrnd.st' + uconn + '/main/1');
});

test('Buffstreams combines visible games and the schedule index, including the published NBA partner', () => {
  const current = source('buffstreams');
  const hockey = { t: 'Chicago Blackhawks vs Ottawa Senators', u: '/event/m-chicago-blackhawks-vs-ottawa-senators-1218', g: 'NHL', w: 1797616800000 };
  const next = { t: 'Seattle Seahawks vs Philadelphia Eagles', u: '/event/m-seattle-seahawks-vs-philadelphia-eagles-1219', g: 'NFL', w: 1797717600000 };
  const index = [
    football, basketball, next, { ...hockey, u: 'https://methstreams1.st' + hockey.u },
    { ...hockey, u: 'https://buffstreams.tips.example' + hockey.u },
    { ...hockey, u: hockey.u + '?redirect=1' }, { ...hockey, w: hockey.w + 86_400_000 },
  ];
  const html = `<section id="s-cfb"><a class="hr hr-m" href="${uconn}" title="${uconnTitle}" data-start="1797609600"></a></section>
    <script type="application/json" id="findIndex">${JSON.stringify(index)}</script>`;
  const rows = collector.parseListings(current, html, now).observations;
  assert.deepEqual(rows.map(row => [row.league, row.url, row.kickoff]).sort(), [
    ['ncaaf', 'https://buffstreams.tips' + uconn, football.w],
    ['nba', basketball.u, basketball.w], ['nfl', 'https://buffstreams.tips' + next.u, next.w],
  ].sort());
  assert.equal(source('buffstreams-f1').url, 'https://buffstreams.tips/F1');
  for (const row of rows) assert.ok(collector.allowedDiscoveryUrl(row.url), row.url);
  for (const address of [basketball.u + '?other', basketball.u + '#fragment', basketball.u.replace('1.st/', '1.st:8443/'),
    'https://methstreams1.st/account', 'https://buffstreams.tips/login']) {
    assert.equal(collector.allowedDiscoveryUrl(address), false, address);
  }
  for (const [game, id, style] of [[football, 'ncaaf-401874405', 'fl'], [basketball, 'nba-401910135', 'sl']] as const) {
    const row = rows.find(row => row.title === game.t)!;
    const body = publishedPlayer(current.url, game, style);
    const [player] = collector.compatiblePlayers(id, row, body);
    assert.ok(player.locator.provider === 'event-page');
    assert.equal(player.locator.serverUrl, 'https://ftrnd.st' + new URL(row.url).pathname + '/main/1');
    assert.equal(validEventPagePair(row.url, player.locator.serverUrl.replace('/main/1', '/main/0')), false);
    assert.equal(validEventPagePair(row.url, player.locator.serverUrl.replace('-vs-', '-other-vs-')), false);
    assert.deepEqual(collector.compatiblePlayers(id, row, body.replace(new Date(game.w).toISOString(), new Date(game.w + 86_400_000).toISOString())), []);
    assert.deepEqual(collector.compatiblePlayers(id, row, body.replace('rel="canonical"', 'rel="other"')), []);
  }
});
test('Buffstreams keeps a dated locked event pending until a player is actually published', () => {
  const current = source('buffstreams');
  const title = 'WWE Friday Night SmackDown';
  const path = '/event/m-wwe-friday-night-smackdown-1219';
  const board = `<section id="s-wwe"><a class="hr" data-start="1797642000" href="${path}" title="${title}"></a></section>`;
  const [row] = collector.parseListings(current, board, now).observations;
  const body = `<link rel="canonical" href="${row.url}">
    <a class="fl-row fl-off fl-lead" role="link" aria-disabled="true" aria-label="Main 1 for ${title}, unlocks 2 hours before the start"></a>`;
  assert.deepEqual(collector.compatiblePlayers('wwe-1', row, body), []);
  assert.equal(collector.missingPlayerReason(row, body), 'not-yet-published');
});

test('IHDStreams categories follow the published CrackStreams board and skip unrelated navigation', () => {
  for (const sport of ['NFL','NBA','NHL','MLB','CFB','WNBA','UFC','Boxing','F1','WWE']) {
    const current = source('ihdstreams-' + sport.toLowerCase());
    assert.equal(current.url, 'https://ccrackstreams.top/?sport=' + sport);
    assert.ok(collector.allowedDiscoveryUrl(current.url));
  }
  for (const invalid of ['?sport=NBA&sport=NFL','?sport=NFL#extra','?sport=Soccer','watch/game?other','/watch/game']) {
    assert.equal(collector.allowedDiscoveryUrl('https://ccrackstreams.top/' + invalid), false, invalid);
  }
  const empty = `<main id="streams"><h2 class="sec-title">NFL STREAMS</h2><div class="sec-count">0 EVENTS</div>
    <div class="empty" role="status"><p class="empty-txt">No NFL games right now.<br>Check back soon.</p></div>
    </main><a href="/watch/uconn-huskies-at-florida-atlantic-owls">Also on</a>`;
  assert.equal(collector.parseListings(source('ihdstreams-nfl'), empty, now).outcome, 'empty');
  assert.equal(collector.parseListings(source('ihdstreams-nba'), empty, now).outcome, 'parser-changed');
});

test('the IHDStreams detail must repeat the selected title, kickoff, canonical URL, and sport', () => {
  const current = source('ihdstreams-cfb');
  const title = 'UConn Huskies at Florida Atlantic Owls';
  const path = '/watch/uconn-huskies-at-florida-atlantic-owls';
  const event = 'https://ccrackstreams.top' + path;
  const card = `<article class="game-card" itemscope itemtype="https://schema.org/SportsEvent">
    <a href="${path}"><meta itemprop="name" content="${title}"><link itemprop="url" href="${event}"></a>
    <div data-event-time="1797609600"></div></article>`;
  const [row] = collector.parseListings(current, card, now).observations;
  assert.equal(row.url, event);
  assert.equal(row.league, 'ncaaf');
  assert.equal(row.kickoff, football.w);
  const page = `<link rel="canonical" href="${event}"><h1 class="match-title">${title}</h1>
    <div class="match-meta"><time class="m-sport" datetime="2026-12-18T16:00:00Z"></time></div>
    <script>var _raw="L2VtYmVkL2NmYi9jaDEucGhw";</script>
    <script>var _e1="L2VtYmVkL2NmYi9jaDEucGhw";var _e2="";</script>`;
  const players = (body: string) =>
    collector.compatiblePlayers('ncaaf-401874405', collector.enrichObservation(row, body), body);
  assert.deepEqual(players(page).map(p => p.locator.provider === 'event-page' && p.locator.serverUrl),
    ['https://ccrackstreams.top/embed/cfb/ch1.php']);
  for (const other of [
    page.replace('2026-12-18','2026-12-19'), page.replace('UConn Huskies','Alabama Crimson Tide'),
    page.replace('uconn-huskies','alabama-crimson-tide'), page.replaceAll('L2VtYmVkL2NmYi9jaDEucGhw', Buffer.from('/embed/nba/ch2.php').toString('base64')),
  ]) assert.deepEqual(players(other), []);
  assert.equal(validEventPagePair(event, 'https://ihdstreams.top/embed/cfb/ch1.php'), false);
});
