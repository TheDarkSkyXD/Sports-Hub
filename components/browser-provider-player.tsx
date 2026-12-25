'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, LoaderCircle, RefreshCw } from 'lucide-react';
import { PlaybackDispositionSchema, PlaybackSchema, type PlaybackDisposition, type CandidateSummary, type Command, type Playback, type Session } from '@/lib/football/shared';
import type { QualityPreference } from '@/lib/playback-quality';
import type { Feed } from '@/lib/sunday';
import { ManagedPlayer } from './managed-player';
import { ServerControls } from './server-controls';

type Props = {
  gameId: string;
  initialCandidateId?: string;
  availableCandidates?: CandidateSummary[];
  manualFeed?: Feed;
  graceEndsAt?: number;
  focused: boolean;
  audible: boolean;
  volume: number;
  defaultQuality: QualityPreference;
  playing: boolean;
  onPlayingChange: (playing: boolean) => void;
  onAudibleChange: (audible: boolean) => void;
  onVolumeChange: (volume: number) => void;
  onFocus?: () => void;
};

async function readError(response: Response): Promise<{ message: string; disposition?:PlaybackDisposition }> {
  try {
    const body: unknown = await response.json();
    if (body && typeof body === 'object' && 'error' in body && typeof body.error === 'string') {
      const disposition=PlaybackDispositionSchema.safeParse('disposition' in body?body.disposition:undefined);
      return {
        message: body.error,
        disposition: disposition.success?disposition.data:undefined,
      };
    }
  }
  catch {}
  return { message: `Playback request failed (${response.status}).` };
}

class PlaybackRequestError extends Error {
  constructor(message: string, readonly status: number, readonly disposition?:PlaybackDisposition) { super(message); }
}

function isTransientRequestError(error: unknown): boolean {
  return !(error instanceof PlaybackRequestError) || error.status === 408 || error.status === 429 || error.status >= 500;
}

type SessionCommand=Extract<Command,{kind:'session'}>;
type SessionChange=((
  {candidateId:NonNullable<SessionCommand['candidateId']>;next?:never;failure?:never;retry?:never;deferred?:never}|
  {next:true;candidateId?:never;failure?:never;retry?:never;deferred?:never}|
  {failure:true;candidateId?:never;next?:never;retry?:never;deferred?:never}|
  {retry:true;deferred?:SessionCommand['deferred'];candidateId?:never;next?:never;failure?:never}|
  {candidateId?:never;next?:never;failure?:never;retry?:never;deferred?:never}
)&{ended?:never}|{ended:true;candidateId?:never;next?:never;failure?:never;retry?:never;deferred?:never})&{origin?:Pick<Session,'id'|'candidateId'|'generation'>};
type ReconcileIntent = { changes: SessionChange; priorId: string; generation:number; kind: 'rejected' | 'uncertain' };
function changePriority(change: SessionChange): number {
  return change.candidateId || change.next ? 3 : change.retry ? 2 : change.failure || change.ended ? 1 : 0;
}

async function updateSession(session: Session, changes: SessionChange = {}): Promise<Playback> {
  const response = await fetch('/api/playback', {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ kind: 'session', sessionId: session.id, generation: session.generation,
      candidateId:changes.candidateId,next:changes.next,failure:changes.failure??false,retry:changes.retry??false,
      deferred:changes.deferred,ended:changes.ended } satisfies SessionCommand),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) { const failure = await readError(response); throw new PlaybackRequestError(failure.message, response.status, failure.disposition); }
  const parsed = PlaybackSchema.safeParse(await response.json());
  if (!parsed.success) throw new Error('The player returned an invalid playback.');
  return parsed.data;
}

export function BrowserProviderPlayer({ gameId, initialCandidateId, availableCandidates = [], manualFeed, graceEndsAt, focused, audible, volume, defaultQuality, playing, onPlayingChange, onAudibleChange, onVolumeChange, onFocus }: Props) {
  const [playback, setPlayback] = useState<Playback | null>(null);
  const [message, setMessage] = useState('Finding your game…');
  const [endedReason, setEndedReason] = useState<'final' | 'media' | null>(null);
  const ended = endedReason !== null;
  const [retry, setRetry] = useState(0);
  const [requestedCandidateId, setRequestedCandidateId] = useState(initialCandidateId);
  const [retryAfter, setRetryAfter] = useState<{at:number} | null>(null);
  const sessionRef = useRef<Session | null>(null);
  const ownedSession = useRef<Session | null>(null);
  const inFlight = useRef(false);
  const pendingChange = useRef<SessionChange | null>(null);
  const reconcileIntent = useRef<ReconcileIntent | null>(null);
  const changeRef = useRef<(changes: SessionChange) => Promise<void>>(async () => {});
  const intent = useRef<{ key: string; requestId: string } | null>(null);
  const rejectedInitialCandidate = useRef(false);
  const ownedKey = useRef<string | null>(null);
  const graceRef = useRef(graceEndsAt);
  const fixedDeadline = useRef<number | null>(graceEndsAt ?? null);
  const openFailures = useRef(0);
  const transportFailures = useRef(0);
  const commandSerial = useRef(0);
  const openTimer = useRef<number | null>(null);
  const commandTimer = useRef<number | null>(null);
  useEffect(() => { graceRef.current = graceEndsAt; if (graceEndsAt !== undefined) fixedDeadline.current = graceEndsAt; }, [graceEndsAt]);
  const acceptPlayback=useCallback((value:Playback)=>{
    sessionRef.current=value.session;
    ownedSession.current=value.session;
    if(value.session.graceEndsAt!==null)fixedDeadline.current=value.session.graceEndsAt;
    setPlayback(value);
    setRetryAfter(value.display.kind==='checking'?{at:value.display.retryAt}:null);
    setEndedReason(value.display.kind==='ended'?value.display.reason:null);
    setMessage('');
  },[]);

  const reopen = useCallback((reason = 'Reconnecting to your game…') => {
    const pending = pendingChange.current;
    if (pending && changePriority(pending)>0 && (!reconcileIntent.current || changePriority(pending) >= changePriority(reconcileIntent.current.changes))) {
      reconcileIntent.current = { changes: pending, priorId: sessionRef.current?.id || '',generation:sessionRef.current?.generation??-1, kind: 'rejected' };
    }
    sessionRef.current = null;
    pendingChange.current = null;
    commandSerial.current++;
    if (commandTimer.current !== null) { window.clearTimeout(commandTimer.current); commandTimer.current = null; }
    setPlayback(null);
    setRetryAfter(null);
    setMessage(reason);
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    const delays = [1000, 2000, 5000, 10000, 30000, 60000];
    const delay = delays[Math.min(openFailures.current++, delays.length - 1)];
    openTimer.current = window.setTimeout(() => { openTimer.current = null; setRetry(value => value + 1); }, delay);
  }, []);

  useEffect(() => {
    const key = `${gameId}:${!!manualFeed}`;
    ownedKey.current = key;
    fixedDeadline.current = graceRef.current ?? null;
    openFailures.current = 0;
    transportFailures.current = 0;
    return () => {
      ownedKey.current = null;
      reconcileIntent.current = null;
      if (openTimer.current !== null) window.clearTimeout(openTimer.current);
      if (commandTimer.current !== null) window.clearTimeout(commandTimer.current);
      const session = ownedSession.current;
      sessionRef.current = null;
      ownedSession.current = null;
      if (session?.gameId === gameId) void fetch(`/api/playback?session=${encodeURIComponent(session.id)}`, { method: 'DELETE', keepalive: true });
    };
  }, [gameId, manualFeed]);

  useEffect(() => {
    let active = true;
    const key = `${gameId}:${!!manualFeed}`;
    if (intent.current?.key !== key) intent.current = { key, requestId: crypto.randomUUID() };
    const requestId = intent.current.requestId;
    inFlight.current = false;
    pendingChange.current = null;
    const body = JSON.stringify({ kind: 'open', gameId, manual: !!manualFeed, requestId,
      ...(!manualFeed && requestedCandidateId ? { initialCandidateId: requestedCandidateId } : {}) });
    const open = window.setTimeout(() => {
      setEndedReason(null);
      if (!openFailures.current) setMessage('Finding your game…');
      setPlayback(null);
      setRetryAfter(null);
      void fetch('/api/playback', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal: AbortSignal.timeout(15000) }).then(async response => {
      if (!response.ok) { const failure = await readError(response); throw new PlaybackRequestError(failure.message,response.status,failure.disposition); }
      const parsed = PlaybackSchema.safeParse(await response.json());
      if (!parsed.success) throw new Error('The player returned an invalid playback.');
      if (!active) {
        if (ownedKey.current !== key) void fetch(`/api/playback?session=${encodeURIComponent(parsed.data.session.id)}`, { method: 'DELETE', keepalive: true });
        return;
      }
      openFailures.current = 0;
      transportFailures.current = 0;
      if (ownedSession.current && ownedSession.current.id !== parsed.data.session.id) void fetch(`/api/playback?session=${encodeURIComponent(ownedSession.current.id)}`, { method: 'DELETE', keepalive: true });
      acceptPlayback(parsed.data);
      const replay = reconcileIntent.current;
      reconcileIntent.current = null;
      if (replay?.priorId === parsed.data.session.id && replay.generation===parsed.data.session.generation && replay.kind === 'rejected') {
        void changeRef.current(replay.changes);
      }
    }).catch(error => {
      if (!active) return;
      if(error instanceof PlaybackRequestError&&error.disposition){
        const disposition=error.disposition;
        if(disposition.kind==='ended'){setEndedReason(disposition.reason);return;}
        if(disposition.kind==='reject'){
          rejectedInitialCandidate.current=!!requestedCandidateId;
          setMessage(error.message);setPlayback(null);return;
        }
        if(disposition.kind==='wait'){
          setMessage(error.message);
          openTimer.current=window.setTimeout(()=>{openTimer.current=null;setRetry(value=>value+1);},Math.max(0,disposition.retryAt-Date.now()));
          return;
        }
      }
      reopen();
    }); }, 0);
    return () => {
      active = false;
      window.clearTimeout(open);
    };
  }, [gameId, requestedCandidateId, manualFeed, retry, reopen, acceptPlayback]);

  useEffect(() => {
    if (!playback || ended) return;
    const timer = window.setInterval(() => { if (sessionRef.current && !inFlight.current) void changeRef.current({}); }, 30000);
    return () => window.clearInterval(timer);
  }, [playback, ended]);

  useEffect(() => {
    const deadline = graceEndsAt ?? playback?.session.graceEndsAt ?? fixedDeadline.current ?? ownedSession.current?.graceEndsAt;
    if (deadline === undefined || deadline === null) return;
    if(deadline<=Date.now())return;
    const timer = window.setTimeout(() => {if(sessionRef.current)void changeRef.current({});}, deadline-Date.now());
    return () => window.clearTimeout(timer);
  }, [graceEndsAt, playback]);

  useEffect(() => {
    if (!ended) return;
    const session = ownedSession.current;
    if (!session) return;
    sessionRef.current = null;
    ownedSession.current = null;
    void fetch(`/api/playback?session=${encodeURIComponent(session.id)}`, { method: 'DELETE', keepalive: true });
  }, [ended]);

  const change = useCallback(async (changes: SessionChange) => {
    const session = sessionRef.current;
    if(changes.origin&&(!session||session.id!==changes.origin.id||session.candidateId!==changes.origin.candidateId||
      session.generation!==changes.origin.generation))return;
    if (!session) {
      if (changes.candidateId || changes.retry) {
        if (!reconcileIntent.current || changePriority(changes) >= changePriority(reconcileIntent.current.changes)) reconcileIntent.current = { changes, priorId: '',generation:-1, kind: 'rejected' };
        if (openTimer.current !== null) { window.clearTimeout(openTimer.current); openTimer.current = null; }
        setRetry(value => value + 1);
      }
      return;
    }
    if(changePriority(changes)>0&&!changes.origin)changes={...changes,origin:{id:session.id,candidateId:session.candidateId,generation:session.generation}};
    if (inFlight.current) {
      if (!pendingChange.current || changePriority(changes) >= changePriority(pendingChange.current)) pendingChange.current = changes;
      return;
    }
    if (commandTimer.current !== null) { window.clearTimeout(commandTimer.current); commandTimer.current = null; }
    inFlight.current = true;
    const serial = ++commandSerial.current;
    try {
      const next = await updateSession(session, changes);
      if (sessionRef.current?.id !== session.id || next.session.generation < sessionRef.current.generation) return;
      transportFailures.current = 0;
      acceptPlayback(next);
    } catch (error) {
      if (sessionRef.current?.id === session.id) {
        if (error instanceof PlaybackRequestError && error.disposition) {
          const disposition=error.disposition;
          if(disposition.kind==='ended')setEndedReason(disposition.reason);
          else if(disposition.kind==='wait'){setMessage(error.message);setRetryAfter({at:disposition.retryAt});}
          else if(disposition.kind==='reject')setMessage(error.message);
          else {
            reopen();
          }
        } else {
          if (isTransientRequestError(error)) {
            const pending = pendingChange.current;
            if (changePriority(changes) === 0) {
              if (!pending) {
                const delays = [1000, 2000, 5000, 10000, 30000, 60000];
                const delay = delays[Math.min(transportFailures.current++, delays.length - 1)];
                commandTimer.current = window.setTimeout(() => {
                  commandTimer.current = null;
                  if (sessionRef.current?.id === session.id) void changeRef.current({});
                }, delay);
              }
            } else {
              if (!pending || changePriority(pending) <= changePriority(changes)) reconcileIntent.current = { changes, priorId: session.id,generation:session.generation, kind: 'uncertain' };
              openFailures.current = Math.max(openFailures.current, transportFailures.current++);
              reopen();
            }
          } else {
            setMessage(error instanceof Error ? error.message : 'Player unavailable.');
          }
        }
      }
    } finally {
      if (serial !== commandSerial.current) return;
      inFlight.current = false;
      const pending = pendingChange.current;
      pendingChange.current = null;
      if (pending && sessionRef.current?.id === session.id) void changeRef.current(pending);
    }
  }, [reopen, acceptPlayback]);
  useEffect(() => { changeRef.current = change; }, [change]);

  useEffect(() => {
    if (retryAfter === null || ended || !playback) return;
    let timer:number;
    const wake=()=>{
      const remaining=retryAfter.at-Date.now();
      if(remaining>0)timer=window.setTimeout(wake,remaining);
      else void change({});
    };
    timer=window.setTimeout(wake,Math.max(0,retryAfter.at-Date.now())||100);
    return () => window.clearTimeout(timer);
  }, [retryAfter, ended, playback, change]);

  const session = playback?.session;
  const candidate = playback?.selected;
  const feed = playback && manualFeed ? manualFeed : (session && candidate ? {
    url: `/api/stream/${encodeURIComponent(gameId)}/index.m3u8?session=${encodeURIComponent(session.id)}&candidate=${encodeURIComponent(candidate.id)}&generation=${session.generation}`,
    label: candidate.label,
  } : null);
  const currentFeed=(url:string)=>{
    if(url!==feed?.url)return false;
    if(manualFeed)return true;
    const current=sessionRef.current;
    return !!session&&!!candidate&&current?.id===session.id&&current.candidateId===candidate.id&&current.generation===session.generation;
  };
  const mediaChange=(url:string,changes:SessionChange)=>{
    if(!currentFeed(url)||!session)return;
    void change({...changes,origin:{id:session.id,candidateId:session.candidateId,generation:session.generation}});
  };
  const mediaDecoded=(url:string,evidence:import('@/lib/playback/advancing-video').AdvancingVideo)=>{
    if(manualFeed||!currentFeed(url)||!session||!candidate)return;
    void fetch('/api/playback',{
      method:'PATCH',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({kind:'playback-evidence',sessionId:session.id,candidateId:candidate.id,
        generation:session.generation,evidence}),
      signal:AbortSignal.timeout(10000),
    }).catch(()=>{});
  };

  return <div className="provider-player">
    <div className="provider-surface">
      {ended ? <div className="player-message"><AlertCircle/><strong>{endedReason === 'final' ? 'Game stream ended' : 'Game ended'}</strong><p>{endedReason === 'final' ? 'Playback ended after the game became final.' : 'The game has ended.'}</p></div>
        : retryAfter !== null ? <div className="player-message" role="status"><LoaderCircle className="spin"/><strong>Reconnecting</strong><p>Trying available streams automatically.</p></div>
        : feed ? <ManagedPlayer managed={!manualFeed} confirmRecovery={!manualFeed && (session?.generation ?? 0) > 0} feed={feed} focused={focused} audible={audible} volume={volume} defaultQuality={defaultQuality} playing={playing} startupTimeoutMs={candidate?.sourceIds.includes('sportsurge-v2') ? 75000 : undefined} onPlayingChange={onPlayingChange} onAudibleChange={onAudibleChange} onVolumeChange={onVolumeChange} onFocus={onFocus} onDecoded={manualFeed?undefined:mediaDecoded} onFatal={manualFeed ? undefined : url => mediaChange(url,{failure:true})} onDeferred={manualFeed ? undefined : (url,reason,details) => { if(reason!=='cancelled')mediaChange(url,{retry:true,deferred:{reason,phase:details?.phase,retryAfterMs:details?.retryAfterMs}}); }} onEnded={url => mediaChange(url,{ended:true})} onRetry={manualFeed ? undefined : url => mediaChange(url,{retry:true})} errorHint={message || 'This server is unavailable. Try again or switch to another listed server.'}/>
        : <div className="player-message">{message === 'Finding your game…' || message === 'Reconnecting to your game…' ? <LoaderCircle className="spin"/> : <AlertCircle/>}<strong>{message === 'Finding your game…' ? 'Opening the live player' : message === 'Reconnecting to your game…' ? 'Reconnecting' : 'Player unavailable'}</strong><p>{message}</p>{message !== 'Finding your game…' && <button className="button" onClick={() => { if (openTimer.current !== null) { window.clearTimeout(openTimer.current); openTimer.current = null; } if (rejectedInitialCandidate.current) { rejectedInitialCandidate.current = false; reconcileIntent.current = null; setRequestedCandidateId(undefined); } setRetry(value => value + 1); }}><RefreshCw size={14}/>Try again</button>}</div>}
    </div>
    {!manualFeed && <ServerControls candidates={playback?.candidates ?? availableCandidates} selectedCandidateId={session?.candidateId ?? requestedCandidateId ?? ''} disabled={ended} canSwitch={playback?.canSwitch??false} selectableCandidateIds={playback?.selectableCandidateIds??[]}
      onSelect={candidateId => { if (!sessionRef.current) { rejectedInitialCandidate.current = false; setRequestedCandidateId(candidateId); } void change({ candidateId }); }} onSwitch={() => {
        if (session) void change({next:true});
      }}/>}
  </div>;
}
