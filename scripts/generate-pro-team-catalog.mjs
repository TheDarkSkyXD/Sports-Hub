import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const catalogPath = resolve(root, 'lib/football/domain/pro-teams.generated.json');
const leagues = {
  nfl: { sport: 'football', sportId: '20', leagueId: '28', count: 32 },
  nba: { sport: 'basketball', sportId: '40', leagueId: '46', count: 30 },
  wnba: { sport: 'basketball', sportId: '40', leagueId: '59', count: 15 },
  nhl: { sport: 'hockey', sportId: '70', leagueId: '90', count: 32 },
  mlb: { sport: 'baseball', sportId: '1', leagueId: '10', count: 30 },
};
const expectedCounts = Object.fromEntries(Object.entries(leagues).map(([league, spec]) => [league, spec.count]));

function sourceUrl(league) {
  return `https://site.api.espn.com/apis/site/v2/sports/${leagues[league].sport}/${league}/teams?limit=1000`;
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function checkCompleteness(data, count, league) {
  for (const [key, expected] of Object.entries({ count, pageCount: 1, pageIndex: 1 })) {
    if (Object.hasOwn(data, key) && data[key] !== expected) throw new Error(`directory-incomplete-${league}-${key}`);
  }
}

export function buildCatalog({ directories, expectedCounts: counts = expectedCounts }) {
  if (!Array.isArray(directories) || !record(counts) || !Object.keys(counts).length) throw new Error('invalid-directory-input');
  for (const [league, count] of Object.entries(counts)) {
    if (!Object.hasOwn(leagues, league)) throw new Error(`invalid-league-${league}`);
    if (!Number.isInteger(count) || count < 1 || count >= 1000) throw new Error(`invalid-count-${league}`);
  }
  const seen = new Set();
  const rows = [];
  for (const input of directories) {
    const entry = record(input);
    const league = entry?.league;
    if (typeof league !== 'string' || !Object.hasOwn(leagues, league) || !Object.hasOwn(counts, league)) throw new Error(`invalid-league-${league}`);
    if (seen.has(league)) throw new Error(`duplicate-directory-${league}`);
    seen.add(league);
    if (entry.sourceUrl !== sourceUrl(league)) throw new Error(`invalid-source-${league}`);
    const spec = leagues[league];
    const data = record(entry.payload);
    if (!Array.isArray(data?.sports) || data.sports.length !== 1) throw new Error(`invalid-directory-${league}`);
    const sport = record(data.sports[0]);
    if (sport?.id !== spec.sportId || sport?.slug !== spec.sport || sport?.uid !== `s:${spec.sportId}`) throw new Error(`invalid-sport-${league}`);
    if (!Array.isArray(sport.leagues) || sport.leagues.length !== 1) throw new Error(`invalid-league-${league}`);
    const directory = record(sport.leagues[0]);
    const namespace = `s:${spec.sportId}~l:${spec.leagueId}`;
    if (directory?.id !== spec.leagueId || directory?.slug !== league || directory?.uid !== namespace) throw new Error(`invalid-league-${league}`);
    if (!Array.isArray(directory.teams) || directory.teams.length !== counts[league]) throw new Error(`directory-incomplete-${league}`);
    for (const metadata of [data, sport, directory]) checkCompleteness(metadata, directory.teams.length, league);
    const ids = new Set();
    for (const item of directory.teams) {
      const team = record(record(item)?.team);
      if (typeof team?.id !== 'string' || !/^[1-9]\d{0,19}$/.test(team.id)) throw new Error(`invalid-team-id-${league}`);
      if (team.uid !== `${namespace}~t:${team.id}`) throw new Error(`invalid-team-league-${league}-${team.id}`);
      if (ids.has(team.id)) throw new Error(`duplicate-team-${league}-${team.id}`);
      ids.add(team.id);
      const aliases = [team.displayName, team.location, team.shortDisplayName, team.abbreviation];
      if (aliases.some(value => typeof value !== 'string' || !value.trim())) throw new Error(`missing-identity-${league}-${team.id}`);
      rows.push({ id: `espn:${league}:${team.id}`, league, name: team.displayName, aliases: [...new Set(aliases)], sourceUrl: entry.sourceUrl });
    }
  }
  for (const league of Object.keys(counts)) if (!seen.has(league)) throw new Error(`missing-directory-${league}`);
  return rows.sort((a, b) => {
    if (a.league !== b.league) return a.league < b.league ? -1 : 1;
    const first = BigInt(a.id.split(':')[2]), second = BigInt(b.id.split(':')[2]);
    return first < second ? -1 : first > second ? 1 : 0;
  });
}

async function fetchDirectory(url) {
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000), headers: { Accept: 'application/json', 'User-Agent': 'SundayRoom/1.0' } });
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`catalog-http-${response.status}-${url}`);
  }
  return response.json();
}

async function publish(path, contents) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

async function main() {
  const options = new Map();
  for (const arg of process.argv.slice(2)) {
    const match = /^(--check)$|^(--input-dir|--output)=(.+)$/.exec(arg);
    const key = match?.[1] ?? match?.[2];
    if (!key || options.has(key)) throw new Error('usage: node scripts/generate-pro-team-catalog.mjs [--input-dir=PATH] [--output=PATH] [--check]');
    options.set(key, match[3] ?? true);
  }
  const inputDirectory = options.get('--input-dir');
  const directories = await Promise.all(Object.keys(leagues).map(async league => {
    if (inputDirectory) {
      const capture = JSON.parse(await readFile(resolve(inputDirectory, `${league}.json`), 'utf8'));
      return { league, sourceUrl: capture.url, payload: capture.payload };
    }
    const url = sourceUrl(league);
    return { league, sourceUrl: url, payload: await fetchDirectory(url) };
  }));
  const rows = buildCatalog({ directories });
  const contents = `${JSON.stringify(rows, null, 2)}\n`;
  const output = options.has('--output') ? resolve(options.get('--output')) : catalogPath;
  if (options.has('--check')) {
    if (await readFile(output, 'utf8') !== contents) throw new Error('catalog-out-of-date');
  } else {
    await publish(output, contents);
  }
  process.stdout.write(`${options.has('--check') ? 'Checked' : 'Generated'} ${rows.length} professional teams.\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error); process.exitCode = 1; });
}
