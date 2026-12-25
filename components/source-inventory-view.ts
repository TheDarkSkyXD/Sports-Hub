import type {z} from 'zod';
import type {CandidateSummary,League,MediaDeferralReason,MediaPhase,SourcesSnapshot} from '../lib/football/shared.ts';
import { relativeStartDay } from '../lib/game-timing.ts';

export function createInventoryEventTimeFormatter(timeZone:string) {
  const clock=new Intl.DateTimeFormat('en-US',{timeZone,hour:'numeric',minute:'2-digit',timeZoneName:'short'});
  const dated=new Intl.DateTimeFormat('en-US',{timeZone,weekday:'short',month:'short',day:'numeric',
    hour:'numeric',minute:'2-digit',timeZoneName:'short'});
  return (date:string|null|undefined,now:number):string=>{
    const start=date?Date.parse(date):NaN;
    if(!Number.isFinite(start))return 'Start time not confirmed';
    const day=relativeStartDay({start,now,timeZone});
    return day?`${day}, ${clock.format(start)}`:dated.format(start);
  };
}

export function scopedSourceLinks(links:SourcesSnapshot['sources'][number]['links'],scope:League|'all') {
  const classified:typeof links=[];
  const unclassified:typeof links=[];
  const otherEvents:typeof links=[];
  for(const link of links) {
    const classification=link.classification;
    if(classification.kind==='continuous')unclassified.push(link);
    else if(classification.kind==='other-event'){if(scope==='all')otherEvents.push(link);}
    else if(scope==='all'||classification.league===scope)classified.push(link);
  }
  return {links:classified,unclassifiedLinks:unclassified,otherEventLinks:otherEvents};
}

export function sourceLinkKey(link:Pick<SourcesSnapshot['sources'][number]['links'][number],'observationId'|'url'>):string {
  return link.observationId??link.url;
}

export function groupSourceLinks(links:SourcesSnapshot['sources'][number]['links']) {
  const groups=new Map<string,typeof links>(),seen=new Set<string>();
  for(const link of links){
    if(link.observationId!==undefined){
      if(seen.has(link.observationId))continue;
      seen.add(link.observationId);
    }
    const key=link.gameId??sourceLinkKey(link),group=groups.get(key);
    if(group)group.push(link);
    else groups.set(key,[link]);
  }
  return groups;
}

export function sourceListingUrls(source:Pick<SourcesSnapshot['sources'][number],'publicUrls'|'scopes'>,league:League|'all'):string[] {
  const scoped=source.scopes.find(scope=>scope.league===league)?.publicUrls;
  const urls=league==='all'?[...source.publicUrls,...source.scopes.flatMap(scope=>scope.publicUrls)]:
    scoped?.length?scoped:source.publicUrls;
  return [...new Set(urls)];
}

const duration=(milliseconds:number)=>{
  const seconds=Math.max(0,Math.floor(milliseconds/1000));
  if(seconds<60)return `${seconds}s`;
  const minutes=Math.floor(seconds/60);
  return minutes<60?`${minutes}m ${seconds%60}s`:`${Math.floor(minutes/60)}h ${minutes%60}m`;
};
const phaseLabel:Record<MediaPhase,string>={resolution:'finding the source',activation:'starting the player',capture:'finding the video',
  ownership:'checking the selected player',replay:'reading the stream',decode:'decoding video'};
const deferredLabel:Record<MediaDeferralReason,string>={
  capacity:'Waiting for a playback check',upstream:'Previous check had a connection problem',timeout:'Previous check timed out',
  cancelled:'Previous check was interrupted',unverified:'Previous check was incomplete',deadline:'Previous check reached its time limit',
  'byte-budget':'Previous check hit its data limit','request-budget':'Previous check hit its request limit',
  'connect-budget':'Previous check hit its connection limit','tunnel-budget':'Previous check hit its connection limit',
  'frame-budget':'Previous check hit its frame limit','frame-detached':'Previous player frame changed',
  'script-failed':'Previous player inspection failed','ambiguous-player':'More than one player was found',
  'unrecognized-player':'Previous player could not be identified','selection-changed':'Source player selection changed',
  'window-closed':'Previous check was interrupted','player-network-error':'Source player reported a connection problem',
  'upstream-http':'Source media request failed',
};

export function candidateEvidence(candidate:CandidateSummary,now:number):string {
  switch(candidate.availability.kind) {
    case 'unknown':return 'Waiting for first playback check';
    case 'checking':{
      const progress=candidate.availability.progress;
      switch(progress.kind) {
        case 'queued':return 'Playback check scheduled';
        case 'active':return `Checking playback · ${duration(now-progress.since)} elapsed`;
        case 'deferred':{
          const previous=deferredLabel[progress.reason??'unverified']+
            (progress.reason!=='capacity'&&progress.phase?` while ${phaseLabel[progress.phase]}`:'');
          return progress.retryAt>now?`${previous} · Retry eligible in ${duration(progress.retryAt-now)}`:
            `Waiting for a playback check · Eligible ${duration(now-progress.retryAt)} ago${progress.reason==='capacity'?'':` · ${previous}`}`;
        }
        case 'scheduled':return progress.retryAt>now?
          `Not live yet · No video found · Next check in ${duration(progress.retryAt-now)}`:
          'Not live yet · Waiting for a playback check';
        default:{const exhaustive:never=progress;return exhaustive;}
      }
    }
    case 'playable':return 'Working · Video playback confirmed';
    case 'unavailable':{
      const label={
        upstream:'Source media unavailable',unsupported:'Player unsupported',blocked:'Source denied media access','not-found':'Source media not found',
        'invalid-media':'No valid video returned',timeout:'Media check timed out',playback:'Playback failed','no-feed':'No feed available from source',
      }[candidate.availability.reason];
      return candidate.availability.retryAt>now?`${label} · Retry eligible in ${duration(candidate.availability.retryAt-now)}`:
        `${label} · Retry due · Waiting ${duration(now-candidate.availability.retryAt)}`;
    }
    default:{const exhaustive:never=candidate.availability;return exhaustive;}
  }
}

export function feedPollDelay({health,collecting=false}:{health:readonly SourcesSnapshot['games'][number]['health'][];collecting?:boolean},now:number):number {
  let delay=collecting?3000:30_000;
  for(const {counts,nextRetryAt:retryAt} of health) {
    if(counts.active||counts.queued)delay=Math.min(delay,3000);
    else if(counts.waiting)delay=Math.min(delay,15_000);
    if(retryAt!==null)delay=Math.min(delay,retryAt<=now?5000:Math.max(1000,retryAt-now));
  }
  return delay;
}

export function createSourceReader<S extends z.ZodType>(url:'/api/sources'|'/api/sources?view=room',schema:S,request=fetch) {
  type T=z.output<S>;
  let previous:{etag:string;data:T}|undefined;
  return async (signal:AbortSignal):Promise<T>=>{
    const response=await request(url,{
      cache:'no-store',
      headers:previous?{'If-None-Match':previous.etag}:undefined,
      signal:AbortSignal.any([signal,AbortSignal.timeout(15_000)]),
    });
    if(response.status===304&&previous)return previous.data;
    if(!response.ok)throw new Error('Source inventory is unavailable. Try again.');
    const result=schema.safeParse(await response.json());
    if(!result.success)throw new Error('Source inventory changed. Try again.');
    signal.throwIfAborted();
    const etag=response.headers.get('etag');
    previous=etag?{etag,data:result.data}:undefined;
    return result.data;
  };
}

export async function watchRoomFeeds(after: number, signal: AbortSignal, refresh: () => Promise<void>, request = fetch) {
  while (!signal.aborted) {
    const response = await request('/api/sources', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({kind: 'wait-for-feed', after}),
      signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const result: unknown = await response.json();
    if (signal.aborted || !result || typeof result !== 'object' || !('kind' in result)) return;
    if (result.kind === 'ok') continue;
    if (result.kind !== 'feed-ready' || !('revision' in result) || typeof result.revision !== 'number' ||
      !Number.isSafeInteger(result.revision) || result.revision <= after) return;
    after = result.revision;
    await refresh();
  }
}

export function createInventoryPoller(read:(signal:AbortSignal)=>Promise<number>) {
  const controller=new AbortController();
  let timer:ReturnType<typeof setTimeout>;
  let pending:Promise<void>|null=null;
  const schedule=(delay:number)=>{
    if(!controller.signal.aborted)timer=setTimeout(()=>void refresh(),delay);
  };
  const refresh=():Promise<void>=>{
    if(controller.signal.aborted)return Promise.resolve();
    if(pending)return pending;
    clearTimeout(timer);
    pending=Promise.resolve().then(()=>read(controller.signal)).then(schedule,()=>schedule(5000))
      .finally(()=>{pending=null;});
    return pending;
  };
  schedule(0);
  const refreshAfterChange=async()=>{
    if(pending)await pending;
    return refresh();
  };
  return {refresh,refreshAfterChange,stop(){controller.abort();clearTimeout(timer);}};
}
