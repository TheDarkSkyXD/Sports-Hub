import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import ffmpeg from 'ffmpeg-static';
import { screenVideo } from '../native/collector/bridge.cjs';

const sample = (name: string) => readFileSync(new URL('../.storybook/public/media/' + name, import.meta.url));

test('native screening decodes changing frames from direct and fragmented media without claiming playback', async () => {
  const signal = new AbortController().signal;
  for (const bytes of [
    sample('sample.mpegts'), sample('sample.mp4'), sample('sample.flv'),
    Buffer.concat([sample('init-stream0.m4s'), sample('chunk-stream0-00004.m4s')]),
  ]) {
    const result = await screenVideo(bytes, true, signal);
    assert.equal(result.status, 'motion', JSON.stringify(result));
    assert.ok(result.frames >= 3 && result.spanMs >= 250);
    assert.equal(result.bytes, bytes.length);
    assert.equal('proof' in result, false);
  }
});

test('advancing timestamps on an unchanging picture are distinct from moving video', async () => {
  assert.ok(ffmpeg);
  const frozen = execFileSync(ffmpeg, [
    '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=color=gray:size=320x180:rate=24',
    '-t', '3', '-c:v', 'libx264', '-threads', '1', '-f', 'mpegts', 'pipe:1',
  ], { windowsHide: true, timeout: 10_000 });
  const result = await screenVideo(frozen, true, new AbortController().signal);
  assert.equal(result.status, 'still', JSON.stringify(result));
  assert.ok(result.spanMs >= 1500);
});

test('a non-media reply fails fast while an incomplete sample stays inconclusive', async () => {
  const signal = new AbortController().signal;
  const page = await screenVideo(Buffer.from('<!doctype html><html><body>Offline</body></html>'), true, signal);
  assert.equal(page.status, 'invalid');
  assert.equal(page.frames, 0);
  const partial = await screenVideo(sample('sample.mp4').subarray(0, 400), false, signal);
  assert.equal(partial.status, 'unknown');
  const junk = await screenVideo(Buffer.alloc(4096), true, signal);
  assert.equal(junk.status, 'invalid');
  const oversized = await screenVideo(Buffer.alloc(2 * 1024 * 1024 + 1), false, signal);
  assert.equal(oversized.status, 'unknown');
});

test('a complete transport segment containing only the program tables skips video decoding', async () => {
  const signal = new AbortController().signal;
  const packets = sample('sample.mpegts');
  const tables = packets.subarray(188, 3 * 188);
  const empty = await screenVideo(tables, true, signal, true);
  assert.equal(empty.status, 'invalid');
  assert.equal(empty.next, 'player');
  assert.equal(empty.frames, 0);
  assert.equal((await screenVideo(tables, true, signal)).next, 'defer');
  assert.equal((await screenVideo(tables, true, signal, true, true)).next, 'confirm');
  assert.equal((await screenVideo(tables, false, signal, true)).status, 'unknown');
  assert.equal((await screenVideo(packets.subarray(3 * 188, 5 * 188), true, signal)).status, 'unknown');
});

test('aborting one native decode leaves a concurrent check usable', async () => {
  const abort = new AbortController();
  const bytes = sample('sample.mpegts');
  const cancelled = screenVideo(bytes, true, abort.signal);
  const other = screenVideo(bytes, true, new AbortController().signal);
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  await assert.rejects(screenVideo(bytes, true, abort.signal), { name: 'AbortError' });
  assert.equal((await other).status, 'motion');
});
