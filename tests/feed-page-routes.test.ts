import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { playerDocument, selectedFrameUrl } = require('../desktop/player-document.cjs');
const { createNavigationPolicy } = require('../desktop/sportsurge-observer.cjs');

test('observed player pages can be handed to the isolated player, and only in their exact form', () => {
  for (const url of [
    'https://frame.embedme.cfd/frame/espn-401873053', 'https://frame.embedme.cfd/frame/espn-401873053?source=0',
    'https://flyembed.sbs/embed/53.php', 'https://matchora.to/embed/match/1234',
    'https://topstreamsz.shop/tvplayer/stream-2.php', 'https://maindesign.pw/front/?3',
    'https://nizar.nexa.st/ch.php?id=31', 'https://tvapp1.pk/watch/31954', 'https://mygoodtv.cfd/cast/54.php',
  ]) assert.ok(playerDocument(url), url);
  for (const url of [
    'https://frame.embedme.cfd/frame/espn-401873053?source=0&ad=1', 'https://flyembed.sbs/embed/53.php?x=1',
    'https://maindesign.pw/front/?0', 'https://mygoodtv.cfd/cast/54.php?x=1', 'https://mygoodtv.cfd/cast/0.php', 'https://nizar.nexa.st/ch.php?id=31&x=1', 'https://tvapp1.pk/watch/31954/ad',
  ]) assert.equal(playerDocument(url), null, url);
});

test('a selected player frame may redirect to another known player page but not to an unknown one', () => {
  assert.equal(selectedFrameUrl('https://streame.center/embed/ch30.php', 'https://streamec.st/embed/ch30.php'), true);
  assert.equal(selectedFrameUrl('https://streame.center/embed/ch30.php', 'https://ads.example/landing'), false);
});

test('a feed page may only gain its directory slash on the same server', () => {
  const allow = createNavigationPolicy('https://nonstopservice.org/gt512');
  assert.equal(allow('https://nonstopservice.org/gt512/'), true);
  assert.equal(allow('https://nonstopservice.org/other/'), false);
  assert.equal(allow('https://ads.example/gt512/'), false);
});
