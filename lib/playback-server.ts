import { command } from './football/runtime/client';
import type { Command, Playback, PlaybackDisposition } from './football/shared';
import { validGameId } from './sunday';
import { revokeGeneration, revokeSession, touchStreamSession } from './stream-relay';

export type PlaybackResult<T> = { status: 200; value: T } | { status: number; error: string; retryAfter?: number; code?: 'drain-exhausted'; disposition?:PlaybackDisposition };
const validSessionId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value);

export async function resolvePlayback(gameId: unknown, manual = false, requestId: unknown, initialCandidateId?: unknown): Promise<PlaybackResult<Playback>> {
  if (!validGameId(gameId)) return { status: 400, error: 'Choose a valid game.' };
  if (typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestId)) return { status: 400, error: 'Invalid playback request.' };
  if (initialCandidateId !== undefined && (typeof initialCandidateId !== 'string' || initialCandidateId.length > 100 || !initialCandidateId.length))
    return { status: 400, error: 'Invalid playback request.' };
  const reply = await command({ kind: 'open', gameId, manual, requestId, initialCandidateId });
  if (reply.kind === 'error') return { status: reply.status, error: reply.message,disposition:reply.disposition };
  if (reply.kind !== 'playback') return { status: 502, error: 'Unexpected playback response.' };
  return { status: 200, value: reply.playback };
}

export async function updatePlayback(input: Extract<Command,{kind:'session'}>): Promise<PlaybackResult<Playback>> {
  const {sessionId,generation}=input;
  const reply = await command(input);
  if (reply.kind === 'error') {
    if (reply.status === 410) revokeSession(sessionId);
    return { status: reply.status, error: reply.message, retryAfter: reply.retryAfter, code: reply.code,disposition:reply.disposition };
  }
  if (reply.kind !== 'session') return { status: 502, error: 'Unexpected playback response.' };
  if (reply.session.generation !== generation) revokeGeneration(sessionId, reply.session.generation);
  if (reply.session.state === 'closed') revokeSession(sessionId);
  else touchStreamSession(sessionId,reply.session.generation);
  return { status: 200, value: {session:reply.session,candidates:reply.candidates,canSwitch:reply.canSwitch,
    selected:reply.selected,selectableCandidateIds:reply.selectableCandidateIds,display:reply.display} };
}

export async function closePlayback(sessionId: unknown): Promise<PlaybackResult<null>> {
  if (!validSessionId(sessionId)) return { status: 400, error: 'Invalid playback session.' };
  revokeSession(sessionId);
  const reply = await command({ kind: 'close', sessionId });
  if (reply.kind === 'error') return { status: reply.status, error: reply.message };
  if (reply.kind !== 'ok') return { status: 502, error: 'Unexpected playback response.' };
  return { status: 200, value: null };
}
