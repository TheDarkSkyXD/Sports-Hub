import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import test from 'node:test';
import {eventPageProvider} from '../lib/playback/providers/event-page.ts';
import {resource} from '../lib/playback/providers/public-page.ts';

test('published embedded players use the same event pair in the provider and Electron',async()=>{
  const {embeddedPlayerKind}=createRequire(import.meta.url)('../desktop/sportsurge-observer.cjs');
  const pairs=[
    ['sportsbite','https://sportsbite.org/watch/ppv-33945','https://sportsbite.org/selfhost/embed/s-94cf26b47aea750f8a27'],
    ['legacy','https://ms.buffstream.io/nhl-streams/chicago-blackhawks-live-stream','https://sportsframe.me/ice-hockey/ottawa-senators-vs-chicago-blackhawks-stream-2'],
    ['nfl','https://go2watch.st/teams/seattle-seahawks-live-stream-online','https://piratecat.store/smartplayer.php?hd=seattle-seahawks=ch01'],
    ['dudestream','https://dudestream1.com/cfb015/','https://sportsframe.me/american-football/9-indiana-vs-8-byu-stream-1'],
    ['dudestream','https://dudestream1.com/nba3/','https://sportsframe.me/basketball/charlotte-hornets-vs-oklahoma-city-thunder-stream-1'],
    ['dudestream','https://dudestream1.com/nhl14/','https://sportsframe.me/ice-hockey/new-york-rangers-vs-nashville-predators-stream-1'],
    ['legacy','https://streameasthd.app/nhl-streams/chicago-blackhawks-live-stream','https://sportsframe.me/ice-hockey/ottawa-senators-vs-chicago-blackhawks-stream-1'],
    ['trend','https://rigiy.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1218','https://gistero.st/embed/o9bl8cai'],
    ['trend','https://rigiy.st/event/m-chicago-blackhawks-vs-ottawa-senators-1218','https://trengdft.st/tai/nhl/2026-12-18/chi-ott'],
    ['trend','https://rigiy.st/event/m-new-york-knicks-vs-washington-wizards-1219','https://trengdft.st/top/nba-wizards'],
  ];
  for(const [kind,eventUrl,serverUrl] of pairs){
    const requests:string[][]=[];
    const provider=eventPageProvider(async(player,_signal,_purpose,event)=>{
      requests.push([event?.href??'',player.href]);
      return null;
    });
    const locator={provider:'event-page' as const,gameId:'fixture',eventUrl,serverUrl};
    await assert.rejects(provider.open(locator,new AbortController().signal,'probe'),/did not publish supported media/);
    assert.deepEqual(requests,[[eventUrl,serverUrl]]);
    assert.equal(embeddedPlayerKind(eventUrl,serverUrl),kind);
    assert.equal(embeddedPlayerKind(eventUrl,serverUrl+'#other'),null);
    assert.equal(embeddedPlayerKind(eventUrl.replace('.','-other.'),serverUrl),null);
  }
  assert.equal(embeddedPlayerKind(pairs[1][1],pairs[1][2].replace('ice-hockey','baseball')),null);
  assert.equal(embeddedPlayerKind(pairs[1][1],pairs[1][2].replace('chicago-blackhawks','boston-bruins')),null);
  assert.equal(embeddedPlayerKind('https://sportsbite.org/watch/ppv-0',pairs[0][2]),null);
});

test('SportsBite self-hosted player opens within its event page because it refuses direct loads', async () => {
  const event='https://sportsbite.org/event/fg-detroit-lions-vs-new-england-patriots';
  const server='https://sportsbite.org/selfhost/embed/s-57d067a6765c0129991f';
  const calls:{destination:string;embeddedEvent:string|null}[]=[];
  const provider=eventPageProvider(async(destination,_signal,_purpose,embeddedEvent)=>{
    calls.push({destination:destination.href,embeddedEvent:embeddedEvent?.href||null});
    return null;
  });
  const locator={provider:'event-page' as const,gameId:'401873053',eventUrl:event,serverUrl:server};
  await assert.rejects(provider.open(locator,new AbortController().signal,'probe'),/did not publish supported media/);
  const listed='https://sportsbite.org/lol-embed/embed/detroit-lions-vs-new-england-patriots?v=high&emb=89';
  await assert.rejects(provider.open({...locator,serverUrl:listed},new AbortController().signal,'probe'),/did not publish supported media/);
  assert.deepEqual(calls,[{destination:server,embeddedEvent:event},{destination:listed,embeddedEvent:null}]);
  const {embeddedPlayerKind}=createRequire(import.meta.url)('../desktop/sportsurge-observer.cjs');
  assert.equal(embeddedPlayerKind(event,server),'sportsbite');
  for(const [otherEvent,otherServer] of [[event,`${server}?x=1`],[event,listed],['https://sportsbite.org/watch/fg-a-vs-b',server],
    [event.replace('sportsbite.org','sportsbite.org.evil.example'),server]])
    assert.equal(embeddedPlayerKind(otherEvent,otherServer),null,`${otherEvent} ${otherServer}`);
});

test('isolated verification recognizes current IOHIT and Trend player documents only on published paths', () => {
  const {playerDocument}=createRequire(import.meta.url)('../desktop/player-document.cjs');
  for (const url of [
    'https://imbed.st/embed/watch/Blackhawks',
    'https://rigiy.st/event/m-chicago-blackhawks-vs-ottawa-senators-1218',
    'https://ftrnd.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1218',
    'https://ftrnd.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1218/main/1',
  ]) {
    assert.equal(playerDocument(url)?.href, url);
    for (const changed of [
      url.replace('.st/', '.st.example/'), url.replace('.st/', '.st:8443/'),
      url.replace('https://', 'http://'), url.replace('://', '://watch@'),
      url + '?next=1', url + '#other', url + '/extra',
    ]) assert.equal(playerDocument(changed), null, changed);
  }
  for (const url of [
    'https://imbed.st/watch/Blackhawks', 'https://imbed.st/embed/watch/',
    'https://rigiy.st/event/m-uconn-huskies-1218', 'https://rigiy.st/event/m-uconn-vs-fau-1332',
    'https://ftrnd.st/event/m-uconn-vs-fau-1218/main/0',
  ]) assert.equal(playerDocument(url), null, url);
});

test('imbeds.ch and playhaxballl player pages are native player documents for the isolated player', () => {
  const {playerDocument}=createRequire(import.meta.url)('../desktop/player-document.cjs');
  for(const value of ['https://imbeds.ch/embed/watch/Lions','https://www.playhaxballl.com/NflStreamEmbed.php?t=07f0fc4233655487351c3c123d4b230d'])
    assert.equal(playerDocument(value)?.href,value,value);
  for(const value of ['https://imbeds.ch/embed/watch/Lions?x=1','https://imbeds.ch/embed/other/Lions',
    'https://www.playhaxballl.com/NflStreamEmbed.php','https://www.playhaxballl.com/NflStreamEmbed.php?t=07f0',
    'https://playhaxballl.com/NflStreamEmbed.php?t=07f0fc4233655487351c3c123d4b230d'])
    assert.equal(playerDocument(value),null,value);
});


test('segment URIs resolve without their client-side fragment', () => {
  const playlist=resource(new URL('https://sportsbite.org/selfhost/cdn/s-57d067a6765c0129991f.m3u8?cdn=1'),
    new URL('https://sportsbite.org/selfhost/embed/s-57d067a6765c0129991f'),'playlist',async()=>new Response(null));
  const segment=playlist.resolve('/selfhost/hls/s-57d067a6765c0129991f/0d7e82a7cdfb_main_seg1735.ts#r2=https%3A%2F%2Fseg.example%2Fx.ts&sh=ab','media');
  assert.equal(segment?.identity,'https://sportsbite.org/selfhost/hls/s-57d067a6765c0129991f/0d7e82a7cdfb_main_seg1735.ts');
});
