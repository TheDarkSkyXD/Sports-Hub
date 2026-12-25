import { isMatchupGame } from './football/shared.ts';
import { gameTiming } from './game-timing.ts';
import type { League, Game } from './football/shared.ts';
export type { Team, League, Game, LeagueFeedStatus, Board } from './football/shared.ts';
export type Feed = { url: string; label: string };
export const LEAGUES = {
  nfl: { label: 'NFL' },
  ncaaf: { label: 'NCAA' },
  nba: { label: 'NBA' },
  wnba: { label: 'WNBA' },
  nhl: { label: 'NHL' },
  mlb: { label: 'MLB' },
  f1: { label: 'F1' },
  'nascar-cup':{label:'NASCAR Cup'},
  'nascar-truck':{label:'NASCAR Trucks'},
  motogp:{label:'MotoGP'},
  motorsport:{label:'Motorsport'},
  ufc:{label:'UFC'},
  boxing:{label:'Boxing'},
  wwe:{label:'WWE'},
  tna:{label:'TNA'},
  aew:{label:'AEW'},
  wrestling:{label:'Other wrestling'},
} satisfies Record<League, { label: string }>;
export function isBasketballLeague(league: League): boolean { return league === 'nba' || league === 'wnba'; }
export function validGameId(value: unknown): value is string { return typeof value === 'string' && /^(?:\d{1,20}|source-\d{1,20}|redzone|(?:ncaaf|nba|wnba|nhl|mlb|f1|nascar-cup|nascar-truck|motogp|motorsport|ufc|boxing|wwe|tna|aew|wrestling)-\d{1,20}|ncaaf-source-\d{1,20})$/.test(value); }
export function validFeedUrl(input: string): string | null {
  try { const url = new URL(input.trim()); return (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname))) && !url.username && !url.password ? url.href : null; } catch { return null; }
}
export function priority(game: Game): number { return (game.status === 'in' ? 100 : game.status === 'pre' ? 30 : 0) + (isMatchupGame(game)?(game.redzone ? 60 : 0) + (game.status === 'in' && Math.abs(Number(game.home.score) - Number(game.away.score)) <= 8 ? 15 : 0):0); }

export function sortGamesForDisplay<T extends Pick<Game, 'date' | 'status' | 'lifecycle'>>(games: readonly T[], now: number): T[] {
  const today = new Date(now).toDateString();
  const ranked = games.map((game, index) => {
    const timing = gameTiming(game, null);
    const start = timing.kind === 'unavailable' ? null : timing.start;
    const isToday = start !== null && new Date(start).toDateString() === today;
    const isFinal = game.lifecycle === 'final' || game.status === 'post';
    const rank = game.status === 'in' ? 0 : isToday ? (isFinal ? 2 : 1) : isFinal ? (start === null ? 6 : 5) : start === null ? 4 : 3;
    return { game, index, rank, start };
  });
  ranked.sort((a, b) => a.rank - b.rank || (a.rank === 5 ? (b.start ?? 0) - (a.start ?? 0) : (a.start ?? Infinity) - (b.start ?? Infinity)) || a.index - b.index);
  return ranked.map(({ game }) => game);
}
