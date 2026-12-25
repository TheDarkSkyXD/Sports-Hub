import assert from 'node:assert/strict';
import test from 'node:test';
import {wikisportProvider} from '../lib/playback/providers/wikisport.ts';

test('Wikisport skips expired millisecond URLs and pins media to the active stream', async () => {
  const player = 'https://in-stream.click/fslive.php?stream=game_32';
  const signed = (expiry: number) => `https://instreams.live/live/game_32/index.m3u8?e=${expiry}&st=${'a'.repeat(22)}`;
  const expired = signed(Date.now() - 60_000);
  const current = signed(Date.now() + 60_000);
  const reads: string[] = [];
  const provider = wikisportProvider(async input => {
    const url = String(input);
    reads.push(url);
    if (url === 'https://wikisport.info/0nhl/32.php') return new Response(`<iframe src="${player}"></iframe>`);
    if (url === player) return new Response(`const streamId = "game_32"; const streamUrls = ${JSON.stringify([expired, current])};`);
    return new Response('#EXTM3U');
  });
  const playback = await provider.open({provider: 'wikisport', section: '0nhl', playerId: '32'}, new AbortController().signal);
  try {
    assert.deepEqual(reads.slice(2), [current]);
    const media = current.replace('index.m3u8', '00001.ts');
    assert.ok(playback.root?.resolve(media, 'media'));
    for (const value of [media.replace('game_32', 'game_33'), media.replace('.live', '.pro'),
      expired.replace('index.m3u8', '00001.ts'), media + '&e=9999999999'])
      assert.equal(playback.root?.resolve(value, 'media'), null);
  } finally { playback.close(); }
});
