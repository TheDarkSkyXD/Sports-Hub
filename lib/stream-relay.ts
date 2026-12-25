import { randomBytes } from 'node:crypto';
import { hlsLayout } from '../native/collector/bridge.cjs';
export { validByteRange } from '../native/collector/bridge.cjs';
import { SESSION_LEASE_MS } from './football/domain/lifecycle.ts';
import type { CandidateLocator } from './football/shared.ts';
import { openProvider } from './playback/provider-registry.ts';
import type { PreparedVideo, prepareVideo } from './playback/verification-media.ts';
import type { ProviderPlayback, ProviderResource, ResourceKind } from './playback/provider.ts';
import {ProviderDeferredError,withPlaybackTrace} from './playback/provider.ts';

export type StreamGrant = {sessionId:string; candidateId:string; generation:number; gameId:string; purpose?:'verification'};

export class StreamPlaylistError extends Error {
  readonly reason:'invalid-media'|'unsupported';
  constructor(reason:'invalid-media'|'unsupported',message:string){super(message);this.name='StreamPlaylistError';this.reason=reason;}
}
type Resource = StreamGrant & {kind:ResourceKind; identity:string; resource:ProviderResource; usedAt:number};
type GenerationPlayback = ProviderPlayback & {preparation?: PreparedVideo};
type PlaybackState = {locator:CandidateLocator; opening?:Promise<GenerationPlayback>; openingController?:AbortController;
  waiters:number; playback?:GenerationPlayback; deadline?:number; deadlineTimer?:ReturnType<typeof setTimeout>;
  playerOpening?:Promise<PlayerCapability>;player?:PlayerCapability};
export type PlayerCapability={capability:string;close():void};
type Registry = {
  byToken:Map<string,Resource>; byResource:Map<string,string>;
  controllers:Map<string,AbortController>; controllerUsedAt:Map<string,number>;
  playbacks:Map<string,PlaybackState>; revoked:Map<string,number>; timer?:ReturnType<typeof setInterval>;
};
declare global {var sundayRoomStreamRegistry:Registry | undefined;}
const registry:Registry=globalThis.sundayRoomStreamRegistry ??= {
  byToken:new Map(),byResource:new Map(),controllers:new Map(),controllerUsedAt:new Map(),playbacks:new Map(),revoked:new Map(),
};
const IDLE_MS=5*60_000;
const MAX_RESOURCES=4096;
const grantKey=(grant:Pick<StreamGrant,'sessionId'|'generation'>)=>`${grant.sessionId}:${grant.generation}`;

function key(record:Pick<Resource,keyof StreamGrant|'kind'|'identity'>):string {
  return `${grantKey(record)}\n${record.candidateId}\n${record.gameId}\n${record.kind}\n${record.identity}`;
}
function remove(token:string,resource:Resource):void {
  registry.byToken.delete(token);
  const resourceKey=key(resource);
  if (registry.byResource.get(resourceKey)===token) registry.byResource.delete(resourceKey);
}
function closePlayback(id:string):void {
  const state=registry.playbacks.get(id);
  registry.playbacks.delete(id);
  if(state?.deadlineTimer)clearTimeout(state.deadlineTimer);
  state?.openingController?.abort();
  state?.playback?.close();
  state?.player?.close();
}

export function streamSignal(grant:StreamGrant):AbortSignal {
  const id=grantKey(grant);
  const now=Date.now();
  for (const key of [id, grant.sessionId]) {
    const at = registry.revoked.get(key);
    if (at === undefined) continue;
    if (now - at <= 10 * 60_000) return AbortSignal.abort();
    registry.revoked.delete(key);
  }
  let controller=registry.controllers.get(id);
  if (!controller) {controller=new AbortController();registry.controllers.set(id,controller);}
  registry.controllerUsedAt.set(id,now);
  return controller.signal;
}

export async function openGeneration(grant:StreamGrant,locator:CandidateLocator,requestSignal:AbortSignal,
  opener:typeof openProvider=openProvider,purpose:'playback'|'probe'='playback',deadline?:number,
  prepare?:typeof prepareVideo):Promise<GenerationPlayback> {
  const id=grantKey(grant);
  const generationSignal=streamSignal(grant);
  requestSignal.throwIfAborted();
  if(generationSignal.aborted){
    if(purpose==='probe')throw new ProviderDeferredError(2000,'resolution','capacity');
    throw new Error('Stream generation ended');
  }
  let state=registry.playbacks.get(id);
  if (state && JSON.stringify(state.locator)!==JSON.stringify(locator)) throw new Error('Stream candidate changed');
  if(state?.deadline!==undefined&&state.deadline<=Date.now()||purpose==='probe'&&deadline!==undefined&&deadline<=Date.now()){
    revokeStreamGeneration(grant.sessionId,grant.generation);
    if(purpose==='probe')throw new ProviderDeferredError(2000,'resolution','capacity');
    throw new Error('Stream generation ended');
  }
  if (!state) {
    state={locator,waiters:0};registry.playbacks.set(id,state);
  }
  if(purpose==='probe'&&deadline!==undefined&&(state.deadline===undefined||deadline>state.deadline)){
    if(state.deadlineTimer)clearTimeout(state.deadlineTimer);
    state.deadline=deadline;
    state.deadlineTimer=setTimeout(()=>revokeStreamGeneration(grant.sessionId,grant.generation),Math.max(0,deadline-Date.now()));
  }
  if (state.playback) return state.playback;
  if (!state.opening) {
    const owned=state;
    owned.openingController=new AbortController();
    const signal=AbortSignal.any([generationSignal,owned.openingController.signal,AbortSignal.timeout(35000)]);
    const started=Date.now();
    const intent = grant.purpose === 'verification' ? 'verification' : purpose;
    owned.opening=Promise.resolve().then(()=>withPlaybackTrace(grant,()=>opener(locator,signal,intent))).then(async opened=>{
      const playback:GenerationPlayback={...opened,timings:{...opened.timings,resolutionMs:Math.min(300000,Math.max(0,Date.now()-started))},close:()=>opened.close()};
      try {
        if (prepare && opened.root) playback.preparation=await prepare(opened.root,generationSignal,signal,!!opened.player);
        if (signal.aborted || registry.playbacks.get(id)!==owned) throw new Error('Stream generation ended');
      } catch (error) {
        playback.close();
        throw error;
      }
      owned.playback=playback;
      owned.opening=undefined;
      return playback;
    }).catch(error=>{
      if (registry.playbacks.get(id)===owned)closePlayback(id);
      owned.opening=undefined;
      throw error;
    });
  }
  if (!state.opening) throw new Error('Provider opening ended');
  state.waiters++;
  const owned=state;
  const opening=state.opening;
  let onAbort:()=>void=()=>{};
  const cancelled=new Promise<never>((_resolve,reject)=>{
    onAbort=()=>reject(new Error('Stream request ended'));
    requestSignal.addEventListener('abort',onAbort,{once:true});
  });
  try {return await Promise.race([opening,cancelled]);}
  finally {
    requestSignal.removeEventListener('abort',onAbort);
    owned.waiters--;
    if (owned.waiters===0 && owned.opening && registry.playbacks.get(id)===owned) {
      closePlayback(id);
    }
  }
}

export function retainGenerationPlayer(grant:StreamGrant,create:()=>Promise<PlayerCapability>):Promise<PlayerCapability>{
  const id=grantKey(grant),state=registry.playbacks.get(id);
  if(!state||!state.playback||streamSignal(grant).aborted)return Promise.reject(new Error('Stream generation ended'));
  if(state.player)return Promise.resolve(state.player);
  state.playerOpening??=create().then(player=>{
    if(registry.playbacks.get(id)!==state||streamSignal(grant).aborted){player.close();throw new Error('Stream generation ended');}
    state.player=player;return player;
  }).catch(error=>{state.playerOpening=undefined;throw error;});
  return state.playerOpening;
}

export function touchStreamSession(sessionId:string,generation:number,now=Date.now()):void {
  const id=`${sessionId}:${generation}`;
  if (registry.controllers.has(id)) registry.controllerUsedAt.set(id,now);
}
export function revokeGeneration(sessionId:string,keepGeneration:number):void {
  for (const id of registry.controllers.keys()) if (id.startsWith(`${sessionId}:`) && id!==`${sessionId}:${keepGeneration}`)
    revokeStreamGeneration(sessionId,Number(id.slice(sessionId.length+1)));
  for (const resource of registry.byToken.values()) if (resource.sessionId===sessionId && resource.generation!==keepGeneration)
    revokeStreamGeneration(sessionId,resource.generation);
}
export function revokeStreamGeneration(sessionId:string,generation:number):void {
  const id=`${sessionId}:${generation}`;
  registry.controllers.get(id)?.abort();
  registry.controllers.delete(id);
  registry.controllerUsedAt.delete(id);
  registry.revoked.set(id,Date.now());
  closePlayback(id);
  for (const [token,resource] of registry.byToken) if (resource.sessionId===sessionId && resource.generation===generation) remove(token,resource);
}
export function revokeSession(sessionId:string):void {
  registry.revoked.set(sessionId,Date.now());
  for (const id of registry.controllers.keys()) if (id.startsWith(`${sessionId}:`)) {
    registry.controllers.get(id)?.abort();
    registry.controllers.delete(id);
    registry.controllerUsedAt.delete(id);
    closePlayback(id);
  }
  for (const [token,resource] of registry.byToken) if (resource.sessionId===sessionId) remove(token,resource);
}
export function resourceCount():number {return registry.byToken.size;}
export function expireIdleStreams(now=Date.now()):void {
  for (const [id,usedAt] of registry.controllerUsedAt) if (now-usedAt>SESSION_LEASE_MS+30_000) {
    const split=id.lastIndexOf(':');
    revokeStreamGeneration(id.slice(0,split),Number(id.slice(split+1)));
  }
  for (const [token,resource] of registry.byToken) if (now-resource.usedAt>IDLE_MS) remove(token,resource);
  for (const [id,at] of registry.revoked) if (now-at>10*60_000) registry.revoked.delete(id);
}
registry.timer ??=setInterval(()=>expireIdleStreams(),15_000);
registry.timer.unref();

// Map insertion order tracks the last read or renewal, including ties within a millisecond.
function touchResource(token: string, record: Resource, now: number): void {
  record.usedAt = now;
  registry.byToken.delete(token);
  registry.byToken.set(token, record);
}

function publish(grant: StreamGrant, resource: ProviderResource, identity: string, now: number): string {
  const record = {...grant, kind: resource.kind, identity, resource, usedAt: now};
  const resourceKey = key(record);
  const previous = registry.byResource.get(resourceKey);
  if (previous) {
    const saved = registry.byToken.get(previous);
    if (saved && now - saved.usedAt <= IDLE_MS) {
      saved.resource = resource;
      touchResource(previous, saved, now);
      return previous;
    }
    if (saved) remove(previous, saved);
  }
  while (registry.byToken.size >= MAX_RESOURCES) {
    const oldest = registry.byToken.entries().next();
    if (oldest.done) break;
    remove(...oldest.value);
  }
  const token = randomBytes(24).toString('hex');
  registry.byToken.set(token, record);
  registry.byResource.set(resourceKey, token);
  return token;
}

export function registerResource(grant: StreamGrant, resource: ProviderResource, identity = resource.identity): string {
  if (streamSignal(grant).aborted) throw new Error('Stream generation ended');
  return publish(grant, resource, identity, Date.now());
}

export function registeredResource(token: string): Resource | null {
  if (!/^[a-f0-9]{48}$/.test(token)) return null;
  const record = registry.byToken.get(token);
  if (!record) return null;
  const now = Date.now();
  if (now - record.usedAt > IDLE_MS) {
    remove(token, record);
    return null;
  }
  touchResource(token, record, now);
  return record;
}

export function rewritePlaylist(body: string, source: ProviderResource, grant: StreamGrant): string {
  const layout = hlsLayout(body);
  if (!layout) throw new StreamPlaylistError('invalid-media', 'Invalid HLS playlist');
  // Resolve the entire playlist before replacing any previously published segment.
  const resources = layout.references.map(({uri, playlist, sequence, duration}) => {
    const child = source.resolve(uri, playlist ? 'playlist' : 'media');
    if (!child) throw new StreamPlaylistError('unsupported', 'Unsupported stream resource');
    if (sequence == null) return {child, identity: child.identity};
    const namespace = duration != null && child.hlsSequenceNamespace;
    const identity = JSON.stringify(namespace
      ? [source.identity, 'segment', sequence, namespace, duration]
      : [source.identity, 'segment', sequence, child.identity]);
    return {child, identity};
  });
  if (streamSignal(grant).aborted) throw new Error('Stream generation ended');
  const now = Date.now();
  let output = layout.fragments[0];
  for (const [index, {child, identity}] of resources.entries()) {
    output += `/api/stream/media/${publish(grant, child, identity, now)}${layout.fragments[index + 1]}`;
  }
  return output;
}
