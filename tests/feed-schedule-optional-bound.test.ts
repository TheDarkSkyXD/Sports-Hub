import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFixtureSchedule, SCHEDULES} from '../lib/football/adapters/schedule.ts';
import type {ScheduleProgress} from '../lib/football/domain/ports.ts';
import {enqueueSchedule, waitForSchedule} from './schedule-fixture.ts';

const at = Date.parse('2026-10-02T18:00:00Z');

test('history and future completion retain the current HTTP observation time', async () => {
  const fixture = createFixtureSchedule();
  const progress: ScheduleProgress[] = [];
  enqueueSchedule(fixture, SCHEDULES[0], at, url => ({
    body: JSON.stringify({events: []}),
    ...(url.searchParams.get('dates') === '20261002' ? {} : {gate: 'optional'}),
  }));
  const pending = fixture.readSchedule(SCHEDULES[0], at, new AbortController().signal, result => progress.push(result));
  try {
    await waitForSchedule(() => progress.length === 1);
    const observedAt = progress[0].at;
    assert.equal(observedAt, at, 'Fixture observations use the supplied clock domain');
    await new Promise<void>(resolve => setTimeout(resolve, 100));
    fixture.releaseFixtureGate('optional');
    const final = await pending;
    assert.equal(progress[1].at, observedAt, 'History progress must retain current HTTP completion time');
    assert.equal(final.at, observedAt, 'Final enrichment must retain current HTTP completion time');
  } finally {
    fixture.releaseFixtureGate('optional');
    await pending;
    fixture.close();
  }
});

test('a held optional horizon settles within its shared 30-second bound and permits another current read', async () => {
  const fixture = createFixtureSchedule();
  const progress: ScheduleProgress[] = [];
  const event = {id: '100', date: new Date(at).toISOString(), status: {type: {state: 'in'}}, competitions: [{competitors: [
    {homeAway: 'home', team: {id: '25', displayName: 'San Francisco 49ers'}, score: '7'},
    {homeAway: 'away', team: {id: '7', displayName: 'Denver Broncos'}, score: '0'},
  ]}]};
  enqueueSchedule(fixture, SCHEDULES[0], at, url => ({
    body: JSON.stringify({events: url.searchParams.get('dates') === '20261002' ? [event] : []}),
    ...(url.searchParams.get('dates') === '20261002' ? {delayMs: 2000} : {gate: 'optional'}),
  }));
  const started = performance.now();
  const pending = fixture.readSchedule(SCHEDULES[0], at, new AbortController().signal, result => progress.push(result));
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  try {
    await waitForSchedule(() => progress.length === 1);
    const final = await Promise.race([
      pending,
      new Promise<never>((_resolve, reject) => {
        watchdog = setTimeout(() => reject(new Error('Optional horizon did not settle within 31 seconds')), 31_000 - (performance.now() - started));
      }),
    ]);
    assert.ok(performance.now() - started < 31_000);
    assert.deepEqual(final.games.map(game => [game.id, game.lifecycle, 'home' in game ? game.home.score : undefined]), [['100', 'live', '7']]);
    assert.deepEqual(final.history, {kind: 'failed', day: '20261001', reason: 'timeout'});
    assert.deepEqual(final.horizonErrors, Array.from({length: 7}, (_, index) => `2026100${index + 3}:timeout`));
    assert.ok(fixture.fixtureCancels().some(url => new URL(url).searchParams.get('dates')! > '20261002'));
    assert.equal(final.at, progress[0].at);
    enqueueSchedule(fixture, SCHEDULES[0], at + 30_000, () => ({events: []}));
    const next = await fixture.readSchedule(SCHEDULES[0], at + 30_000, new AbortController().signal);
    assert.equal(next.history, undefined);
    assert.equal(next.horizonErrors, undefined);
    assert.equal(fixture.fixtureRequests().filter(request => new URL(request.url).searchParams.get('dates') === '20261002').length, 2);
  } finally {
    clearTimeout(watchdog);
    fixture.releaseFixtureGate('optional');
    await pending;
    fixture.close();
  }
});

test('current games publish while optional kickoff supplementation is held', async () => {
  const fixture = createFixtureSchedule();
  const progress: ScheduleProgress[] = [];
  const event = {id: '401858236', status: {type: {state: 'pre', name: 'STATUS_SCHEDULED'}}, competitions: [{competitors: [
    {homeAway: 'away', team: {id: '2083', displayName: 'Bucknell'}},
    {homeAway: 'home', team: {id: '221', displayName: 'Pittsburgh'}},
  ]}]};
  enqueueSchedule(fixture, SCHEDULES[1], at, url => ({events: url.searchParams.get('dates') === '20261002' ? [event] : []}));
  for (let index = 0; index < 3; index++) fixture.enqueueFixture({
    url: 'https://cdn.espn.com/core/college-football/scoreboard?xhr=1&limit=500&group=80',
    body: JSON.stringify({content: {sbData: {events: []}}}), gate: 'supplement',
  });
  const pending = fixture.readSchedule(SCHEDULES[1], at, new AbortController().signal, result => progress.push(result));
  try {
    await waitForSchedule(() => progress.length > 0);
    assert.deepEqual(progress[0].games.map(game => [game.id, game.lifecycle]), [['ncaaf-401858236', 'scheduled']]);
  } finally {
    fixture.releaseFixtureGate('supplement');
    await pending;
    fixture.close();
  }
});
