import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { runInNewContext, runInThisContext } from 'node:vm';
import test from 'node:test';

const observerFile = new URL('../desktop/sportsurge-observer.cjs', import.meta.url);
const observerRequire = createRequire(observerFile);
const source = readFileSync(observerFile, 'utf8');
const loadSlot = runInThisContext(`(function(require,module,exports,setTimeout,clearTimeout,setInterval,clearInterval){
  ${source}
  return createObserverSlot;
})`);

type Frame = {
  url: string;
  parent?: Frame;
  framesInSubtree: Frame[];
  isDestroyed: () => boolean;
  executeJavaScript: (code: string) => Promise<unknown>;
};
type RequestHook = (details: unknown, callback: (result: unknown) => void) => void;
const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const incomplete = { kind: 'incomplete', phase: 'capture', reason: 'deadline', retryAfterMs: 30000 };

function documentFrame(url: string, kind: 'video' | 'iframe', src: string) {
  const style = { display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible' };
  const element = {
    tagName: kind.toUpperCase(), currentSrc: src, src, isConnected: true, parentElement: null,
    checkVisibility: () => true,
    getBoundingClientRect: () => ({ width: 640, height: 360, left: 0, top: 0, right: 640, bottom: 360 }),
  };
  const document = { baseURI: url, querySelectorAll: (selector: string) =>
    selector === 'video, iframe' ? [element] : [] };
  const frame: Frame = { url, framesInSubtree: [], isDestroyed: () => false,
    executeJavaScript: async code => runInNewContext(code, {
      document, getComputedStyle: () => style, window: {}, URL,
    }) };
  frame.framesInSubtree = [frame];
  return { frame, style, element };
}

function selectedTree() {
  const url = 'https://embed.st/embed/basketball/game/1';
  const root = documentFrame('https://ppv.st/events/game', 'iframe', url);
  const player = documentFrame(url, 'video', 'blob:https://embed.st/selected');
  player.frame.parent = root.frame;
  root.frame.framesInSubtree.push(player.frame);
  return { root, player };
}

function createHarness(mainFrame: Frame) {
  const timers = new Map<number, { callback: () => void; ms: number }>();
  const intervals = new Map<number, { callback: () => void; ms: number }>();
  let nextTimer = 0;
  let beforeRequest: RequestHook | undefined;
  let beforeSendHeaders: RequestHook | undefined;
  let headersReceived: RequestHook | undefined;
  const windows: FakeWindow[] = [];
  class FakeWindow extends EventEmitter {
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), {
      mainFrame, getURL: () => mainFrame.url, executeJavaScript: (code: string) => mainFrame.executeJavaScript(code),
      setWebRTCIPHandlingPolicy() {}, setAudioMuted() {}, setWindowOpenHandler() {},
    });
    constructor() { super(); windows.push(this); }
    loadURL() { return Promise.resolve(); }
    isDestroyed() { return this.destroyed; }
    destroy() { this.destroyed = true; this.emit('closed'); }
  }
  const sourceSession = {
    setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, on() {},
    webRequest: {
      onBeforeRequest(callback: RequestHook) { beforeRequest = callback; },
      onBeforeSendHeaders(callback: RequestHook) { beforeSendHeaders = callback; },
      onHeadersReceived(callback: RequestHook) { headersReceived = callback; },
    },
  };
  const createSlot = loadSlot(
    (id: string) => id === 'electron' ? { BrowserWindow: FakeWindow,
      session: { fromPartition: () => sourceSession }, webFrameMain: { fromId: () => null } } : observerRequire(id),
    { exports: {} }, {},
    (callback: () => void, ms: number) => { const id = ++nextTimer; timers.set(id, { callback, ms }); return id; },
    (id: number) => timers.delete(id),
    (callback: () => void, ms: number) => { const id = ++nextTimer; intervals.set(id, { callback, ms }); return id; },
    (id: number) => intervals.delete(id),
  );
  const observer = createSlot(0);
  return {
    observer, intervals, timers,
    window() { const window = windows.at(-1); assert.ok(window); return window; },
    tick() { for (const { callback } of intervals.values()) callback(); },
    deadline() {
      const timer = [...timers.values()].find(timer => timer.ms === 20000);
      assert.ok(timer); timer.callback();
    },
    media(frame: Frame, url: string) {
      assert.ok(beforeRequest); assert.ok(beforeSendHeaders); assert.ok(headersReceived);
      const id = 1;
      beforeRequest({ id, url, resourceType: 'media' }, result => assert.deepEqual(result, { cancel: false }));
      beforeSendHeaders({ id, url, frame, requestHeaders: { referer: frame.url, 'user-agent': 'Observer test' },
        initiatorOrigin: new URL(frame.url).origin }, () => {});
      headersReceived({ id, url, statusCode: 200, responseHeaders: { 'content-type': ['application/vnd.apple.mpegurl'] } },
        result => assert.deepEqual(result, { cancel: false }));
    },
  };
}

test('a failed main provider page releases verification immediately and preserves the retry delay',async t=>{
  const {root}=selectedTree();
  const harness=createHarness(root.frame);
  const operation=harness.observer.observe(root.frame.url,'verification');
  assert.ok(operation);t.after(()=>operation.cancel());operation.start();
  let result:unknown;
  void operation.promise.then((value:unknown)=>{result=value;});
  harness.window().webContents.emit('did-fail-load',{},-111,'ERR_TUNNEL_CONNECTION_FAILED',root.frame.url,true);
  await flush();
  assert.deepEqual(result,{...incomplete,reason:'player-network-error'});
  assert.equal(harness.window().isDestroyed(),true);
  assert.equal(harness.timers.size,0);
  const next=harness.observer.observe(root.frame.url,'verification');
  assert.ok(next);
  next.cancel();
});

test('subframe failures, canceled navigation and stale pages do not discard a selected player',async t=>{
  const {root,player}=selectedTree();
  const harness=createHarness(root.frame);
  const operation=harness.observer.observe(root.frame.url,'verification');
  assert.ok(operation);t.after(()=>operation.cancel());operation.start();
  const contents=harness.window().webContents;
  contents.emit('did-fail-load',{},-105,'ERR_NAME_NOT_RESOLVED',root.frame.url,false);
  contents.emit('did-fail-load',{},-3,'ERR_ABORTED',root.frame.url,true);
  contents.emit('did-fail-load',{},-105,'ERR_NAME_NOT_RESOLVED',player.frame.url,true);
  assert.equal(harness.window().isDestroyed(),false);
  harness.tick();await flush();
  assert.deepEqual(await operation.promise,{...incomplete,reason:'unverified',player:{url:player.frame.url,referer:root.frame.url}});
});

test('early playback handoff reports unverified capture without claiming an expired deadline or playback proof', async t => {
  const { root, player } = selectedTree();
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'playback');
  assert.ok(operation); t.after(() => operation.cancel()); operation.start();
  let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
  assert.deepEqual([...harness.intervals.values()].map(timer => timer.ms), [500]);
  harness.tick(); await flush();
  assert.deepEqual(result, { ...incomplete, reason: 'unverified', player: { url: player.frame.url, referer: root.frame.url } });
  assert.equal(harness.window().isDestroyed(), true);
  assert.equal(harness.intervals.size, 0);
  assert.equal(harness.timers.size, 0);
});

test('a video check hands the selected document to the decoder as soon as it owns a visible player', async t => {
  const { root, player } = selectedTree();
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'verification');
  assert.ok(operation); t.after(() => operation.cancel()); operation.start();
  let result: unknown = 'pending';
  void operation.promise.then((value: unknown) => { result = value; });
  harness.tick(); await flush();
  assert.deepEqual(result, { ...incomplete, reason: 'unverified', player: { url: player.frame.url, referer: root.frame.url } });
  assert.equal(harness.window().isDestroyed(), true);
  assert.equal(harness.intervals.size, 0);
  assert.equal(harness.timers.size, 0);
});

test('a video check leaves a declared playlist available for direct capture even with rendered frames', async t => {
  const { root, player } = selectedTree();
  const media = 'https://media.example/game.m3u8';
  Object.assign(player.element, { currentSrc: media, readyState: 3, videoWidth: 640, videoHeight: 360,
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 10, droppedVideoFrames: 1 }) });
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'verification');
  assert.ok(operation); t.after(() => operation.cancel());
  harness.tick(); await flush();
  assert.equal(harness.window().isDestroyed(), false);
  harness.media(player.frame, media); await flush();
  assert.equal((await operation.promise).url, media);
});

test('a selected player can prove video when its playlist never arrives or a different request was observed', async t => {
  t.mock.timers.enable({apis: ['Date']});
  for (const unrelated of [false, true]) {
    const { root, player } = selectedTree();
    player.element.currentSrc = 'https://media.example/game.m3u8';
    const harness = createHarness(root.frame);
    const operation = harness.observer.observe(root.frame.url, 'verification');
    assert.ok(operation); t.after(() => operation.cancel());
    let result: unknown = 'pending';
    void operation.promise.then((value: unknown) => { result = value; });
    if (unrelated) harness.media(player.frame, 'https://media.example/ad.m3u8');
    await flush(); harness.tick(); await flush();
    t.mock.timers.tick(1000); harness.tick(); await flush();
    assert.equal(result, 'pending');
    t.mock.timers.tick(1000); harness.tick(); await flush();
    assert.deepEqual(result, { ...incomplete, reason: 'unverified', player: { url: player.frame.url, referer: root.frame.url } });
  }
});

test('changing the declared player restarts its chance to publish media', async t => {
  t.mock.timers.enable({apis: ['Date']});
  const { root, player } = selectedTree();
  player.element.currentSrc = 'https://media.example/game.m3u8';
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'verification');
  assert.ok(operation); t.after(() => operation.cancel());
  harness.tick(); await flush();
  t.mock.timers.tick(2000);
  player.frame.url = root.element.src = 'https://embed.st/embed/basketball/game/2';
  harness.tick(); await flush();
  assert.equal(harness.window().isDestroyed(), false);
  harness.media(player.frame, player.element.currentSrc); await flush();
  assert.equal((await operation.promise).url, player.element.currentSrc);
});

test('a selected embedded server cannot hand off before the event page confirms it', async t => {
  const { root, player } = selectedTree();
  const selection = Promise.withResolvers<boolean>();
  const evaluate = root.frame.executeJavaScript;
  root.frame.executeJavaScript = code => code.includes('document.body.prepend') ? selection.promise : evaluate(code);
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(player.frame.url, 'verification', {url: root.frame.url, kind: 'sportsbite'});
  assert.ok(operation); t.after(() => operation.cancel());
  let result: unknown = 'pending';
  void operation.promise.then((value: unknown) => { result = value; });
  harness.window().webContents.emit('dom-ready');
  harness.tick(); await flush();
  assert.equal(result, 'pending');
  selection.resolve(true); await flush(); harness.tick(); await flush();
  assert.deepEqual(result, { ...incomplete, reason: 'unverified', player: { url: player.frame.url, referer: root.frame.url } });
});

test('an inline free server must pass both the published selection and the live page check', async t => {
  const eventUrl = 'https://v2.streameast.ga/nfl/atlanta-falcons-vs-new-orleans-saints-1/';
  const url = eventUrl + '1';
  const html = '<main class="streameast-video-page"><div class="se-board" data-match-id="46236"></div>' +
    '<div class="stream-alt-list"><a class="stream-alt-item active" href="' + url + '">' +
    '<span class="stream-alt-free-badge">Free</span></a></div>' +
    '<div id="se-player-root" class="se-player"><script>window.seEsMain(_seEsBoot);new Clappr.Player({});</script></div></main>';
  const { frame } = documentFrame(url, 'video', '');
  const selection = Promise.withResolvers<boolean>();
  frame.executeJavaScript = async code => code.includes('outerHTML') ? html : selection.promise;
  const harness = createHarness(frame);
  const operation = harness.observer.observe(url, 'verification', undefined,
    {kind: 'streameast-server', eventUrl, sourceEventId: 'nfl:46236', serverId: '1'});
  assert.ok(operation); t.after(() => operation.cancel());
  let result: unknown = 'pending';
  void operation.promise.then((value: unknown) => { result = value; });
  harness.window().webContents.emit('dom-ready'); await flush(); harness.tick(); await flush();
  assert.equal(result, 'pending');
  selection.resolve(true); await flush(); harness.tick(); await flush();
  assert.deepEqual(result, { ...incomplete, reason: 'unverified', player: { url, referer: url } });
});

test('probe retains the complete capture allowance for the same owned blob player', async t => {
  const { root, player } = selectedTree();
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'probe');
  assert.ok(operation); t.after(() => operation.cancel());
  let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
  harness.tick(); await flush(); harness.tick(); await flush();
  assert.equal(result, 'pending');
  harness.deadline();
  assert.deepEqual(await operation.promise, { ...incomplete, player: { url: player.frame.url, referer: root.frame.url } });
});

test('captured media wins while an early document inspection is still pending', async t => {
  const { root, player } = selectedTree();
  const media = 'https://media.example/game.m3u8';
  const original = player.frame.executeJavaScript;
  const inspection = Promise.withResolvers<unknown>();
  let inspections = 0;
  player.frame.executeJavaScript = async code => ++inspections === 1 ? inspection.promise : original(code);
  player.element.currentSrc = media;
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'playback');
  assert.ok(operation); t.after(() => operation.cancel());
  let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
  harness.tick(); await flush();
  harness.media(player.frame, media); await flush();
  assert.deepEqual(result, { url: media, referer: player.frame.url, userAgent: 'Observer test',
    requestReferer: player.frame.url, origin: undefined,
    player: { url: player.frame.url, referer: root.frame.url } });
  inspection.resolve({ kind: 'media', sources: [] }); await flush();
  assert.equal(await operation.promise, result);
});

test('observed media finishes its ownership inspection before a document fallback can win', async t => {
  const { root, player } = selectedTree();
  const media = 'https://media.example/game.m3u8';
  player.element.currentSrc = media;
  const original = player.frame.executeJavaScript;
  const inspection = Promise.withResolvers<unknown>();
  let inspections = 0;
  player.frame.executeJavaScript = async code => ++inspections === 1 ? inspection.promise : original(code);
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'playback');
  assert.ok(operation); t.after(() => operation.cancel());
  let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
  harness.media(player.frame, media); await flush(); harness.tick(); await flush();
  assert.equal(result, 'pending');
  inspection.resolve({ kind: 'media', sources: [media] }); await flush();
  assert.ok(result && typeof result === 'object' && 'url' in result);
  assert.equal(result.url, media);
});

for (const purpose of ['playback', 'verification'] as const)
for (const denied of ['unknown', 'hidden', 'duplicate', 'detached', 'changed', 'reparented', 'late-duplicate', 'script-failed'] as const)
  test(`${denied} player ownership cannot produce an early handoff during ${purpose}`, async t => {
    const { root, player } = selectedTree();
    const inspection = Promise.withResolvers<unknown>();
    if (denied === 'unknown') {
      player.frame.url = 'https://unrecognized.example/watch'; root.element.src = player.frame.url;
    }
    if (denied === 'hidden') player.style.opacity = '0';
    if (denied === 'duplicate') root.frame.framesInSubtree.push({ ...player.frame });
    if (['detached', 'changed', 'reparented', 'late-duplicate'].includes(denied))
      player.frame.executeJavaScript = () => inspection.promise;
    if (denied === 'script-failed') player.frame.executeJavaScript = async () => { throw new Error('frame disposed'); };
    const harness = createHarness(root.frame);
    const operation = harness.observer.observe(root.frame.url, purpose);
    assert.ok(operation); t.after(() => operation.cancel());
    let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
    harness.tick(); await flush();
    if (denied === 'detached') root.frame.framesInSubtree = [root.frame];
    if (denied === 'changed') player.frame.url += '?changed=1';
    if (denied === 'reparented') player.frame.parent = undefined;
    if (denied === 'late-duplicate') root.frame.framesInSubtree.push({ ...player.frame });
    inspection.resolve({ kind: 'media', sources: [] }); await flush();
    assert.equal(result, 'pending');
    assert.equal(harness.window().isDestroyed(), false);
  });

for(const change of ['hidden','changed','disconnected'] as const)
  test(`parent ${change} during child inspection cannot hand off stale player ownership`,async t=>{
    const {root,player}=selectedTree();
    const inspection=Promise.withResolvers<unknown>();
    player.frame.executeJavaScript=()=>inspection.promise;
    const harness=createHarness(root.frame);
    const operation=harness.observer.observe(root.frame.url,'playback');assert.ok(operation);
    t.after(()=>operation.cancel());
    let result:unknown='pending';void operation.promise.then((value:unknown)=>{result=value;});
    harness.tick();await flush();
    if(change==='hidden')root.style.opacity='0';
    if(change==='changed')root.element.src='https://embed.st/embed/basketball/other/1';
    if(change==='disconnected')root.element.isConnected=false;
    inspection.resolve({kind:'media',sources:[]});await flush();
    assert.equal(result,'pending');
    assert.equal(harness.window().isDestroyed(),false);
  });

test('a hung early inspection stays single-flight and cannot outlive cancellation or claim a reused slot', async t => {
  const { root, player } = selectedTree();
  const inspection = Promise.withResolvers<unknown>();
  let inspections = 0;
  player.frame.executeJavaScript = () => { inspections++; return inspection.promise; };
  const harness = createHarness(root.frame);
  const operation = harness.observer.observe(root.frame.url, 'playback');
  assert.ok(operation); t.after(() => harness.observer.stop());
  for (let tick = 0; tick < 5; tick++) { harness.tick(); await flush(); }
  assert.equal(inspections, 1);
  operation.cancel(); assert.equal(await operation.promise, null);
  const next = harness.observer.observe(root.frame.url, 'probe'); assert.ok(next);
  let result: unknown = 'pending'; void next.promise.then((value: unknown) => { result = value; });
  inspection.resolve({ kind: 'media', sources: [] }); await flush();
  assert.equal(result, 'pending');
  assert.equal(harness.window().isDestroyed(), false);
});

test('an activated player remains eligible for early handoff on the existing timer', async t => {
  const url = 'https://ch.aianimalvibes.com/football/728';
  const player = documentFrame(url, 'video', 'blob:https://ch.aianimalvibes.com/player');
  const original = player.frame.executeJavaScript;
  let ready = false;
  player.frame.executeJavaScript = async code => {
    if (code.includes('button[aria-label="playpause"]')) { ready = true; return true; }
    return ready ? original(code) : null;
  };
  const harness = createHarness(player.frame);
  const operation = harness.observer.observe(url, 'playback'); assert.ok(operation);
  t.after(() => operation.cancel());
  let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
  harness.tick(); await flush();
  assert.equal(result, 'pending');
  harness.tick(); await flush();
  assert.deepEqual(result, { ...incomplete, reason: 'unverified', player: { url, referer: url } });
});

for (const flow of ['embedded-event', 'streameast-selection'] as const)
  test(`${flow} retains its existing asynchronous selection gate and deadline`, async t => {
    const { root } = selectedTree();
    const harness = createHarness(root.frame);
    const operation = flow === 'embedded-event'
      ? harness.observer.observe(root.frame.url, 'playback', { url: 'https://dudestream1.com/cfb1/', kind: 'dudestream' })
      : harness.observer.observe(root.frame.url, 'playback', undefined, { playerUrl: null });
    assert.ok(operation); t.after(() => operation.cancel());
    let result: unknown = 'pending'; void operation.promise.then((value: unknown) => { result = value; });
    harness.tick(); await flush(); harness.tick(); await flush();
    assert.equal(result, 'pending');
    assert.equal(harness.window().isDestroyed(), false);
  });
