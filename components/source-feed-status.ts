import type { CandidateSummary, FeedHealth, LinkEvidence, MissingPlayerReason, SourcesSnapshot } from '../lib/football/shared.ts';

export function candidateCheckState(candidate:CandidateSummary) {
  const state=candidate.availability;
  return state.kind==='playable'?'available':state.kind==='unknown'?'waiting':
    state.kind==='checking'?state.progress.kind:state.kind;
}

export function feedProgressSummary({counts}:SourcesSnapshot['games'][number]['health']):string {
  return [counts.active?`${counts.active} checking`:'',counts.queued?`${counts.queued} queued`:'',
    counts.waiting?`${counts.waiting} waiting for first check`:'',counts.deferred?`${counts.deferred} checks incomplete`:'',counts.scheduled?`${counts.scheduled} not live yet`:'',
    counts.unavailable?`${counts.unavailable} not playable`:''].filter(Boolean).join(' · ');
}

export const missingReasonLabel:Record<MissingPlayerReason,string>={
  'no-compatible-media':'No supported feed found',
  'not-yet-published':'Player not yet published',
  'no-published-player':'No feeds published by source',
  'unsupported-player':'Published player is unsupported',
  'paid-only':'Only paid players published',
  'conflicting-game':'Game details conflict',
  'parser-changed':'Player page format changed',
};

export type SourceTone='playable'|'checking'|'attention'|'idle';
export type SourceRowStatus={tone:SourceTone;label:string;retryAt?:number};
const feeds=(count:number)=>`${count} ${count===1?'feed':'feeds'}`;

const isPlayable=(candidate:CandidateSummary)=>candidate.availability.kind==='playable';

/** Green means the player's feed selector lists this source's feeds right now. */
export function sourceRowStatus(health:FeedHealth,evidence:readonly LinkEvidence[],candidates:readonly CandidateSummary[]):SourceRowStatus {
  const playable=candidates.filter(isPlayable).length;
  if(playable)return {tone:'playable',label:`${playable} playable`};
  const status=health.status;
  switch(status.kind) {
    case 'available':return {tone:'checking',label:'Refreshing playable feeds'};
    case 'active':{
      const {active,queued,waiting}=health.counts;
      return {tone:'checking',label:`Checking ${active} of ${feeds(active+queued+waiting)}`};
    }
    case 'queued':return {tone:'checking',label:`${feeds(status.count)} queued for checks`};
    case 'waiting':return {tone:'checking',label:`${status.count} ${status.count===1?'feed found':'feeds found'} · waiting to check`};
    case 'pending-collection':return {tone:'checking',label:`Refreshing ${feeds(status.count)}`};
    case 'deferred':return {tone:'attention',label:`Check incomplete · ${feeds(status.count)}`};
    case 'scheduled':return {tone:'idle',label:`Not live yet · ${feeds(status.count)}`,...(health.nextRetryAt===null?{}:{retryAt:health.nextRetryAt})};
    case 'unavailable':return {tone:'attention',label:'Not playable',retryAt:status.retryAt};
    case 'no-current-feed':{
      if(evidence.some(item=>item.kind==='pending'))return {tone:'checking',label:'Looking for feeds'};
      const failed=evidence.find(item=>item.kind==='failed');
      if(failed)return {tone:'attention',label:'Feed list refresh failed',...(failed.retryAt===null?{}:{retryAt:failed.retryAt})};
      const missing=evidence.find(item=>item.kind==='missing');
      if(missing)return {tone:'idle',label:missingReasonLabel[missing.reason],...(missing.retryAt===null?{}:{retryAt:missing.retryAt})};
      return {tone:'idle',label:'No feeds published'};
    }
    default:{const exhaustive:never=status;return exhaustive;}
  }
}

export const toneRank:Record<SourceTone,number>={playable:0,checking:1,attention:2,idle:3};

/** Counts the same feeds the player's feed selector lists as playable. */
export function feedStateSummary(candidates:readonly CandidateSummary[]):string {
  if(!candidates.length)return 'No feeds found';
  const states=candidates.map(candidateCheckState);
  const playable=states.filter(state=>state==='available').length;
  const checking=states.filter(state=>state==='waiting'||state==='queued'||state==='active').length;
  const scheduled=states.filter(state=>state==='scheduled').length;
  const notPlayable=candidates.length-playable-checking-scheduled;
  return [`${playable} playable ${playable===1?'feed':'feeds'}`,checking?`${checking} checking`:'',scheduled?`${scheduled} not live yet`:'',
    notPlayable?`${notPlayable} not playable`:''].filter(Boolean).join(' · ');
}
