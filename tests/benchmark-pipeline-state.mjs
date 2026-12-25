import assert from 'node:assert/strict';
import {createHash, randomUUID} from 'node:crypto';
import {copyFileSync, mkdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {dirname, join, resolve} from 'node:path';
import {performance} from 'node:perf_hooks';
import {DatabaseSync} from 'node:sqlite';

const [input, collector, output, runsValue = '3'] = process.argv.slice(2);
const runs = Number(runsValue);
assert.ok(input && collector && output && Number.isSafeInteger(runs) && runs >= 1 && runs <= 20,
  'Usage: node tests/benchmark-pipeline-state.mjs <frozen.sqlite> <addon-directory> <output.json> [runs]');
const source = resolve(input);
const directory = resolve(dirname(output), `pipeline-replay-${randomUUID()}`);
mkdirSync(directory, {recursive: true});
process.env.SUNDAY_ROOM_COLLECTOR_DIR = resolve(collector);
const require = createRequire(import.meta.url);
const {createNativePipeline, pipelineDomain} = require('../native/collector/bridge.cjs');
const manifest = JSON.parse(readFileSync(join(collector, 'active.json'), 'utf8'));
const sources = JSON.parse(readFileSync(join(collector, 'source-registry.json'), 'utf8'));
const schedules = JSON.parse(pipelineDomain('defaultSchedules', '[]'));
const at = Math.floor(statSync(source).mtimeMs);
const samples = [];
const hashes = [];
let dataset;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key])]),
  );
  return value;
}
const hash = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

function copiedDatabase(name) {
  const path = join(directory, `${name}.sqlite`);
  copyFileSync(source, path);
  const reader = new DatabaseSync(path, {readOnly: true});
  const reclaimToken = reader.prepare('SELECT token FROM owner WHERE slot=1').get()?.token;
  reader.close();
  return {path, reclaimToken};
}
const config = reclaimToken => JSON.stringify({sources, schedules, browserCollectorsAvailable: true,
  probeConcurrency: 4, now: at, reclaimToken});

for (let round = 0; round < runs; round++) {
  const {path, reclaimToken} = copiedDatabase(`timing-${round}`);
  const measure = (stage, run) => {
    const started = performance.now(), cpu = process.cpuUsage();
    const value = run(), used = process.cpuUsage(cpu);
    samples.push({round, stage, wallMs: performance.now() - started, cpuMs: (used.user + used.system) / 1000,
      bytes: typeof value === 'string' ? Buffer.byteLength(value) : undefined});
    return value;
  };
  const pipeline = measure('open', () => createNativePipeline(path, config(reclaimToken)));
  let requestId = 0;
  const snapshot = (stage, clock, kind = 'sources') => {
    const wire = measure(stage, () => pipeline.step(JSON.stringify({kind: 'command', requestId: ++requestId,
      value: {kind}}), clock));
    const batch = measure(`${stage}-decode`, () => JSON.parse(wire));
    const reply = batch.replies.find(row => row.requestId === requestId)?.value;
    assert.equal(reply?.kind, kind);
    const view = reply.snapshot;
    hashes.push({round, stage, sha256: hash(view)});
    if (kind === 'sources') dataset = {games: view.games.length, sources: view.sources.length,
      candidates: view.games.reduce((sum, game) => sum + game.candidates.length, 0)};
  };
  snapshot('first-sources', at);
  for (let index = 0; index < 5; index++) snapshot('cached-sources', at);
  snapshot('cached-room', at, 'room-sources');
  snapshot('expired-sources', at + 15001);
  snapshot('expired-room', at + 15001, 'room-sources');
  const stopped = JSON.parse(pipeline.step(JSON.stringify({kind: 'command', requestId: ++requestId,
    value: {kind: 'stop'}}), at + 15001));
  assert.equal(stopped.replies.find(row => row.requestId === requestId)?.value.kind, 'ok');
}

const {path, reclaimToken} = copiedDatabase('write-count');
const counter = new DatabaseSync(path);
const observations = counter.prepare('SELECT COUNT(*) AS n FROM observations').get().n;
const beforeMatches = hash(counter.prepare('SELECT id,result FROM observations ORDER BY id').all()
  .map(row => ({id: row.id, result: JSON.parse(row.result)})));
counter.exec('CREATE TABLE replay_writes (n INTEGER); INSERT INTO replay_writes VALUES (0); CREATE TRIGGER replay_observation_update AFTER UPDATE ON observations BEGIN UPDATE replay_writes SET n=n+1; END;');
const pipeline = createNativePipeline(path, config(reclaimToken));
const observationUpdatesDuringOpen = counter.prepare('SELECT n FROM replay_writes').get().n;
const afterMatches = hash(counter.prepare('SELECT id,result FROM observations ORDER BY id').all()
  .map(row => ({id: row.id, result: JSON.parse(row.result)})));
pipeline.step(JSON.stringify({kind: 'command', requestId: 999, value: {kind: 'stop'}}), at);
counter.close();
const stages = [...new Set(samples.map(sample => sample.stage))].map(stage => {
  const rows = samples.filter(sample => sample.stage === stage);
  const values = rows.map(row => row.wallMs).sort((a, b) => a - b);
  return {stage, n: rows.length, minMs: values[0], medianMs: values[Math.floor(values.length / 2)],
    maxMs: values.at(-1), meanCpuMs: rows.reduce((sum, row) => sum + row.cpuMs, 0) / rows.length,
    bytes: rows[0].bytes};
});
const result = {at: new Date().toISOString(), source, fixtureClock: at, artifact: manifest.binarySha256,
  method: 'Independent copies of one frozen database. No external effects execute. Timed copies have no update trigger. A separate copy counts writes. Module loading occurs before timing.',
  runs, dataset, observations, observationUpdatesDuringOpen, beforeMatches, afterMatches, hashes, stages, samples};
writeFileSync(resolve(output), `${JSON.stringify(result, null, 2)}\n`);
console.log(JSON.stringify({artifact: result.artifact, dataset, observations, observationUpdatesDuringOpen, stages}));
