import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { z } from 'zod';
import { createFixtureCollector, SourceFetchError, SOURCES } from '../lib/football/adapters/sources.ts';

const at = Date.parse('2026-10-08T21:10:00Z');
const catalog = readFileSync(new URL('./fixtures/broad-sources/livesportpro.json', import.meta.url), 'utf8');
const capturedEvent = z.array(z.object({ id: z.string(), title: z.string() }).passthrough()).parse(JSON.parse(catalog))
  .find(event => event.title === 'Buffalo Sabres vs Dallas Stars');
assert.ok(capturedEvent);

function catalogCase() {
  const collector = createFixtureCollector();
  const source = SOURCES.find(item => item.id === 'livesportpro');
  assert.ok(source);
  const observation = collector.parseListings(source, catalog, at).observations
    .find(item => item.title === capturedEvent.title);
  assert.ok(observation);
  const sources = Array.from({ length: 6 }, (_, index) => ({ source: 'golf', id: String(2123 + index) }));
  const event = { ...capturedEvent, sources };
  return { collector, observation, event };
}

function streamRow(source: string, id: string) {
  return { id, source, streamNo: 1, language: 'English', hd: true,
    embedUrl: `https://embed.st/embed/${source}/${id}/1` };
}

for (const failureKind of ['http', 'malformed', 'oversized'] as const) {
  test(`LiveSportPro keeps successful siblings and later batches after ${failureKind} failures`, async () => {
    const { collector, observation, event } = catalogCase();
    const requested: string[] = [];
    const players = await collector.resolvePlayers('401892458', observation, JSON.stringify(event),
      new AbortController().signal, async (url, signal) => {
        const id = url.slice(url.lastIndexOf('/') + 1);
        requested.push(id);
        if (id === '2124' || id === '2127') {
          if (failureKind === 'http') throw new SourceFetchError('http-503');
          if (failureKind === 'malformed') return '{broken-json';
          return JSON.stringify(Array.from({ length: 101 }, () => streamRow('golf', id)));
        }
        await new Promise<void>(resolve => setImmediate(resolve));
        signal.throwIfAborted();
        return JSON.stringify([streamRow('golf', id)]);
      });
    assert.deepEqual(requested, event.sources.map(source => source.id));
    assert.deepEqual(players.map(player => player.locator.provider === 'catalog-stream'
      ? player.locator.sourceId : null), ['2123', '2125', '2126', '2128']);
  });
}

test(`LiveSportPro rejects all-failed resolution with the original error`, async () => {
  const { collector, observation, event } = catalogCase();
  const failure = new SourceFetchError('http-429', 60_000);
  let reads = 0;
  await assert.rejects(collector.resolvePlayers('401892458', observation, JSON.stringify(event),
    new AbortController().signal, async () => { reads++; throw failure; }), error => error === failure);
  assert.equal(reads, event.sources.length);
});

test(`LiveSportPro keeps caller cancellation authoritative after a successful batch`, async () => {
  const { collector, observation, event } = catalogCase();
  const controller = new AbortController();
  const failure = new Error('caller canceled discovery');
  let reads = 0, canceled = 0;
  const pending = collector.resolvePlayers('401892458', observation, JSON.stringify(event), controller.signal,
    async (url, signal) => {
      if (++reads <= 4) return JSON.stringify([streamRow('golf', url.slice(url.lastIndexOf('/') + 1))]);
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () => { canceled++; reject(signal.reason); }, { once: true });
        if (reads === 6) controller.abort(failure);
      });
    });
  await assert.rejects(pending, error => error === failure);
  assert.equal(reads, 6);
  assert.equal(canceled, 2);
});

const tvappListing = { id: '2498915', title: 'Illinois vs Purdue', category: 'american-football',
  date: Date.parse('2026-10-03T19:30:00Z'), sources: [{ source: 'ultra', id: '2498915' }] };
const watch = 'https://tvapp1.pk/watch/2498915';
const page = `<link rel="canonical" href="${watch}"><meta property="og:url" content="${watch}">
  <meta property="og:title" content="Illinois vs Purdue - Live Stream Free in HD | TheTVApp">
  <meta name="description" content="Watch Illinois vs Purdue live stream free in HD on TheTVApp.">
  <div id="player-frame"></div>`;

test('TVApp rejects a failed catalog read with the original error', async () => {
  const collector = createFixtureCollector();
  const source = SOURCES.find(item => item.id === 'tvapp');
  assert.ok(source);
  const observation = collector.parseListings(source, JSON.stringify([tvappListing]), tvappListing.date).observations[0];
  assert.ok(observation);
  const failure = new SourceFetchError('http-429', 60_000);
  await assert.rejects(collector.tvappPlayers('ncaaf-401858472', observation, page,
    new AbortController().signal, async () => { throw failure; }), error => error === failure);
});
