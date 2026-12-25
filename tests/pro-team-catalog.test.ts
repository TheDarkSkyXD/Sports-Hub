import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildCatalog } from '../scripts/generate-pro-team-catalog.mjs';

const nflUrl = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/teams?limit=1000';
const nbaUrl = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba/teams?limit=1000';
const mlbUrl = 'https://site.api.espn.com/apis/site/v2/sports/baseball/mlb/teams?limit=1000';
const generator = new URL('../scripts/generate-pro-team-catalog.mjs', import.meta.url);

function nflDirectory() {
  return {
    league: 'nfl', sourceUrl: nflUrl,
    payload: { sports: [{ id: '20', slug: 'football', uid: 's:20', leagues: [{
      id: '28', slug: 'nfl', uid: 's:20~l:28', teams: [
        { team: { id: '22', uid: 's:20~l:28~t:22', displayName: 'Arizona Cardinals', location: 'Arizona', shortDisplayName: 'Cardinals', abbreviation: 'ARI' } },
        { team: { id: '4', uid: 's:20~l:28~t:4', displayName: 'Cincinnati Bengals', location: 'Cincinnati', shortDisplayName: 'Bengals', abbreviation: 'CIN' } },
      ],
    }] }] },
  };
}

function nbaDirectory() {
  return {
    league: 'nba', sourceUrl: nbaUrl,
    payload: { sports: [{ id: '40', slug: 'basketball', uid: 's:40', leagues: [{
      id: '46', slug: 'nba', uid: 's:40~l:46', teams: [
        { team: { id: '1', uid: 's:40~l:46~t:1', displayName: 'Atlanta Hawks', location: 'Atlanta', shortDisplayName: 'Hawks', abbreviation: 'ATL' } },
      ],
    }] }] },
  };
}

test('builds exact provider aliases and provenance sorted by league then numeric provider ID', () => {
  const directories = [nflDirectory(), nbaDirectory()];
  const original = structuredClone(directories);
  const input = { directories, expectedCounts: { nfl: 2, nba: 1 } };
  const expected = [
    { id: 'espn:nba:1', league: 'nba', name: 'Atlanta Hawks', aliases: ['Atlanta Hawks', 'Atlanta', 'Hawks', 'ATL'], sourceUrl: nbaUrl },
    { id: 'espn:nfl:4', league: 'nfl', name: 'Cincinnati Bengals', aliases: ['Cincinnati Bengals', 'Cincinnati', 'Bengals', 'CIN'], sourceUrl: nflUrl },
    { id: 'espn:nfl:22', league: 'nfl', name: 'Arizona Cardinals', aliases: ['Arizona Cardinals', 'Arizona', 'Cardinals', 'ARI'], sourceUrl: nflUrl },
  ];
  assert.deepEqual(buildCatalog(input), expected);
  assert.deepEqual(directories, original);
  directories.reverse();
  directories.find(directory => directory.league === 'nfl')?.payload.sports[0].leagues[0].teams.reverse();
  assert.deepEqual(buildCatalog(input), expected);
  assert.deepEqual(original[0], nflDirectory());
});

test('deduplicates exact provider strings without inventing historical or nickname aliases', () => {
  const directory = {
    league: 'mlb', sourceUrl: mlbUrl,
    payload: { sports: [{ id: '1', slug: 'baseball', uid: 's:1', leagues: [{
      id: '10', slug: 'mlb', uid: 's:1~l:10', teams: [
        { team: { id: '11', uid: 's:1~l:10~t:11', displayName: 'Athletics', location: 'Athletics', shortDisplayName: 'Athletics', abbreviation: 'ATH', nickname: "A's" } },
      ],
    }] }] },
  };
  assert.deepEqual(buildCatalog({ directories: [directory], expectedCounts: { mlb: 1 } }), [
    { id: 'espn:mlb:11', league: 'mlb', name: 'Athletics', aliases: ['Athletics', 'ATH'], sourceUrl: mlbUrl },
  ]);
});

test('rejects absent, blank, and malformed required identity rather than publishing partial aliases', () => {
  const original = nflDirectory();
  const team = original.payload.sports[0].leagues[0].teams[0].team;
  for (const field of ['displayName', 'location', 'shortDisplayName', 'abbreviation']) {
    for (const invalid of [undefined, null, '', '  ', 17]) {
      const bad = structuredClone(original);
      Object.assign(bad.payload.sports[0].leagues[0].teams[0].team, { [field]: invalid });
      assert.throws(() => buildCatalog({ directories: [bad], expectedCounts: { nfl: 2 } }), /identity/, `${field}=${invalid}`);
    }
  }
  for (const invalid of ['', '0', '04', '-4', '4.5', 'NaN', '1:2', 22, null]) {
    const bad = structuredClone(original);
    Object.assign(bad.payload.sports[0].leagues[0].teams[0].team, { id: invalid });
    assert.throws(() => buildCatalog({ directories: [bad], expectedCounts: { nfl: 2 } }), /team-id/);
  }
  assert.equal(team.displayName, 'Arizona Cardinals');
});

test('rejects duplicate team IDs and duplicate or missing directories', () => {
  const duplicate = nflDirectory();
  duplicate.payload.sports[0].leagues[0].teams[1] = duplicate.payload.sports[0].leagues[0].teams[0];
  assert.throws(() => buildCatalog({ directories: [duplicate], expectedCounts: { nfl: 2 } }), /duplicate/);
  assert.throws(() => buildCatalog({ directories: [nflDirectory(), nflDirectory()], expectedCounts: { nfl: 2 } }), /duplicate/);
  assert.throws(() => buildCatalog({ directories: [nflDirectory()], expectedCounts: { nfl: 2, nba: 1 } }), /missing-directory/);
  assert.throws(() => buildCatalog({ directories: [nflDirectory()] }), /incomplete|missing-directory/);
});

test('rejects wrong sport, league, mixed namespaces, or unverified provenance', () => {
  const original = nflDirectory();
  for (const change of [
    { id: '37' }, { slug: 'nba' }, { uid: 's:20~l:37' },
  ]) {
    const bad = structuredClone(original);
    Object.assign(bad.payload.sports[0].leagues[0], change);
    assert.throws(() => buildCatalog({ directories: [bad], expectedCounts: { nfl: 2 } }), /league/);
  }
  for (const change of [{ id: '40' }, { slug: 'basketball' }, { uid: 's:40' }]) {
    const bad = structuredClone(original);
    Object.assign(bad.payload.sports[0], change);
    assert.throws(() => buildCatalog({ directories: [bad], expectedCounts: { nfl: 2 } }), /sport/);
  }
  for (const uid of ['s:40~l:46~t:22', 's:20~l:28~t:4', '', undefined]) {
    const bad = structuredClone(original);
    Object.assign(bad.payload.sports[0].leagues[0].teams[0].team, { uid });
    assert.throws(() => buildCatalog({ directories: [bad], expectedCounts: { nfl: 2 } }), /team-league/);
  }
  for (const sourceUrl of [nbaUrl, 'https://example.org/teams', nflUrl.replace('https:', 'http:')]) {
    assert.throws(() => buildCatalog({ directories: [{ ...original, sourceUrl }], expectedCounts: { nfl: 2 } }), /source/);
  }
  const extraLeague = structuredClone(original);
  extraLeague.payload.sports[0].leagues.push(original.payload.sports[0].leagues[0]);
  assert.throws(() => buildCatalog({ directories: [extraLeague], expectedCounts: { nfl: 2 } }), /league/);
  assert.throws(() => buildCatalog({ directories: [{ ...original, league: 'ncaaf' }], expectedCounts: { nfl: 2 } }), /league/);
});

test('fails closed on malformed hierarchy, count mismatches, and pagination metadata', () => {
  const original = nflDirectory();
  for (const payload of [null, {}, { sports: [] }, { sports: [{}] }, { sports: [{ leagues: [] }] }, { sports: [original.payload.sports[0], original.payload.sports[0]] }]) {
    assert.throws(() => buildCatalog({ directories: [{ ...original, payload }], expectedCounts: { nfl: 2 } }), /directory|sport|league/);
  }
  for (const expectedCount of [0, -1, 1.5, 1, 3, undefined]) {
    assert.throws(() => buildCatalog({ directories: [original], expectedCounts: { nfl: expectedCount } }), /count|incomplete/);
  }
  for (const metadata of [{ count: 3 }, { count: '2' }, { pageCount: 2 }, { pageCount: 0 }, { pageIndex: 2 }]) {
    for (const level of ['root', 'sport', 'league']) {
      const bad = structuredClone(original);
      const target = level === 'root' ? bad.payload : level === 'sport' ? bad.payload.sports[0] : bad.payload.sports[0].leagues[0];
      Object.assign(target, metadata);
      assert.throws(() => buildCatalog({ directories: [bad], expectedCounts: { nfl: 2 } }), /incomplete/);
    }
  }
  const complete = structuredClone(original);
  Object.assign(complete.payload, { count: 2, pageCount: 1, pageIndex: 1 });
  assert.deepEqual(buildCatalog({ directories: [complete], expectedCounts: { nfl: 2 } }).map(row => row.id), ['espn:nfl:4', 'espn:nfl:22']);
});

test('CLI refuses incomplete input without overwriting an existing output', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pro-team-catalog-'));
  try {
    const output = join(directory, 'catalog.json');
    await writeFile(output, 'preserve existing catalog\n');
    for (const league of ['nfl', 'nba', 'wnba', 'nhl', 'mlb']) {
      const fixture = nflDirectory();
      await writeFile(join(directory, `${league}.json`), JSON.stringify({ url: fixture.sourceUrl, payload: fixture.payload }));
    }
    const result = spawnSync(process.execPath, [fileURLToPath(generator), `--input-dir=${directory}`, `--output=${output}`], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /incomplete|league|source/);
    assert.equal(await readFile(output, 'utf8'), 'preserve existing catalog\n');
    assert.deepEqual((await readdir(directory)).filter(name => name.endsWith('.tmp')), []);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
