import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { selectedPlayerEvidence } = require('../desktop/player-evidence.cjs');

function fixture() {
  const events: string[] = [];
  const box = { left: 0, top: 0, right: 800, bottom: 450, width: 800, height: 450 };
  const style = {
    display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible',
    setProperty(name: string, value: string) { if (name === 'display') this.display = value; },
  };
  type LayoutNode = {
    tagName: string; parentElement: LayoutNode | null; children: LayoutNode[]; style: typeof style;
    isConnected: boolean; getBoundingClientRect: () => typeof box; checkVisibility: () => boolean;
    matches: (selector: string) => boolean; querySelectorAll: (selector: string) => unknown[];
  };
  function node(tagName: string): LayoutNode {
    return {
      tagName, parentElement: null, children: [], style: { ...style }, isConnected: true,
      getBoundingClientRect: () => box,
      checkVisibility() {
        return this.isConnected && this.style.display !== 'none' && this.style.visibility !== 'hidden'
          && this.style.visibility !== 'collapse' && Number(this.style.opacity) !== 0
          && (this.parentElement?.checkVisibility() ?? true);
      },
      matches: (selector: string) => selector === 'video, iframe' && tagName === 'VIDEO',
      querySelectorAll: () => [],
    };
  }
  const outer = node('DIV'), root = node('DIV'), poster = node('DIV');
  root.matches = (selector: string) => selector === '[data-player]';
  const video = Object.assign(node('VIDEO'), {
    src: '', currentSrc: '', currentTime: 0, readyState: 0, videoWidth: 0, videoHeight: 0,
    paused: false, ended: false, seeking: false, controls: true, volume: 1, muted: false,
    getAttribute: (): string | null => null,
    closest: (selector: string) => selector === '[data-player]' ? root : null,
    play() { events.push('video-play'); this.paused = false; return Promise.resolve(); },
    pause() { events.push('video-pause'); this.paused = true; },
  });
  const button = Object.assign(node('DIV'), {
    closest: (selector: string) => selector === '[data-player]' ? root : null,
    click() { events.push('poster-click'); },
  });
  outer.children = [root]; root.parentElement = outer;
  root.children = [video, poster]; video.parentElement = root; poster.parentElement = root;
  poster.children = [button]; button.parentElement = poster;
  const media: unknown[] = [video], ownedMedia: unknown[] = [video], posters: unknown[] = [button];
  outer.querySelectorAll = () => media;
  root.querySelectorAll = selector => selector === 'video, iframe' || selector === 'video' ? ownedMedia
    : selector === '.player-poster[data-poster] .play-wrapper[data-poster]' ? posters : [];
  const document: {
    baseURI: string; documentElement: LayoutNode; pictureInPictureElement: LayoutNode | null;
    elementFromPoint: () => null;
    querySelectorAll: (selector: string) => unknown[];
  } = {
    baseURI: 'https://player.example/watch', documentElement: outer, pictureInPictureElement: null,
    elementFromPoint: () => null,
    querySelectorAll: (selector: string) => selector === '#player, .player, .jwplayer, .video-js, [data-player]:not(script)' ? [outer, root] : media,
  };
  const window = { Clappr: { Player: function Player() {} }, player: root };
  const context = { document, window, getComputedStyle: (element: ReturnType<typeof node>) => element.style, URL };
  function inspect(controls?: { playing?: boolean; resume?: boolean; isolate?: boolean; command?: object }) {
    return runInNewContext(`(${selectedPlayerEvidence.toString()})(document,getComputedStyle,${JSON.stringify(controls)})`, context);
  }
  return { events, video, root, poster, button, media, ownedMedia, posters, document, window, inspect };
}

test('an injected ad frame without a document address is never selected before the real player exists', () => {
  const dom = fixture();
  const box = { left: 0, top: 0, right: 320, bottom: 148, width: 320, height: 148 };
  const ad = { tagName: 'IFRAME', src: '', isConnected: true, parentElement: dom.document.documentElement, style: { ...dom.poster.style },
    getBoundingClientRect: () => box, checkVisibility: () => true, matches: () => false, querySelectorAll: () => [] };
  dom.document.querySelectorAll = (selector: string) => selector === 'video, iframe' ? [ad] : [];
  assert.equal(dom.inspect({ playing: true, isolate: true }), null);
  assert.notEqual(dom.poster.style.display, 'none', 'nothing is isolated around an ad frame');
  const player = { ...ad, src: 'https://player.example/embed/1' };
  dom.document.querySelectorAll = (selector: string) => selector === 'video, iframe' ? [player] : [];
  assert.equal(dom.inspect({ playing: true }).kind, 'frame');
});

test('an isolated page that loaded Clappr waits for its player instead of isolating a side frame', () => {
  const dom = fixture();
  const chat = { tagName: 'IFRAME', src: 'https://www.twitch.tv/embed/channel/chat', isConnected: true, parentElement: dom.document.documentElement,
    style: { ...dom.poster.style }, checkVisibility: () => true, matches: () => false, querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 900, top: 0, right: 1240, bottom: 600, width: 340, height: 600 }) };
  dom.document.querySelectorAll = (selector: string) => selector === 'video, iframe' ? [chat] : [];
  assert.equal(dom.inspect({ playing: true, isolate: true }), null);
  assert.notEqual(dom.poster.style.display, 'none');
  dom.media.push(chat);
  dom.document.querySelectorAll = (selector: string) =>
    selector === '#player, .player, .jwplayer, .video-js, [data-player]:not(script)' ? [dom.root] : dom.media;
  Object.assign(dom.root, { matches: (selector: string) => selector === '[data-player]' });
  const evidence = dom.inspect({ playing: true, isolate: true });
  assert.equal(evidence.kind, 'video');
  assert.deepEqual(dom.events, ['poster-click']);
});

test('requested playback activates the owned closure-held Clappr poster once before isolation', () => {
  const dom = fixture();
  const evidence = dom.inspect({ playing: true, isolate: true });
  assert.equal(evidence.kind, 'video');
  assert.deepEqual(dom.events, ['poster-click']);
  assert.equal(dom.poster.style.display, 'none');
  dom.inspect({ resume: true, isolate: true });
  assert.deepEqual(dom.events, ['poster-click']);
});

test('requested resume can initialize the owned Clappr player even when HTML video reports playing', () => {
  const dom = fixture();
  dom.inspect({ resume: true });
  assert.deepEqual(dom.events, ['poster-click']);
  dom.inspect({ resume: true });
  assert.deepEqual(dom.events, ['poster-click']);
});

for (const controls of [{ playing: true }, { resume: true }]) {
  test('a verified Clappr poster can start after pause and isolation ' + JSON.stringify(controls), () => {
    const dom = fixture();
    dom.inspect({ playing: false, isolate: true });
    assert.deepEqual(dom.events, ['video-pause']);
    assert.equal(dom.button.checkVisibility(), false);
    dom.inspect({ ...controls, isolate: true });
    assert.deepEqual(dom.events, ['video-pause', 'poster-click', 'video-play']);
    dom.inspect({ ...controls, isolate: true });
    assert.deepEqual(dom.events, ['video-pause', 'poster-click', 'video-play']);
    assert.equal(dom.poster.style.display, 'none');
  });
}

for (const [name, change] of [
  ['a provider-hidden ancestor', (dom: ReturnType<typeof fixture>) => { dom.poster.style.display = 'none'; }],
  ['a transparent ancestor', (dom: ReturnType<typeof fixture>) => { dom.poster.style.opacity = '0'; }],
] as const) test('isolation cannot approve ' + name, () => {
  const dom = fixture(); change(dom);
  dom.inspect({ playing: false, isolate: true });
  dom.inspect({ playing: true, isolate: true });
  assert.equal(dom.events.includes('poster-click'), false);
});

for (const [name, change] of [
  ['a replaced poster', (dom: ReturnType<typeof fixture>) => { dom.posters[0] = { ...dom.button }; }],
  ['a replaced owner', (dom: ReturnType<typeof fixture>) => {
    const replacement = { ...dom.root };
    dom.video.closest = dom.button.closest = () => replacement;
  }],
  ['another media element', (dom: ReturnType<typeof fixture>) => { dom.ownedMedia.push({ ...dom.video }); }],
  ['another poster', (dom: ReturnType<typeof fixture>) => { dom.posters.push({ ...dom.button }); }],
  ['a changed poster owner', (dom: ReturnType<typeof fixture>) => { dom.button.closest = () => dom.poster; }],
  ['a provider-hidden control', (dom: ReturnType<typeof fixture>) => { dom.button.style.display = 'none'; }],
  ['a provider-hidden ancestor', (dom: ReturnType<typeof fixture>) => { dom.poster.style.visibility = 'hidden'; }],
  ['a disconnected poster', (dom: ReturnType<typeof fixture>) => { dom.button.isConnected = false; }],
  ['ended media', (dom: ReturnType<typeof fixture>) => { dom.video.ended = true; }],
  ['picture-in-picture media', (dom: ReturnType<typeof fixture>) => { dom.document.pictureInPictureElement = dom.video; }],
] as const) test('poster approval after isolation rejects ' + name, () => {
  const dom = fixture();
  dom.inspect({ playing: false, isolate: true });
  change(dom);
  dom.inspect({ resume: true, isolate: true });
  assert.equal(dom.events.includes('poster-click'), false);
});

test('poster approval cannot bypass provider hiding without isolation', () => {
  const dom = fixture();
  dom.inspect({ playing: false });
  dom.poster.style.display = 'none';
  dom.inspect({ playing: true });
  assert.equal(dom.events.includes('poster-click'), false);
});

for (const [name, change] of [
  ['a different video in the SDK root', (dom: ReturnType<typeof fixture>) => { dom.ownedMedia[0] = { ...dom.video }; }],
  ['another media element in the SDK root', (dom: ReturnType<typeof fixture>) => { dom.ownedMedia.push({ ...dom.video }); }],
  ['an ambiguous visible selection', (dom: ReturnType<typeof fixture>) => { dom.media.push({ ...dom.video }); }],
  ['ambiguous poster controls', (dom: ReturnType<typeof fixture>) => { dom.posters.push({ ...dom.button }); }],
  ['a missing poster', (dom: ReturnType<typeof fixture>) => { dom.posters.length = 0; }],
  ['a hidden poster control', (dom: ReturnType<typeof fixture>) => { dom.button.style.display = 'none'; }],
  ['a nested unrelated poster root', (dom: ReturnType<typeof fixture>) => { dom.button.closest = () => dom.poster; }],
  ['no Clappr SDK', (dom: ReturnType<typeof fixture>) => { Reflect.deleteProperty(dom.window, 'Clappr'); }],
  ['no owned SDK root', (dom: ReturnType<typeof fixture>) => { dom.video.closest = () => null; }],
  ['an initialized source', (dom: ReturnType<typeof fixture>) => { dom.video.currentSrc = 'blob:https://player.example/started'; }],
  ['a source attribute awaiting load', (dom: ReturnType<typeof fixture>) => { dom.video.getAttribute = () => 'https://media.example/owned.m3u8'; }],
  ['a source child awaiting load', (dom: ReturnType<typeof fixture>) => { dom.video.querySelectorAll = () => [{}]; }],
  ['initialized media', (dom: ReturnType<typeof fixture>) => { dom.video.readyState = 1; }],
  ['ended media', (dom: ReturnType<typeof fixture>) => { dom.video.ended = true; }],
  ['picture-in-picture media', (dom: ReturnType<typeof fixture>) => { dom.document.pictureInPictureElement = dom.video; }],
] as const) test('Clappr activation rejects ' + name, () => {
  const dom = fixture(); change(dom);
  dom.inspect({ playing: true });
  assert.deepEqual(dom.events, []);
});

for (const controls of [undefined, {}, { resume: false }, { playing: false }, { playing: false, resume: true },
  { playing: true, command: { kind: 'set-picture-in-picture' } }]) {
  test('Clappr activation respects absent intent or explicit pause ' + JSON.stringify(controls), () => {
    const dom = fixture(); dom.inspect(controls);
    assert.equal(dom.events.includes('poster-click'), false);
    assert.equal(dom.video.paused, controls?.playing === false);
  });
}

test('ordinary video playback, pause and source evidence retain their existing behavior', () => {
  const dom = fixture();
  Reflect.deleteProperty(dom.window, 'Clappr');
  dom.video.src = dom.video.currentSrc = 'https://media.example/owned.mp4';
  dom.video.readyState = 4; dom.video.videoWidth = 1280; dom.video.videoHeight = 720; dom.video.paused = true;
  assert.equal(dom.inspect({ playing: true }).playing, true);
  assert.equal(dom.inspect({ playing: false }).playing, false);
  assert.deepEqual(dom.events, ['video-play', 'video-pause']);
  assert.deepEqual(Array.from(dom.inspect().sources), ['https://media.example/owned.mp4']);
});
