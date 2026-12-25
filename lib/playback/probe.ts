import { createDecipheriv } from 'node:crypto';
import { inspectHls, mediaSignature, type HlsMedia } from '../../native/collector/bridge.cjs';
import type { CandidatePreparationResult,CandidateProbeResult,ProbeProgress,VerificationReleaseOwner } from '../football/domain/ports.ts';
import { MediaCheckResultSchema, VideoScreenSchema, type CandidateLocator, type VerificationTarget } from '../football/shared.ts';
import { openProvider } from './provider-registry.ts';
export { providerProbeIdentity as probeIdentity } from './provider-registry.ts';
import { ProviderCapacityError, ProviderDeferredError, ProviderNoFeedError, type ProviderPlayback, type ProviderResource } from './provider.ts';
import {createProbeResources} from './probe-capacity.ts';
import verificationPolicy from './verification-policy.json' with {type:'json'};
import {z} from 'zod';

type Budget = { bytes: number; playlists: number };
type MediaProbeResult =
  | {kind:'playable';proof:'media'}
  | Exclude<CandidateProbeResult,{kind:'playable'}>;
class ProbeFailure extends Error {
  readonly reason: 'unsupported' | 'invalid-media';
  constructor(reason: 'unsupported' | 'invalid-media') { super(reason); this.reason=reason; }
}
const invalid = (): never => { throw new ProbeFailure('invalid-media'); };

async function consume(resource: ProviderResource, signal: AbortSignal, budget: Budget, limit: number,
  prefixLimit: number, byteRange?: HlsMedia['range'], decrypt?: ReturnType<typeof createDecipheriv>): Promise<{prefix:Buffer;bytes:number;decoded:number}> {
  const read = await resource.read({signal,range:byteRange ? `bytes=${byteRange.start}-${byteRange.start+byteRange.length-1}` : undefined});
  const expectedRange = byteRange && new RegExp(`^bytes ${byteRange.start}-${byteRange.start+byteRange.length-1}/(?:\\d+|\\*)$`);
  if (!read.body || (byteRange ? read.status!==206 || !expectedRange?.test(read.contentRange || '') : read.status!==200)) {
    await read.body?.cancel();
    return invalid();
  }
  const reader = read.body.getReader();
  let bytes = 0;
  let decoded = 0;
  const chunks: Buffer[] = [];
  const keep = (part: Uint8Array) => {
    if (decoded < prefixLimit && part.byteLength) {
      chunks.push(Buffer.from(part.subarray(0, prefixLimit - decoded)));
    }
    decoded += part.byteLength;
  };
  try {
    while (true) {
      signal.throwIfAborted();
      const item = await reader.read();
      if (item.done) break;
      bytes+=item.value.byteLength;
      budget.bytes+=item.value.byteLength;
      if (bytes>limit || budget.bytes>64*1024*1024) return invalid();
      keep(decrypt ? decrypt.update(item.value) : item.value);
    }
    if (decrypt) {
      try { keep(decrypt.final()); } catch { return invalid(); }
    }
    if (!bytes || byteRange && bytes!==byteRange.length ||
      read.contentLength && bytes!==Number(read.contentLength)) return invalid();
    const prefix = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, Math.min(decoded, prefixLimit));
    return {prefix, bytes, decoded};
  } finally { await reader.cancel().catch(()=>{}); }
}

function resolve(resource: ProviderResource, uri: string, kind: 'playlist'|'media'): ProviderResource {
  return resource.resolve(uri,kind) || invalid();
}

async function checkMedia(parent: ProviderResource, media: HlsMedia, signal: AbortSignal, budget: Budget, audio: boolean): Promise<void> {
  let decrypt: ReturnType<typeof createDecipheriv> | undefined;
  if (media.encryption) {
    const key = await consume(resolve(parent,media.encryption.uri,'media'),signal,budget,16,16);
    if (key.bytes!==16) return invalid();
    decrypt = createDecipheriv('aes-128-cbc', key.prefix, Buffer.from(media.encryption.iv, 'hex'));
  }
  const value = await consume(resolve(parent,media.uri,'media'),signal,budget,64*1024*1024,4096,media.range,decrypt);
  if (!mediaSignature(value.prefix, value.decoded, audio)) return invalid();
}

async function checkPlaylist(resource: ProviderResource, signal: AbortSignal, budget: Budget, visited: Set<string>, audio=false): Promise<void> {
  if (++budget.playlists>12 || visited.has(resource.identity)) return invalid();
  visited.add(resource.identity);
  const {prefix} = await consume(resource,signal,budget,1024*1024,1024*1024);
  const plan = inspectHls(prefix);
  if (plan.kind === 'invalid-media' || plan.kind === 'unsupported') throw new ProbeFailure(plan.kind);
  if (plan.kind === 'variants') {
    let failure: unknown,incomplete: unknown;
    for (const selected of plan.variants) {
      try {
        const branch = new Set(visited);
        await checkPlaylist(resolve(resource,selected.uri,'playlist'),signal,budget,branch,audio);
        if (selected.audio) {
          await checkPlaylist(resolve(resource, selected.audio, 'playlist'), signal, budget, branch, true);
        }
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        if(error instanceof ProbeFailure || error instanceof ProviderNoFeedError)failure=error;
        else incomplete=error;
      }
    }
    if(incomplete)throw incomplete;
    if (failure) throw failure;
    return invalid();
  }
  if (plan.map) await checkMedia(resource, plan.map, signal, budget, false);
  await checkMedia(resource, plan.media, signal, budget, audio);
}

export async function probeCandidate(locator: CandidateLocator, signal: AbortSignal,
  opener: typeof openProvider = openProvider): Promise<MediaProbeResult> {
  if (signal.aborted) return {kind:'deferred',retryAfterMs:2000};
  let playback: ProviderPlayback | undefined;
  const closePlayback = () => {
    const opened = playback;
    playback = undefined;
    opened?.close();
  };
  let onAbort = () => {};
  const canceled = new Promise<MediaProbeResult>(resolve => {
    onAbort = () => resolve({kind:'deferred',retryAfterMs:2000});
  });
  signal.addEventListener('abort',onAbort,{once:true});
  try {
    const work = async (): Promise<MediaProbeResult> => {
      playback = await opener(locator,signal,'probe');
      if (signal.aborted) { closePlayback(); signal.throwIfAborted(); }
      if(!playback.root)throw new ProviderDeferredError(30000,'ownership');
      await checkPlaylist(playback.root,signal,{bytes:0,playlists:0},new Set());
      signal.throwIfAborted();
      return {kind:'playable',proof:'media'};
    };
    return await Promise.race([work(),canceled]);
  } catch (error) {
    if (signal.aborted) return {kind:'deferred',retryAfterMs:2000};
    if (error instanceof ProviderCapacityError) return {kind:'deferred',reason:'capacity',retryAfterMs:error.retryAfterMs};
    if (error instanceof ProviderDeferredError) return {kind:'deferred',retryAfterMs:error.retryAfterMs,
      ...(error.phase ? {phase:error.phase} : {}),...(error.reason ? {reason:error.reason} : {}),...(error.timings?{timings:error.timings}:{})};
    if (error instanceof ProviderNoFeedError) return {kind:'unavailable',reason:'no-feed',phase:error.phase};
    if (error instanceof Error && error.name==='TimeoutError') return {kind:'deferred',retryAfterMs:300_000};
    if (error instanceof ProbeFailure) return {kind:'unavailable',reason:error.reason};
    return {kind:'deferred',retryAfterMs:300_000,...(playback?{phase:'replay' as const}:{})};
  } finally {
    signal.removeEventListener('abort',onAbort);
    closePlayback();
  }
}

export function createProbeCandidate(options={httpLimit:8,observerLimit:4,activeBudgetMs:65_000},
  opener:typeof openProvider=openProvider) {
  const resources=createProbeResources(options);
  return (locator:CandidateLocator,signal:AbortSignal,onProgress:(progress:ProbeProgress)=>void):Promise<MediaProbeResult>=>
    resources.run(signal,onProgress,active=>probeCandidate(locator,active,opener));
}

const PreparedSchema=z.object({kind:z.literal('prepared'),screen:VideoScreenSchema.optional()}).strict();
const PreparationOutcomeSchema=z.object({outcome:MediaCheckResultSchema});

export async function configuredReleaseVerification(target:VerificationTarget):Promise<void>{
  const appOrigin=process.env.SUNDAY_ROOM_APP_ORIGIN,token=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  if(!appOrigin||!token)return;
  const response=await fetch(`${appOrigin}/api/internal/revoke-verification`,{method:'POST',
    headers:{'Content-Type':'application/json','x-sunday-control-token':token},
    body:JSON.stringify(target),signal:AbortSignal.timeout(5000)});
  await response.body?.cancel();
  if(!response.ok)throw new Error('Verification release was not acknowledged');
}

export async function configuredPrepareCandidate(_locator:CandidateLocator,signal:AbortSignal,
  onProgress:(progress:ProbeProgress)=>void,target:VerificationTarget,
  releaseOwner:VerificationReleaseOwner='adapter'):Promise<CandidatePreparationResult>{
  const appOrigin=process.env.SUNDAY_ROOM_APP_ORIGIN,token=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  if(!appOrigin||!token)return {kind:'deferred',reason:'capacity',retryAfterMs:30000};
  let retained=false;
  onProgress({kind:'active',since:Date.now()});
  try{
    signal.throwIfAborted();
    const query=new URLSearchParams({session:target.sessionId,candidate:target.candidateId,generation:String(target.generation),intent:'prepare'});
    const response=await fetch(`${appOrigin}/api/stream/${encodeURIComponent(target.gameId)}/presentation?${query}`,{
      cache:'no-store',redirect:'manual',signal:AbortSignal.any([signal,AbortSignal.timeout(40_000)])});
    const body:unknown=await response.json();
    signal.throwIfAborted();
    const prepared=PreparedSchema.safeParse(body);
    if(response.ok&&prepared.success){retained=true;return prepared.data;}
    const reported=PreparationOutcomeSchema.safeParse(body);
    if(reported.success&&reported.data.outcome.kind!=='playable')return reported.data.outcome;
    return {kind:'deferred',reason:response.status===429?'capacity':response.ok?'unverified':'upstream',phase:'resolution',retryAfterMs:30000};
  }catch(error){
    const cause:unknown=signal.aborted?signal.reason:error;
    return {kind:'deferred',reason:cause instanceof Error&&cause.name==='TimeoutError'?'timeout':signal.aborted?'cancelled':
      cause instanceof SyntaxError?'unverified':'upstream',phase:'resolution',retryAfterMs:30000};
  }finally{if(!retained&&releaseOwner==='adapter')await configuredReleaseVerification(target);}
}
configuredPrepareCandidate.concurrency=verificationPolicy.concurrency;

export async function configuredProbeCandidate(_locator:CandidateLocator,signal:AbortSignal,
  onProgress:(progress:ProbeProgress)=>void,target:VerificationTarget,
  releaseOwner:VerificationReleaseOwner='adapter'):Promise<CandidateProbeResult> {
  const origin=process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;
  const appOrigin=process.env.SUNDAY_ROOM_APP_ORIGIN;
  const token=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  if(!origin||!appOrigin||!token)return {kind:'deferred',retryAfterMs:30000};
  onProgress({kind:'active',since:Date.now()});
  try {
    const response=await fetch(`${origin}/verify`,{method:'POST',cache:'no-store',redirect:'manual',
      signal:AbortSignal.any([signal,AbortSignal.timeout(65_000)]),
      headers:{'Content-Type':'application/json','x-sunday-control-token':token},body:JSON.stringify(target)});
    if(response.status===429)return {kind:'deferred',reason:'capacity',retryAfterMs:2000};
    if(!response.ok)return {kind:'deferred',reason:'upstream',retryAfterMs:30000};
    const value:unknown=await response.json();
    if(!value||typeof value!=='object'||!('kind' in value))return {kind:'deferred',reason:'unverified',retryAfterMs:30000};
    if(value.kind==='unavailable'&&!('reason' in value))return {kind:'unavailable',reason:'playback',phase:'replay'};
    const parsed=MediaCheckResultSchema.safeParse(value);
    if(parsed.success)return parsed.data.kind==='unavailable'&&!parsed.data.phase?{...parsed.data,phase:'replay'}:parsed.data;
    return {kind:'deferred',reason:'unverified',retryAfterMs:30000};
  }catch(error){
    const cause:unknown=signal.aborted?signal.reason:error;
    const reason=cause instanceof Error&&cause.name==='TimeoutError'?'timeout':signal.aborted?'cancelled':
      cause instanceof SyntaxError?'unverified':'upstream';
    return {kind:'deferred',reason,retryAfterMs:30000};
  }
  finally {
    if(releaseOwner==='adapter')await configuredReleaseVerification(target).catch(()=>{});
  }
}
configuredProbeCandidate.concurrency=verificationPolicy.concurrency;
