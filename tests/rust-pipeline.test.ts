import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativePipeline } from '../native/collector/bridge.cjs';
import { ReplySchema } from '../lib/football/shared.ts';

const at = Date.parse('2026-10-19T18:00:00Z');

test('the worker may reuse only its current inventory of the same scope', () => {
  const pipeline = createNativePipeline(':memory:', JSON.stringify({sources: [], schedules: [], now: at}));
  let requestId = 0;
  const read = (room: boolean, elapsed: number, previous?: number) => {
    const batch = JSON.parse(pipeline.step(JSON.stringify({
      kind: 'command', requestId: ++requestId, value: {kind: 'snapshot', room, previous},
    }), at + elapsed));
    const reply = batch.replies[0];
    assert.equal(reply.requestId, requestId);
    assert.ok(Number.isSafeInteger(reply.viewId));
    return {id: Number(reply.viewId), value: ReplySchema.parse(reply.value)};
  };
  const full = read(false, 0);
  assert.equal(full.value.kind, 'sources');
  assert.deepEqual(read(false, 1, full.id), {id: full.id, value: {kind: 'ok'}});
  const room = read(true, 2, full.id);
  assert.equal(room.value.kind, 'room-sources');
  assert.notEqual(room.id, full.id);
  assert.deepEqual(read(true, 3, room.id), {id: room.id, value: {kind: 'ok'}});
  const expired = read(false, 15_001, full.id);
  assert.equal(expired.value.kind, 'sources');
  assert.notEqual(expired.id, full.id);
  assert.equal(read(true, 15_002, room.id).value.kind, 'room-sources');
  pipeline.step(JSON.stringify({kind: 'command', requestId: ++requestId, value: {kind: 'stop'}}), at + 15_003);
});

test('the Rust owner returns the public board and closes without external adapters', () => {
  const pipeline = createNativePipeline(':memory:', JSON.stringify({ sources: [], schedules: [], now: at }));
  const batch = JSON.parse(pipeline.step(JSON.stringify({
    kind: 'command', requestId: 1, value: { kind: 'board' },
  }), at));
  const reply = ReplySchema.parse(batch.replies[0].value);
  assert.equal(batch.replies[0].requestId, 1);
  assert.equal(reply.kind, 'board');
  if (reply.kind !== 'board') assert.fail('Expected the public game board');
  assert.deepEqual(reply.board.games, []);
  assert.equal(reply.board.schemaVersion, 2);
  assert.deepEqual(batch.launch, []);
  const stopped = JSON.parse(pipeline.step(JSON.stringify({
    kind: 'command', requestId: 2, value: { kind: 'stop' },
  }), at));
  assert.deepEqual(stopped.replies, [{ requestId: 2, value: { kind: 'ok' } }]);
});
