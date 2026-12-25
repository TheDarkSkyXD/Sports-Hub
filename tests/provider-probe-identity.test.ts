import assert from 'node:assert/strict';
import {test} from 'node:test';
import {openProvider,providerProbeIdentity} from '../lib/playback/provider-registry.ts';
import type {CandidateLocator} from '../lib/football/shared.ts';

const locator=():Extract<CandidateLocator,{provider:'event-page'}>=>({provider:'event-page',gameId:'10001',
  eventUrl:'https://methstreams.st/event/m-detroit-lions-vs-carolina-panthers-1005',
  serverUrl:'https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1'});
const shared='["event-page","fxtrend","10001","https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1"]';

test('a moved NFL team page shares the published channel probe only for the same game',()=>{
  const old={...locator(),eventUrl:'https://nflstreams.org/teams/seattle-seahawks-live/',
    serverUrl:'https://piratecat.store/smartplayer.php?hd=seattle-seahawks=ch01'};
  const moved={...old,eventUrl:'https://go2watch.st/teams/seattle-seahawks-live-stream-online'};
  assert.equal(providerProbeIdentity(moved),providerProbeIdentity(old));
  assert.notEqual(providerProbeIdentity({...moved,gameId:'10002'}),providerProbeIdentity(old));
});

test('repeated public probe identity lookups preserve exact shared bytes across source aliases',()=>{
  const value=locator();
  assert.equal(providerProbeIdentity(value),shared);
  for(let index=0;index<100;index++)assert.equal(providerProbeIdentity(value),shared);
  assert.equal(providerProbeIdentity({...value,eventUrl:value.eventUrl.replace('methstreams','crackstreams')}),shared);
});

test('mutated event-page game, event and server fields produce fresh exact identities',()=>{
  const game=locator();assert.equal(providerProbeIdentity(game),shared);
  game.gameId='10002';
  assert.equal(providerProbeIdentity(game),'["event-page","fxtrend","10002","https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1"]');
  const event=locator();assert.equal(providerProbeIdentity(event),shared);
  event.eventUrl='https://methstreams.st/event/unrelated';
  assert.equal(providerProbeIdentity(event),'{"provider":"event-page","gameId":"10001","eventUrl":"https://methstreams.st/event/unrelated","serverUrl":"https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1"}');
  const server=locator();assert.equal(providerProbeIdentity(server),shared);
  server.serverUrl='https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/vector/2';
  assert.equal(providerProbeIdentity(server),'["event-page","fxtrend","10001","https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/vector/2"]');
});

test('invalid pairs preserve full fallback JSON including changed extra runtime fields',()=>{
  const value={...locator(),eventUrl:'https://invalid.example/event',extra:'one'};
  assert.equal(providerProbeIdentity(value),'{"provider":"event-page","gameId":"10001","eventUrl":"https://invalid.example/event","serverUrl":"https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1","extra":"one"}');
  value.extra='two';
  assert.equal(providerProbeIdentity(value),'{"provider":"event-page","gameId":"10001","eventUrl":"https://invalid.example/event","serverUrl":"https://fxtrend.st/event/m-detroit-lions-vs-carolina-panthers-1005/core/1","extra":"two"}');
});

test('other providers retain JSON identity and opening still validates a previously identified event page',async()=>{
  const gooz:CandidateLocator={provider:'gooz',playerId:'100'};
  assert.equal(providerProbeIdentity(gooz),'{"provider":"gooz","playerId":"100"}');
  gooz.playerId='101';
  assert.equal(providerProbeIdentity(gooz),'{"provider":"gooz","playerId":"101"}');
  const value=locator();assert.equal(providerProbeIdentity(value),shared);
  value.serverUrl='https://unrelated.example/player';
  await assert.rejects(openProvider(value,new AbortController().signal,'playback'),/Unsupported event page/);
});

test('verified player aliases on current NBA and NHL hosts share one check per game and server', () => {
  for (const [gameId, slug, date, alias] of [
    ['nba-401910139', 'golden-state-warriors-vs-toronto-raptors', '1219', 'methstreams1.st'],
    ['nhl-401891810', 'chicago-blackhawks-vs-ottawa-senators', '1218', 'buffstreams.tips'],
    ['nhl-401891810', 'chicago-blackhawks-vs-ottawa-senators', '1218', 'nhlbite.st'],
  ]) {
    const path = `/event/m-${slug}-${date}`;
    const serverUrl = 'https://ftrnd.st' + path + '/main/1';
    const reference = {...locator(), gameId, eventUrl: 'https://crackstreams.st' + path, serverUrl};
    const eventUrl = 'https://' + alias + (alias === 'nhlbite.st' ? '/' + slug : path);
    const moved = {...reference, eventUrl};
    const key = providerProbeIdentity(reference);
    assert.equal(providerProbeIdentity(moved), key);
    for (const bad of [
      {...moved, gameId: 'nba-1'}, {...moved, serverUrl: serverUrl.replace('/main/1', '/main/2')},
      {...moved, eventUrl: eventUrl.replace(slug, 'other-team-vs-other-opponent')},
      {...moved, eventUrl: eventUrl + '?unknown=1'},
    ]) assert.notEqual(providerProbeIdentity(bad), key);
  }
});

test('identical iframe URLs still need distinct checks when each parent controls the player', () => {
  const legacy = {...locator(), gameId: 'nhl-401891810',
    eventUrl: 'https://ms.buffstream.io/nhl-streams/chicago-blackhawks-live-stream',
    serverUrl: 'https://sportsframe.me/ice-hockey/ottawa-senators-vs-chicago-blackhawks-stream-1'};
  const post = {...legacy, eventUrl: 'https://dudestream1.com/nhl015/'};
  assert.notEqual(providerProbeIdentity(legacy), providerProbeIdentity(post));
});
