'use client';

import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, CircleHelp, Clock3, LoaderCircle, RefreshCw } from 'lucide-react';
import Image from 'next/image';
import {CopyLink} from './copy-link';
import { candidateCheckState, feedProgressSummary, feedStateSummary, missingReasonLabel, sourceRowStatus, toneRank } from './source-feed-status';
import { SourcesSnapshotSchema, isMotorsportsLeague, type CandidateSummary, type Game, type MatchupGame, type LinkEvidence, type SourcesSnapshot, type SportsurgeCatalogView, type StreameastCatalogView } from '@/lib/football/shared';
import { candidateEvidence, createInventoryEventTimeFormatter, createInventoryPoller, createSourceReader, feedPollDelay, groupSourceLinks, scopedSourceLinks, sourceLinkKey, sourceListingUrls } from './source-inventory-view';
import {useGameClock} from '@/hooks/use-game-clock';
import {relativeStartDay} from '@/lib/game-timing';

const sourceOrder=new Map([['sportsurge',0],['sportsurge-v2',1],['streameast',2]]);
type Source = SourcesSnapshot['sources'][number];
const listingHref=(source:Source|undefined,url:string)=>source?.id==='livesportpro'?source.publicUrls[0]??url:url;
type InventoryLeague=Game['league'];
type InventoryScope=InventoryLeague|'all';
type SourceStatus = Source['summary']['status'];
type SourceFilter = 'all'|'attention'|'checked'|'listings';
type BadgeTone = 'neutral'|'warning'|'fetched'|'complete'|'progress';
type ScopeFilters={sourceQuery:string;sourceFilter:SourceFilter;gameQuery:string;gameLimit:number;period:'all'|'live'|'today'|'tomorrow'};
const GAME_PAGE_SIZE=20;
const defaultScopeFilters=():ScopeFilters=>({sourceQuery:'',sourceFilter:'all',gameQuery:'',gameLimit:GAME_PAGE_SIZE,period:'all'});
const leagueName:Record<InventoryScope,string>={all:'All',nfl:'NFL',ncaaf:'NCAA CFB',nba:'NBA',wnba:'WNBA',nhl:'NHL',mlb:'MLB',f1:'F1','nascar-cup':'NASCAR Cup','nascar-truck':'NASCAR Trucks',motogp:'MotoGP',motorsport:'Motorsport',ufc:'UFC',boxing:'Boxing',wwe:'WWE',tna:'TNA',aew:'AEW',wrestling:'Other wrestling'};
function isInventoryScope(value:string):value is InventoryScope{return Object.hasOwn(leagueName,value);}
const statusMeta:Record<SourceStatus,{label:string;tone:BadgeTone}>={
  'integration-pending':{label:'Integration pending',tone:'neutral'},
  waiting:{label:'Waiting for collection',tone:'neutral'},
  'collector-unavailable':{label:'Collector unavailable',tone:'warning'},
  collecting:{label:'Collecting',tone:'progress'},
  complete:{label:'Collection complete',tone:'complete'},
  'league-collected':{label:'League collected',tone:'complete'},
  'league-failed':{label:'League collection failed',tone:'warning'},
  partial:{label:'Partial collection',tone:'warning'},
  interrupted:{label:'Interrupted',tone:'warning'},
  unrecorded:{label:'Not fetched yet',tone:'neutral'},
  parsed:{label:'Fetched',tone:'fetched'},
  empty:{label:'No events found',tone:'neutral'},
  unsupported:{label:'Unsupported page',tone:'warning'},
  'parser-changed':{label:'Parser changed',tone:'warning'},
  failed:{label:'Fetch failed',tone:'warning'},
};

function StatusBadge({status}:{status:SourceStatus}) {
  const tone=statusMeta[status].tone;
  const Icon=tone==='fetched'||tone==='complete'?CheckCircle2:tone==='warning'?AlertTriangle:
    tone==='progress'?LoaderCircle:status==='waiting'?Clock3:CircleHelp;
  return <span className={`source-inventory-badge source-settings-badge source-settings-badge-${tone}`}>
    <Icon size={13} aria-hidden="true" />{statusMeta[status].label}
  </span>;
}

const attemptLabel:Record<NonNullable<SourcesSnapshot['sources'][number]['lastAttempt']>['outcome'],string>={
  parsed:'Fetched',empty:'No events found',unsupported:'Unsupported page','parser-changed':'Parser changed',failed:'Last fetch failed',
};
const failureLabel:Record<NonNullable<NonNullable<SourcesSnapshot['sources'][number]['lastAttempt']>['failure']>,string>={
  'not-found':'Page not found',blocked:'Source blocked','rate-limited':'Rate limited','timed-out':'Timed out',
  'network-unavailable':'Network unavailable','unsupported-address':'Unsupported address','source-moved':'Source moved to a new address',
  'collector-busy':'Collector busy','response-too-large':'Page exceeds size limit','invalid-response':'Invalid response','upstream-error':'Upstream error',
};
const matchReasonLabel:Record<SourcesSnapshot['sources'][number]['unmatchedReasons'][number]['reason'],string>={
  'not-a-matchup':'No clear matchup','unknown-teams':'Teams not recognized','unverified-kickoff':'Kickoff not verified',
  'unverified-contextual-kickoff':'Matchup date needs verification',
  'ambiguous-matchup':'Ambiguous matchup','conflicting-date':'Conflicting kickoff',
  'conflicting-game-id':'Conflicting game ID','finished-game':'Game finished',other:'Other matching reason',
};
const time=(value:number)=>new Date(value).toLocaleString();
const age=(value:number,now:number)=>{
  const minutes=Math.max(0,Math.floor((now-value)/60_000));
  return `${minutes} ${minutes>1?'mins':'min'} ago`;
};
const countLabel=(value:number,incomplete:boolean)=>incomplete?value===0?'—':`${value}+`:String(value);
function feedCountLabel(health:SourcesSnapshot['games'][number]['health'],incomplete=false):string {
  const found=Object.values(health.counts).reduce((total,count)=>total+count,0);
  return `${countLabel(found,incomplete)} feeds found · ${countLabel(health.counts.available,incomplete)} playable`;
}
const publicLinkLabel=(value:string)=>{const url=new URL(value);return `${url.hostname}${url.pathname}${url.hash}`;};
type BrandedGame={id:string;league?:Game['league'];home?:Pick<MatchupGame['home'],'abbreviation'|'logo'>;away?:Pick<MatchupGame['away'],'abbreviation'|'logo'>;status?:Game['status']};
type ScopedSource={source:Source;summary:Source['summary'];
  links:Source['links'];unclassifiedLinks:Source['links'];otherEventLinks:Source['links']};
function scopeInventory(snapshot:SourcesSnapshot,league:InventoryScope){
  const games=league==='all'?snapshot.games:snapshot.games.filter(game=>game.league===league);
  const unclassifiedGames=snapshot.games.filter(game=>game.league===undefined);
  const sources:ScopedSource[]=snapshot.sources.flatMap(source=>{
    const summary=league==='all'?source.summary:source.scopes.find(scope=>scope.league===league)?.summary;
    return summary?[{source,summary,...scopedSourceLinks(source.links,league)}]:[];
  });
  return {games,unclassifiedGames,sources,overview:snapshot.overview.find(row=>row.scope===league)};
}
function sourceScopeMessage(source:Source,league:InventoryScope):string {
  if(league==='all')return source.scopes.map(scope=>`${leagueName[scope.league]}: ${sourceScopeMessage(source,scope.league)}`).join(' ')||
    'Waiting for collection today and tomorrow.';
  const scope=source.scopes.find(scope=>scope.league===league);
  if(!scope)return 'Waiting for collection today and tomorrow.';
  if(scope.read.kind==='incomplete')return {
    pending:'Collection is pending.',stale:'Collection is stale. Refresh is pending.',
    failed:'Collection failed. No empty result has been confirmed.',partial:'Collection is incomplete.',
    unavailable:'Collector is unavailable.', 'unverified-date':'Event dates still need verification.',
  }[scope.read.reason];
  if(scope.eventCount===0)return 'No events found today or tomorrow.';
  if(scope.feeds.kind==='no-feeds')return 'No feeds available for the listed events today or tomorrow.';
  if(scope.feeds.kind==='feeds')return `${scope.feeds.discovered} feeds found · ${scope.feeds.decoded} playable · ${scope.feeds.checking} pending checks`;
  return 'Feed collection is incomplete. No empty result has been confirmed.';
}
function SourceScopeStatus({source,league}:{source:Source;league:InventoryScope}) {
  if(league!=='all'||source.scopes.length===0)return <p role="status">{sourceScopeMessage(source,league)}</p>;
  return <dl className="source-inventory-sport-status" role="status" aria-label="Status by sport">
    {source.scopes.map(scope=><div key={scope.league} data-empty={scope.read.kind==='complete'&&scope.eventCount===0}>
      <dt>{leagueName[scope.league]}</dt>
      <dd>{sourceScopeMessage(source,scope.league)}</dd>
    </div>)}
  </dl>;
}
function gameFeedMessage(game:SourcesSnapshot['games'][number]):string {
  if(game.feeds.kind==='no-feeds')return 'No feeds available. Source collection completed without a published feed.';
  if(game.feeds.kind==='incomplete')return game.feeds.reason==='schedule'?
    'The schedule is stale. Feed collection will resume when it refreshes.':
    game.feeds.reason==='unsupported'?'Published feeds use an unsupported player.':
    'Feed collection is incomplete. No feeds have been confirmed yet.';
  const found=game.candidates.length;
  return `${found} ${found===1?'feed':'feeds'} found`;
}
const sourceIcons:Record<string,string>={
  sportsurge:'/source-icons/sportsurge.png',
  'crackstreams-cfb':'/source-icons/crackstreams.ico',
  'crackstreams-nfl':'/source-icons/crackstreams.ico',
  'buffstream-cfb':'/source-icons/buffstream.ico',
  'buffstream-nfl':'/source-icons/buffstream.ico',
  'vipbox-cfb':'/source-icons/vipbox.ico',
  'vipbox-nfl':'/source-icons/vipbox.ico',
  streameast:'/source-icons/streameast.ico',
  tvapp:'/source-icons/tvapp.png',
  ppv:'/source-icons/ppv.ico',
  'methstreams-f1':'/source-icons/methstreams.ico',
  'crackstreams-f1':'/source-icons/crackstreams.ico',
};
function LogoMark({src,fallback}:{src:string|undefined;fallback:string}) {
  const [failed,setFailed]=useState(false);
  return <span className="source-inventory-logo" aria-hidden="true">
    {src&&!failed?<Image src={src} alt="" width={22} height={22} unoptimized onError={()=>setFailed(true)}/>:
      <span className="source-inventory-logo-fallback">{fallback}</span>}
  </span>;
}
function safeTeamLogo(src:string|undefined) {
  return src?.startsWith('https://')||src?.startsWith('/')&&!src.startsWith('//')?src:undefined;
}
function GameTitle({name,game}:{name:string;game:BrandedGame|undefined}) {
  const raceLogo=game?.league&&isMotorsportsLeague(game.league)?`/series-logos/${game.league}.png`:undefined;
  return <span className="source-inventory-title-row">
    {raceLogo&&<LogoMark src={game?.league==='motorsport'?'/series-logos/motorsport.svg':raceLogo} fallback="R"/>}
    {game?.home&&game.away&&<span className="source-inventory-team-logos">
      <LogoMark key={`${game.id}:away:${game.away.logo}`} src={safeTeamLogo(game.away.logo)} fallback={game.away.abbreviation}/>
      <LogoMark key={`${game.id}:home:${game.home.logo}`} src={safeTeamLogo(game.home.logo)} fallback={game.home.abbreviation}/>
    </span>}
    <strong>{name}</strong>
  </span>;
}
const catalogFailureLabel:Record<Extract<SportsurgeCatalogView['state'],{kind:'partial'}>['reason'],string>={
  blocked:'Source blocked','rate-limited':'Rate limited; collection paused',timeout:'Timed out',
  'parser-changed':'Page format changed',unavailable:'Source unavailable','invalid-detail-url':'Invalid game link',limit:'Collection limit reached',
};
function ListingEvidence({evidence,at,health}:{evidence:LinkEvidence;at:number;health:SourcesSnapshot['games'][number]['health']}) {
  switch(evidence.kind) {
    case 'pending':return <span className="source-inventory-evidence" data-state="pending">Player collection queued</span>;
    case 'unmatched':return <span className="source-inventory-evidence" data-state="warning">{matchReasonLabel[evidence.reason]}</span>;
    case 'collected':{
      const status=health.status;
      const found=evidence.candidateIds.length;
      if(found===0||status.kind==='no-current-feed')return <span className="source-inventory-evidence">No feeds in the current collection · Collected {time(evidence.checkedAt)}</span>;
      return <><span className="source-inventory-evidence" data-state="found">{found} {found===1?'feed':'feeds'} found · Collected {time(evidence.checkedAt)} · {age(evidence.checkedAt,at)}</span>
        {status.kind==='available'?<span className="source-inventory-evidence" data-state="playable">{status.count} playable</span>:
          status.kind==='unavailable'?<span className="source-inventory-evidence" data-state="warning">
            No playable feeds · Checked {time(status.checkedAt)} · {age(status.checkedAt,at)} · Retry eligible {time(status.retryAt)}</span>:
          <span className="source-inventory-evidence" data-state="pending">
            {{waiting:'Waiting for first check',queued:'Checks queued',active:'Checking playback',deferred:'Checks incomplete',scheduled:'Not live yet',
              'pending-collection':'Awaiting current feed collection'}[status.kind]} · {status.count} {status.count===1?'feed':'feeds'}
          </span>}
      </>;
    }
    case 'missing':return <span className="source-inventory-evidence" data-state={evidence.reason==='not-yet-published'?'pending':'warning'}>
      {missingReasonLabel[evidence.reason]} · Checked {time(evidence.checkedAt)} · {age(evidence.checkedAt,at)}{evidence.retryAt===null?'':` · Retry eligible ${time(evidence.retryAt)}`}</span>;
    case 'failed':{
      const available=health.counts.available;
      return <span className="source-inventory-evidence" data-state="warning">
        {evidence.failure==='rate-limited'?'Feed list refresh paused':'Feed list refresh failed'} · {failureLabel[evidence.failure]}
        {available>0?` · ${available} playable from this source`:''}
        {' · '}Checked {time(evidence.checkedAt)} · {age(evidence.checkedAt,at)}{evidence.retryAt===null?'':` · Retry eligible ${time(evidence.retryAt)}`}
      </span>;
    }
    default:{const exhaustive:never=evidence;return exhaustive;}
  }
}

function InventoryDetails({className,summary,children}:{className:string;summary:ReactNode;children:()=>ReactNode}) {
  const [open,setOpen]=useState(false);
  return <details className={className} onToggle={event=>{
    if(event.target===event.currentTarget)setOpen(event.currentTarget.open);
  }}>
    <summary>{summary}</summary>
    {open&&children()}
  </details>;
}

type RetryState={kind:'idle'}|{kind:'submitting'|'success'|'error';gameIds:string[]};
type WatchFeed=(gameId:string,candidateId:string)=>void;
type InventoryActions={retry:(gameIds:string[])=>Promise<void>;retryState:RetryState;watch?:WatchFeed};

function GameRetry({gameId,actions}:{gameId:string|null;actions:InventoryActions}) {
  if(!gameId)return null;
  const pending=actions.retryState.kind==='submitting';
  const requested=actions.retryState.kind==='submitting'&&actions.retryState.gameIds.includes(gameId);
  return <div className="source-inventory-game-actions"><button type="button" className="button subtle" disabled={pending}
    onClick={()=>void actions.retry([gameId])}>{requested?'Requesting retry…':'Retry this game'}</button></div>;
}

function SourceGameCard({title,summary,gameId,actions,children}:{title:ReactNode;summary:string;gameId:string|null;actions:InventoryActions;children:()=>ReactNode}) {
  return <InventoryDetails className="source-inventory-item source-inventory-game-card"
    summary={<><strong>{title}</strong><span>{summary}</span></>}>
    {()=><><GameRetry gameId={gameId} actions={actions}/>{children()}</>}
  </InventoryDetails>;
}

function PlaybackCheckEvidence({candidate,now}:{candidate:CandidateSummary;now:number}) {
  const availability=candidate.availability;
  const timed=availability.kind==='unavailable'||availability.kind==='checking'&&availability.progress.kind!=='queued';
  const clock=useGameClock(timed);
  return candidateEvidence(candidate,clock??now);
}

function FeedLink({candidate,label=candidate.label}:{candidate:CandidateSummary;label?:string}){
  const query=new URLSearchParams({gameId:candidate.gameId,candidateId:candidate.id});
  return <a href={`/api/feed-link?${query}`} target="_blank" rel="noopener noreferrer" aria-label={`Open source for ${candidate.label}`}
    className="text-[#ffac9b] underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#ffac9b]">
    {label}
  </a>;
}

const checkLabel:Record<ReturnType<typeof candidateCheckState>,string>={
  available:'Playable',waiting:'First check pending',queued:'Queued',active:'Checking',deferred:'Check incomplete',scheduled:'Not live yet',unavailable:'Not playable',
};

function SourceFeedChecks({candidates,health,at,now,onWatch}:{candidates:CandidateSummary[];health:SourcesSnapshot['games'][number]['health'];at:number;now:number;onWatch?:WatchFeed}) {
  if(!candidates.length)return null;
  const available=candidates.filter(candidate=>candidate.availability.kind==='playable');
  const remaining=candidates.filter(candidate=>candidate.availability.kind!=='playable');
  const progress=feedProgressSummary(health);
  return <div className="source-inventory-candidates">
    {available.length>0&&<><strong>Playable feeds</strong><ul>{available.map(candidate=><li key={candidate.id}>
      <span>{candidate.label}</span>
      {onWatch&&<button type="button" className="button subtle" aria-label={`Watch ${candidate.label}`} onClick={()=>onWatch(candidate.gameId,candidate.id)}>Watch</button>}
      <FeedLink candidate={candidate} label="Open source"/>
      {candidate.availability.kind==='playable'&&<span className="source-inventory-check" data-state="playable">Last success {time(candidate.availability.checkedAt)}</span>}
    </li>)}</ul></>}
    {progress&&<p className="source-inventory-progress" role="status">{progress}</p>}
    {remaining.length>0&&<ul aria-label="Other feed checks">{remaining.map(candidate=><li key={candidate.id}>
      <FeedLink candidate={candidate}/><InventoryDetails className="source-inventory-feed-details"
        summary={<span data-state={candidateCheckState(candidate)}>{checkLabel[candidateCheckState(candidate)]}</span>}>
        {()=><span className="source-inventory-check" data-state={candidate.availability.kind}><PlaybackCheckEvidence candidate={candidate} now={now}/>
          {candidate.availability.kind==='unavailable'?` · Checked ${time(candidate.availability.checkedAt)} · ${age(candidate.availability.checkedAt,at)}`:''}
        </span>}
      </InventoryDetails></li>)}</ul>}
  </div>;
}

type InventoryGame=SourcesSnapshot['games'][number];
const clockTime=(value:number)=>new Date(value).toLocaleTimeString([],{hour:'numeric',minute:'2-digit'});

function eventSourceRows(game:InventoryGame,snapshot:SourcesSnapshot) {
  const links=new Map<string,InventoryGame['sourceLinks']>();
  for(const link of game.sourceLinks)links.set(link.sourceId,[...(links.get(link.sourceId)??[]),link]);
  return [...links].map(([sourceId,sourceLinks])=>{
    const health=game.sources.find(row=>row.sourceId===sourceId)?.health??sourceLinks[0].health;
    return {sourceId,links:sourceLinks,health,
      source:snapshot.sources.find(source=>source.id===sourceId),
      candidates:game.candidates.filter(candidate=>candidate.sourceIds.includes(sourceId)),
      status:sourceRowStatus(health,sourceLinks.map(link=>link.evidence),game.candidates.filter(candidate=>candidate.sourceIds.includes(sourceId)))};
  }).sort((left,right)=>toneRank[left.status.tone]-toneRank[right.status.tone]);
}

function EventSourceRows({rows,snapshot,now,onWatch}:{rows:ReturnType<typeof eventSourceRows>;snapshot:SourcesSnapshot;now:number;onWatch?:WatchFeed}) {
  if(!rows.length)return null;
  return <ul className="source-status-list" aria-label="Sources for this event">{rows.map(row=><li key={row.sourceId}>
    <InventoryDetails className="source-status-row" summary={<>
      <span className="source-status-dot" data-tone={row.status.tone} aria-hidden="true"/>
      <strong>{row.source?.name??row.sourceId}</strong>
      <span className="source-status-label" data-tone={row.status.tone}>{row.status.label}{row.status.retryAt?` · retry ${clockTime(row.status.retryAt)}`:''}</span>
    </>}>
      {()=><div className="source-status-detail">
        <SourceFeedChecks candidates={row.candidates} health={row.health} at={snapshot.at} now={now} onWatch={onWatch}/>
        <ul>{row.links.map(link=><li key={sourceLinkKey(link)}>
          <CopyLink url={listingHref(row.source,link.url)} label="Copy source link">{link.title}</CopyLink>
          {link.freshness==='stale-live'&&<span>Last seen {time(link.observedAt)}</span>}
          <ListingEvidence evidence={link.evidence} at={snapshot.at} health={link.health}/>
        </li>)}</ul>
      </div>}
    </InventoryDetails>
  </li>)}</ul>;
}

function SourceLinks({source,links,snapshot,now,actions}:{source:Source;links:Source['links'];snapshot:SourcesSnapshot;now:number;actions:InventoryActions}) {
  const groups=groupSourceLinks(links);
  if(!groups.size)return null;
  return <div className="source-inventory-list source-inventory-source-games">{[...groups].map(([key,gameLinks])=>{
    const game=snapshot.games.find(row=>row.gameId===gameLinks[0].gameId);
    const candidates=game?.candidates.filter(candidate=>candidate.sourceIds.includes(source.id))??[];
    const sourceGame=game?.sources.find(row=>row.sourceId===source.id);
    const health=sourceGame?.health??gameLinks[0].health;
    const sharedEvidence=gameLinks.length>1?sourceGame?.groupedEvidence:null;
    return <SourceGameCard key={key} title={game?.name??gameLinks[0].title} gameId={game?.gameId??null} actions={actions}
      summary={`${feedCountLabel(health)} · ${gameLinks.length} ${gameLinks.length===1?'listing':'listings'}`}>
      {()=><><SourceFeedChecks candidates={candidates} health={health} at={snapshot.at} now={now} onWatch={game?.watchable?actions.watch:undefined}/>
      {sharedEvidence&&<ListingEvidence evidence={sharedEvidence} at={snapshot.at} health={sharedEvidence.health}/>}
      <ul>{gameLinks.map((link,index)=><li key={sourceLinkKey(link)}><CopyLink url={listingHref(source,link.url)} label="Copy source link">{sharedEvidence?`Listing ${index+1}`:link.title}</CopyLink>
        {link.freshness==='stale-live'&&<span>Last seen {time(link.observedAt)}</span>}
        {!sharedEvidence&&<ListingEvidence evidence={link.evidence} at={snapshot.at} health={link.health}/>}</li>)}</ul></>}
    </SourceGameCard>;
  })}</div>;
}

function RetainedCatalogLinks({source,links,snapshot,league,now,actions}:{source:Source;links:Source['links'];
  snapshot:SourcesSnapshot;league:InventoryScope;now:number;actions:InventoryActions}) {
  const runs=source.id==='sportsurge-v2'?snapshot.sportsurgeV2:snapshot.streameast;
  const currentKeys=new Set(runs.current?.games.filter(game=>league==='all'||game.league===league).map(catalogGameKey)??[]);
  const retained=links.filter(link=>!currentKeys.has(link.gameId??link.url));
  if(!retained.length)return null;
  return <div className="source-inventory-catalog"><p>Retained {leagueName[league]} game links</p>
    <SourceLinks source={source} links={retained} snapshot={snapshot} now={now} actions={actions}/></div>;
}

function CollectionHealth({source}:{source:Source}) {
  const health=source.collectionHealth;
  if(health.kind!=='attention')return null;
  const reason={
    'parser-changed':'The source page format changed.',
    'empty-after-success':'This collection returned no listings after an earlier successful collection.',
    'player-drop':'A game page stopped publishing supported free players.',
    'collection-failed':health.currentCount>0?'The latest collection failed after collecting some listings. Previously saved listings are retained below.':
      source.links.length>0?'The latest collection failed. Previously saved listings are retained below.':'The latest collection failed; no new listing count was confirmed.',
  }[health.reason];
  return <div className="source-inventory-coverage-alert" role="note"><AlertTriangle size={16} aria-hidden="true"/>
    <div><strong>Source collection needs attention</strong><p>{reason}</p>
      {health.reason==='collection-failed'?<p>Last successful scan {time(health.baselineAt)}. Latest attempt failed {time(health.currentAt)}; {health.currentCount>0?`${health.currentCount} ${health.currentCount===1?'listing was':'listings were'} collected`:'no new listing count was confirmed'}.</p>:
        <p>{health.reason==='player-drop'?'Feeds found':health.reason==='parser-changed'?'Collected results':'Listings'}: {health.baselineCount} at {time(health.baselineAt)} → {health.currentCount} at {time(health.currentAt)}. Source availability may have changed.</p>}</div>
  </div>;
}

function catalogGameKey(game:{gameId:string|null;url:string}) {
  return game.gameId??game.url;
}

function catalogGameGroups<T extends {gameId:string|null;url:string}>(games:T[]) {
  const groups=new Map<string,T[]>();
  for(const game of games){
    const key=catalogGameKey(game);
    groups.set(key,[...(groups.get(key)??[]),game]);
  }
  return groups;
}

function SportsurgeRun({run,league,snapshot,now,isCurrent,links,actions}:{run:SportsurgeCatalogView;league:InventoryScope;
  snapshot:SourcesSnapshot;now:number;isCurrent:boolean;links:Source['links'];actions:InventoryActions}) {
  const games=run.games.filter(game=>league==='all'||game.league===league);
  const groupedGames=catalogGameGroups(games);
  const rejectedGames=run.rejectedGames.filter(game=>league==='all'||game.league===league);
  const catalogIssues=run.catalogIssues.filter(issue=>league==='all'||issue.league===league);
  return <div className="source-inventory-catalog">
    {rejectedGames.length>0&&<details className="source-inventory-diagnostics"><summary>Rejected game links</summary><ul>
      {rejectedGames.map((game,index)=><li key={`${game.league}:${index}`}>{game.title || `${game.league.toUpperCase()} listing`}: {game.reason}</li>)}
    </ul></details>}
    {catalogIssues.length>0&&<details className="source-inventory-diagnostics"><summary>Catalog identity notices</summary><ul>
      {catalogIssues.map((issue,index)=><li key={`${issue.league}:${index}`}>{issue.title}: {issue.reason}</li>)}
    </ul></details>}
    {groupedGames.size>0&&<div className="source-inventory-list source-inventory-source-games">{[...groupedGames].map(([key,listings])=>{
      const game=listings[0];
      const currentGame=isCurrent?snapshot.games.find(row=>row.gameId===game.gameId):undefined;
      const candidates=currentGame?.candidates.filter(candidate=>candidate.sourceIds.includes('sportsurge-v2'))??[];
      const health=currentGame?.sources.find(row=>row.sourceId==='sportsurge-v2')?.health;
      const available=health?.counts.available;
      const providerRows=listings.reduce((count,listing)=>count+(listing.detail.kind==='collected'?listing.detail.providers.length:0),0);
      return <SourceGameCard key={key} title={game.title} gameId={isCurrent?game.gameId:null} actions={actions} summary={isCurrent?
        `${available===undefined?'':`${available} playable · `}${providerRows} provider rows`:`Saved scan · ${providerRows} provider rows`}>
        {()=><>{health&&<SourceFeedChecks candidates={candidates} health={health} at={snapshot.at} now={now} onWatch={currentGame?.watchable?actions.watch:undefined}/>}
        {isCurrent&&links.filter(link=>link.freshness==='stale-live'&&catalogGameKey(link)===key).map(link=><p key={link.url}>Retained listing: {link.title} · Last seen {time(link.observedAt)}</p>)}
        {listings.map(listing=><div key={listing.url} className="source-inventory-listing">
          <p><CopyLink url={listing.url} label="Copy source link">Game listing</CopyLink> · {listing.gameId?'Matched to ESPN':matchReasonLabel[listing.matchReason || 'other']} · {listing.detail.kind==='collected'?`${listing.detail.providers.length} provider rows`:listing.detail.kind==='failed'?`Detail failed (${catalogFailureLabel[listing.detail.reason]})`:'Detail pending'}</p>
          {isCurrent&&links.filter(link=>link.url===listing.url).map(link=><ListingEvidence key={link.url} evidence={link.evidence} at={snapshot.at} health={link.health}/>)}
          {listing.detail.kind==='collected'&&<ul>{listing.detail.providers.map(provider=><li key={provider.id}>
            {provider.destination.kind==='link'?<span>{provider.label} · Listed for the custom player</span>:
              <span>{provider.label} · {provider.destination.kind==='malformed'?'Malformed':'Rejected'} ({provider.destination.reason}){provider.destination.kind==='rejected'&&provider.destination.display?` · ${provider.destination.display}`:''}</span>}
          </li>)}</ul>}
        </div>)}</>}
      </SourceGameCard>;
    })}</div>}
  </div>;
}

function StreameastRun({run,league,snapshot,now,isCurrent,links,actions}:{run:StreameastCatalogView;league:InventoryScope;
  snapshot:SourcesSnapshot;now:number;isCurrent:boolean;links:Source['links'];actions:InventoryActions}) {
  const games=run.games.filter(game=>league==='all'||game.league===league);
  const groupedGames=catalogGameGroups(games);
  const rejectedGames=run.rejectedGames.filter(game=>league==='all'||game.league===league);
  return <div className="source-inventory-catalog">
    {rejectedGames.length>0&&<details className="source-inventory-diagnostics"><summary>Rejected game links · {rejectedGames.length}</summary><ul>
      {rejectedGames.map((game,index)=><li key={`${game.league}:${index}`}>{game.title}: {game.reason}</li>)}
    </ul></details>}
    {groupedGames.size>0&&<div className="source-inventory-list source-inventory-source-games">{[...groupedGames].map(([key,listings])=>{
      const game=listings[0];
      const currentGame=isCurrent?snapshot.games.find(row=>row.gameId===game.gameId):undefined;
      const candidates=currentGame?.candidates.filter(candidate=>candidate.sourceIds.includes('streameast'))??[];
      const health=currentGame?.sources.find(row=>row.sourceId==='streameast')?.health;
      const available=health?.counts.available;
      const serverRows=listings.reduce((count,listing)=>count+(listing.detail.kind==='collected'?listing.detail.servers.length:0),0);
      const savedDetails=listings.map(listing=>{
        const reference=listing.retainedDetail;
        if(!reference)return null;
        const detail=snapshot.streameast[reference.run]?.games.find(row=>row.id===reference.eventId&&row.url===reference.eventUrl)?.detail;
        return detail?.kind==='collected'?detail:null;
      });
      const savedRows=savedDetails.reduce((count,detail)=>count+(detail?.servers.length??0),0);
      return <SourceGameCard key={key} title={game.title} gameId={isCurrent?game.gameId:null} actions={actions} summary={isCurrent?
        `${available===undefined?'':`${available} playable · `}${serverRows} current server rows${savedRows?` · ${savedRows} saved server rows`:''}`:`Saved scan · ${serverRows} server rows`}>
        {()=><>{health&&<SourceFeedChecks candidates={candidates} health={health} at={snapshot.at} now={now} onWatch={currentGame?.watchable?actions.watch:undefined}/>}
        {isCurrent&&links.filter(link=>link.freshness==='stale-live'&&catalogGameKey(link)===key).map(link=><p key={link.url}>Retained listing: {link.title} · Last seen {time(link.observedAt)}</p>)}
        {listings.map((listing,index)=>{
          const saved=savedDetails[index];
          const shown=listing.detail.kind==='collected'?listing.detail:saved;
          return <div key={listing.url} className="source-inventory-listing">
          <p><CopyLink url={listing.url} label="Copy source link">Game listing</CopyLink> · {listing.gameId?'Matched to ESPN':matchReasonLabel[listing.matchReason || 'other']} · {listing.detail.kind==='collected'?`${listing.detail.servers.length} server rows`:listing.detail.kind==='failed'?`Detail failed (${catalogFailureLabel[listing.detail.reason]})`:'Detail pending'}</p>
          {isCurrent&&links.filter(link=>link.url===listing.url).map(link=><ListingEvidence key={link.url} evidence={link.evidence} at={snapshot.at} health={link.health}/>)}
          {saved&&<p>Saved server rows · last collected {time(saved.at)} · {saved.servers.length} rows</p>}
          {shown&&<ul>{shown.servers.map(server=><li key={server.id}>
            <CopyLink url={server.url} label="Copy server link">{server.label}</CopyLink> · {server.availability.kind==='free-channel'?'Free compatible channel':
              server.availability.kind==='free-wikisport'?'Free compatible Wikisport player':
              server.availability.kind==='free-page'?'Free compatible page':
              server.availability.kind==='free-unsupported'?'Free · unsupported player':server.availability.kind==='free-unresolved'?'Free · player unresolved':
                server.availability.kind==='premium'?'Premium':'Access unresolved'}
          </li>)}</ul>}
        </div>;})}</>}
      </SourceGameCard>;
    })}</div>}
  </div>;
}

function CollectorHistory({source,snapshot,league,now,actions}:{source:Source;snapshot:SourcesSnapshot;league:InventoryScope;now:number;actions:InventoryActions}) {
  const isSportsurge=source.id==='sportsurge-v2';
  const runs=isSportsurge?snapshot.sportsurgeV2:snapshot.streameast;
  const current=runs.current;
  const lastComplete=runs.lastComplete?.runId===current?.runId?null:runs.lastComplete;
  const previous=runs.previous?.runId===current?.runId||runs.previous?.runId===lastComplete?.runId?null:runs.previous;
  const renderRun=(slot:'current'|'previous')=>isSportsurge?
    snapshot.sportsurgeV2[slot]&&<SportsurgeRun run={snapshot.sportsurgeV2[slot]} league={league} snapshot={snapshot} now={now}
      isCurrent={slot==='current'} links={source.links} actions={actions}/>:snapshot.streameast[slot]&&
      <StreameastRun run={snapshot.streameast[slot]} league={league} snapshot={snapshot} now={now}
        isCurrent={slot==='current'} links={source.links} actions={actions}/>;
  return <div className="source-settings-history">
    {!snapshot.browserCollectorsAvailable&&<div className="source-settings-unavailable" role="note">
      <AlertTriangle size={17} aria-hidden="true" />
      <div><strong>Browser collector unavailable</strong><p>This environment cannot collect new listings right now. Saved scans below show earlier collection, not a live collector status.</p></div>
    </div>}
    {current?renderRun('current'):<p>No collection checkpoint recorded yet.</p>}
    {previous&&<InventoryDetails className="source-settings-history-details source-settings-previous"
      summary={<>Previous partial or interrupted scan · {time(previous.receivedAt)}</>}>
      {()=>renderRun('previous')}
    </InventoryDetails>}
  </div>;
}

export function SourceInventory({gameIds,branding,onWatch}:{gameIds:string[];branding?:{games:readonly BrandedGame[]};onWatch?:WatchFeed}) {
  const [snapshot,setSnapshot]=useState<SourcesSnapshot|null>(null);
  const [view,setView]=useState<'sources'|'games'>('sources');
  const [selectedLeague,setSelectedLeague]=useState<InventoryScope|null>(null);
  const league=selectedLeague??branding?.games.find(game=>gameIds.includes(game.id))?.league??'nfl';
  const [filters,setFilters]=useState<Record<InventoryScope,ScopeFilters>>(()=>({all:defaultScopeFilters(),nfl:defaultScopeFilters(),ncaaf:defaultScopeFilters(),nba:defaultScopeFilters(),wnba:defaultScopeFilters(),nhl:defaultScopeFilters(),mlb:defaultScopeFilters(),f1:defaultScopeFilters(),'nascar-cup':defaultScopeFilters(),'nascar-truck':defaultScopeFilters(),motogp:defaultScopeFilters(),motorsport:defaultScopeFilters(),ufc:defaultScopeFilters(),boxing:defaultScopeFilters(),wwe:defaultScopeFilters(),tna:defaultScopeFilters(),aew:defaultScopeFilters(),wrestling:defaultScopeFilters()}));
  const {sourceQuery,sourceFilter,gameQuery,gameLimit,period}=filters[league];
  const updateFilters=(change:Partial<ScopeFilters>)=>setFilters(current=>({...current,[league]:{...current[league],...change}}));
  const [error,setError]=useState('');
  const [loading,setLoading]=useState(false);
  const [retryState,setRetryState]=useState<RetryState>({kind:'idle'});
  const [renderNow,setRenderNow]=useState(()=>Date.now());
  const dayNow=useGameClock(view==='games','day');
  const filterNow=Math.max(renderNow,dayNow??0);
  const selectedGameIds=[...new Set(gameIds)].slice(0,4);
  const selectedGames=new Set(gameIds);
  const brandedGames=new Map(branding?.games.map(game=>[game.id,game]));
  const scoped=useMemo(()=>snapshot?scopeInventory(snapshot,league):null,[snapshot,league]);
  const sources=[...(scoped?.sources??[])].sort((left,right)=>
    (sourceOrder.get(left.source.id)??3)-(sourceOrder.get(right.source.id)??3));
  const visibleSources=sources.filter(({source,summary})=>{
    if(!snapshot)return false;
    if(!source.name.toLowerCase().includes(sourceQuery.trim().toLowerCase()))return false;
    if(sourceFilter==='attention')return summary.attention;
    if(sourceFilter==='checked')return summary.health.counts.available>0;
    if(sourceFilter==='listings')return source.collectionMode==='listings-only';
    return true;
  });
  const query=gameQuery.trim().toLowerCase();
  const listedGames=scoped?.games.filter(game=>{
    if(!game.name.toLowerCase().includes(query))return false;
    if(period==='all')return true;
    if(period==='live')return brandedGames.get(game.gameId)?.status==='in';
    const start=game.date?Date.parse(game.date):NaN;
    return Number.isFinite(start)&&relativeStartDay({start,now:filterNow,timeZone:snapshot?.window?.timeZone??'America/Chicago'})===(period==='today'?'Today':'Tomorrow');
  })||[];
  const visibleGames=listedGames.slice(0,gameLimit);
  const eventTime=useMemo(()=>createInventoryEventTimeFormatter(snapshot?.window?.timeZone??'America/Chicago'),[snapshot?.window?.timeZone]);
  const overview=scoped?.overview;
  const scheduleComplete=overview?.scheduleComplete;
  const gameList=useRef<HTMLDivElement|null>(null);
  const resetGameSearch=(value:string)=>{
    updateFilters({gameQuery:value,gameLimit:GAME_PAGE_SIZE});
    if(gameList.current)gameList.current.scrollTop=0;
  };
  const poller=useRef<ReturnType<typeof createInventoryPoller>|null>(null);
  const retryActive=useRef<AbortController|null>(null);
  const load=()=>poller.current?.refresh()??Promise.resolve();
  useEffect(()=>{
    const readSources=createSourceReader('/api/sources',SourcesSnapshotSchema);
    const reader=createInventoryPoller(async signal=>{
      setLoading(true);
      try {
        const data=await readSources(signal);
        if(!signal.aborted){setSnapshot(data);setRenderNow(Date.now());setError('');}
        return feedPollDelay({health:data.overview.filter(row=>row.scope==='all').map(row=>row.health),
          collecting:data.sportsurgeV2.current?.state.kind==='collecting'||data.streameast.current?.state.kind==='collecting'||
            data.sources.some(source=>!source.pending&&source.links.some(link=>link.evidence.kind==='pending'))},Date.now());
      }catch(error){
        if(!signal.aborted)setError(error instanceof Error?error.message:'Source inventory is unavailable.');
        return 5000;
      }finally{if(!signal.aborted)setLoading(false);}
    });
    poller.current=reader;
    return()=>{reader.stop();poller.current=null;retryActive.current?.abort();retryActive.current=null;};
  },[]);
  const retryChecks=async(requestedGameIds:string[])=>{
    if(!requestedGameIds.length||retryActive.current)return;
    const targetGameIds=[...new Set(requestedGameIds)].slice(0,4);
    const controller=new AbortController();
    retryActive.current=controller;
    setRetryState({kind:'submitting',gameIds:targetGameIds});
    try{
      const response=await fetch('/api/sources',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({kind:'check-sources',gameIds:targetGameIds,retry:true}),signal:controller.signal});
      if(!response.ok)throw new Error('Source checks could not restart.');
      if(controller.signal.aborted)return;
      setRetryState({kind:'success',gameIds:targetGameIds});
      await load();
    }catch{if(!controller.signal.aborted)setRetryState({kind:'error',gameIds:targetGameIds});}
    finally{if(retryActive.current===controller)retryActive.current=null;}
  };
  const actions:InventoryActions={retry:retryChecks,retryState,watch:onWatch};
  const retryNames=retryState.kind==='idle'?'':retryState.gameIds.map(id=>snapshot?.games.find(game=>game.gameId===id)?.name??id).join(', ');
  const content=snapshot&&<>
      <p className="source-inventory-time">Snapshot updated {time(snapshot.at)}{loading?' · Updating…':''}</p>
      <p className="source-inventory-scope-note">Feed discovery covers all supported sports today and tomorrow in America/Chicago, including live games. These filters only change the displayed results.</p>
      {overview&&<div className="source-inventory-overview" aria-label={`${leagueName[league]} inventory totals`}>
        <div><strong>{countLabel(overview.health.counts.available,league!=='all'&&overview.unclassifiedGameCount>0)}</strong><span>Playable feeds</span></div>
        <div><strong>{countLabel(overview.gameCount,league!=='all'&&overview.unclassifiedGameCount>0)}</strong><span>Scheduled and live events</span></div>
        <div><strong>{sources.length}</strong><span>Sources</span></div>
      </div>}
      {(scoped?.unclassifiedGames.length??0)>0&&<p className="source-inventory-scope-note" role="note">{scoped?.unclassifiedGames.length} {scoped?.unclassifiedGames.length===1?'game could':'games could'} not be assigned to a league from the current board. {league==='all'?'These games are included in All results.':'Counts may be incomplete; open Games for unclassified details.'}</p>}
      {overview&&<p className="source-inventory-progress" role="status">{feedProgressSummary(overview.health)||'No pending feed checks in this view.'}</p>}
      <details className="source-inventory-explainer">
        <summary>How these counts work</summary>
        <p>A feed counts as playable once the app sees video advancing. The next background check is due after {Math.round((snapshot.at-snapshot.windowStartAt)/60_000)} minutes. Watching the feed can confirm it again without opening another player. The feed stays available for up to one extra minute while the check runs or waits to start.</p>
        <p>Each feed shows its last successful check. Retry times show when checks can start. Several listings can point to the same server. If a source refresh fails, its earlier listings may still work.</p>
      </details>
      <div className="source-inventory-views" role="group" aria-label="Inventory view">
        <button type="button" aria-pressed={view==='sources'} onClick={()=>setView('sources')}>Sources</button>
        <button type="button" aria-pressed={view==='games'} onClick={()=>setView('games')}>Games</button>
      </div>
      {view==='sources'?<>
      <div className="source-inventory-filters"><label>Find a source<input type="search" value={sourceQuery} onChange={event=>updateFilters({sourceQuery:event.target.value})} placeholder="Source name" /></label>
        <label>Show<select value={sourceFilter} onChange={event=>{const value=event.target.value;if(value==='all'||value==='attention'||value==='checked'||value==='listings')updateFilters({sourceFilter:value});}}>
          <option value="all">All</option><option value="attention">Needs attention</option><option value="checked">With playable feeds</option><option value="listings">Listings only</option>
        </select></label></div>
      <p className="source-inventory-result" aria-live="polite">Showing {visibleSources.length} of {sources.length} {leagueName[league]} sources</p>
      {visibleSources.length===0?<p className="source-inventory-state">{sources.length===0?'No sources reported yet.':'No sources match these filters.'}</p>:<div className="source-inventory-list source-inventory-source-list">
        {visibleSources.map(({source,summary,links,unclassifiedLinks,otherEventLinks})=><InventoryDetails key={source.id} className="source-inventory-item"
          summary={<><span className="source-inventory-source-summary">{branding?<span className="source-inventory-title-row"><LogoMark key={source.id} src={sourceIcons[source.id]} fallback={source.name.slice(0,1).toUpperCase()}/><strong>{source.name}</strong></span>:<strong>{source.name}</strong>}<span>{feedCountLabel(summary.health,summary.incomplete)} · {countLabel(summary.matchedGameCount,summary.incomplete)} matched games{unclassifiedLinks.length?` · ${unclassifiedLinks.length} unclassified streams`:''}</span><span>{feedProgressSummary(summary.health)}</span><span className="source-inventory-source-age">{source.id==='sportsurge-v2'?snapshot.sportsurgeV2.current?`Checkpoint ${age(snapshot.sportsurgeV2.current.receivedAt,snapshot.at)}`:'No checkpoint':source.id==='streameast'?snapshot.streameast.current?`Checkpoint ${age(snapshot.streameast.current.receivedAt,snapshot.at)}`:'No checkpoint':source.lastAttempt?`Fetch ${age(source.lastAttempt.at,snapshot.at)}`:'No fetch yet'}</span></span><StatusBadge status={summary.status}/></>}>
          {()=><><p>{source.id==='streameast' ? snapshot.streameast.current ? `Shared catalog checkpoint ${time(snapshot.streameast.current.receivedAt)} · ${age(snapshot.streameast.current.receivedAt,snapshot.at)}`:snapshot.browserCollectorsAvailable?'Waiting for browser collection':'Browser collector unavailable':
            source.id==='sportsurge-v2' ? snapshot.sportsurgeV2.current ? `Shared catalog checkpoint ${time(snapshot.sportsurgeV2.current.receivedAt)} · ${age(snapshot.sportsurgeV2.current.receivedAt,snapshot.at)}`:snapshot.browserCollectorsAvailable?'Waiting for browser collection':'Browser collector unavailable':
            source.pending?'Listed for future integration':source.lastAttempt ?
              `Source fetch ${time(source.lastAttempt.at)} · ${age(source.lastAttempt.at,snapshot.at)} · ${attemptLabel[source.lastAttempt.outcome]}${source.lastAttempt.outcome==='failed'&&source.lastAttempt.failure?` · ${failureLabel[source.lastAttempt.failure]}`:''}`:
              'No fetch recorded yet'}
          </p>
          <SourceScopeStatus source={source} league={league}/>
          <p>{source.collectionMode==='listings-only'?'Listings only':'Compatible feed discovery'}{source.pending?' · Integration pending':''}</p>
          {source.id!=='sportsurge-v2'&&source.id!=='streameast'&&<CollectionHealth source={source}/>}
          <div className="source-inventory-public-links">{sourceListingUrls(source,league).map((url,index)=><CopyLink key={url} url={url} label="Copy source link">{index===0?'Listing page':publicLinkLabel(url)}</CopyLink>)}</div>
          {(source.id==='sportsurge-v2'||source.id==='streameast')&&<CollectorHistory source={source} snapshot={snapshot} league={league} now={renderNow} actions={actions}/>}
          {(source.id==='sportsurge-v2'||source.id==='streameast')&&<RetainedCatalogLinks source={source} links={links}
            snapshot={snapshot} league={league} now={renderNow} actions={actions}/>}
          {source.id!=='sportsurge-v2'&&source.id!=='streameast'&&<SourceLinks source={source} links={links} snapshot={snapshot} now={renderNow} actions={actions}/>}
          {otherEventLinks.length>0&&<details className="source-inventory-diagnostics"><summary>Other events · {otherEventLinks.length}</summary>
            <SourceLinks source={source} links={otherEventLinks} snapshot={snapshot} now={renderNow} actions={actions}/></details>}
          {unclassifiedLinks.length>0&&<details className="source-inventory-diagnostics"><summary>Unclassified streams · {unclassifiedLinks.length}</summary><ul>{unclassifiedLinks.map(link=><li key={sourceLinkKey(link)}>{link.title}</li>)}</ul></details>}
          {source.unmatchedListingCount>0&&<details className="source-inventory-diagnostics"><summary>All-league matching diagnostics · {source.unmatchedListingCount} links</summary>
            <ul>{source.unmatchedReasons.map(item=><li key={item.reason}>{matchReasonLabel[item.reason]}: {item.count}</li>)}</ul></details>}
          </>}
        </InventoryDetails>)}
      </div>}</> : <>
      <h4>{leagueName[league]} events today and tomorrow</h4>
      <div className="source-inventory-views" role="group" aria-label="Event time filter">
        {(['all','live','today','tomorrow'] as const).filter(value=>value!=='live'||branding?.games.some(game=>game.status!==undefined)).map(value=><button
          key={value} type="button" aria-pressed={period===value} onClick={()=>{updateFilters({period:value,gameLimit:GAME_PAGE_SIZE});if(gameList.current)gameList.current.scrollTop=0;}}>
          {{all:'All events',live:'Live',today:'Today',tomorrow:'Tomorrow'}[value]}</button>)}
      </div>
      <div className="source-inventory-game-search"><label htmlFor={`listed-game-search-${league}`}>Find a listed game</label>
        <div><input id={`listed-game-search-${league}`} type="search" aria-label="Find a listed game" value={gameQuery} onChange={event=>resetGameSearch(event.target.value)} placeholder="Team or game"/>
          <button type="button" onClick={()=>resetGameSearch('')} disabled={!gameQuery}>Clear</button></div>
        <p aria-live="polite">Showing {visibleGames.length} of {listedGames.length} {query?`matching games (${scoped?.games.length??0} listed total)`:'games'}{listedGames.length>0?` · Page ${Math.ceil(visibleGames.length/GAME_PAGE_SIZE)} of ${Math.ceil(listedGames.length/GAME_PAGE_SIZE)}`:''}</p></div>
      {scoped?.games.length===0?<p className="source-inventory-state">{scheduleComplete?league==='all'?'No games or events today or tomorrow.':`No ${leagueName[league]} games or events today or tomorrow.`:
        `The ${league==='all'?'combined':leagueName[league]} schedule is incomplete. No empty schedule has been confirmed.`}</p>:
        listedGames.length===0?<p className="source-inventory-state">No listed games match your search.</p>:
        <div ref={gameList} className="source-inventory-list source-inventory-game-list" role="region" aria-label={`${leagueName[league]} games with listed sources`} tabIndex={0}
          onScroll={event=>{
            const list=event.currentTarget;
            const nearBottom=list.scrollHeight-list.scrollTop-list.clientHeight<80;
            if(nearBottom&&visibleGames.length<listedGames.length)
              updateFilters({gameLimit:Math.min(gameLimit+GAME_PAGE_SIZE,listedGames.length)});
          }}>{visibleGames.map(game=>{
            const rows=eventSourceRows(game,snapshot);
            return <InventoryDetails key={game.gameId} className="source-inventory-item"
          summary={<><span className="source-inventory-source-summary">{branding?<GameTitle name={game.name} game={brandedGames.get(game.gameId)}/>:<strong>{game.name}</strong>}
            <span>{game.date&&Number.isFinite(Date.parse(game.date))?<time dateTime={game.date}>{eventTime(game.date,renderNow)}</time>:'Start time not confirmed'}</span>
            <span>{feedStateSummary(game.candidates)}</span></span>{selectedGames.has(game.gameId)&&<span className="source-inventory-badge">Selected</span>}</>}>
          {()=><><p role="status">{gameFeedMessage(game)}</p>
          <GameRetry gameId={game.gameId} actions={actions}/>
          <SourceFeedChecks candidates={game.candidates.filter(candidate=>candidate.availability.kind==='playable')} health={game.health} at={snapshot.at} now={renderNow} onWatch={game.watchable?onWatch:undefined}/>
          {game.sharedRoutes.map(route=><p className="source-inventory-shared-route" key={route.id}>{route.candidateIds.map(id=>game.candidates.find(candidate=>candidate.id===id)?.label||id).join(' and ')} reach the same published server route. These remain separate player entries.</p>)}
          <EventSourceRows rows={rows} snapshot={snapshot} now={renderNow} onWatch={game.watchable?onWatch:undefined}/></>}
        </InventoryDetails>;})}<div className="source-inventory-game-pagination">{visibleGames.length<listedGames.length?
          <button type="button" className="button subtle" onClick={()=>updateFilters({gameLimit:Math.min(gameLimit+GAME_PAGE_SIZE,listedGames.length)})}>Load more games</button>:
           <span>All {listedGames.length} games shown</span>}</div></div>}
      {(scoped?.unclassifiedGames.length??0)>0&&<details className="source-inventory-diagnostics"><summary>Games awaiting league classification · {scoped?.unclassifiedGames.length}</summary><ul>{scoped?.unclassifiedGames.map(game=><li key={game.gameId}>{game.name}</li>)}</ul></details>}
      </>}
    </>;
  return <section className="source-inventory source-settings" aria-label="Source inventory">
    <div className="source-inventory-heading"><div><h3>Source activity</h3><p>Listings, collection, and feed check evidence for upcoming and live games.</p></div>
      <div className="source-inventory-actions"><button className="button subtle" type="button" onClick={()=>void retryChecks(selectedGameIds)} disabled={!selectedGameIds.length||retryState.kind==='submitting'}>{retryState.kind==='submitting'?'Requesting retry…':`Retry room checks${selectedGameIds.length?` (${selectedGameIds.length})`:''}`}</button>
      <button className="button subtle" type="button" onClick={()=>void load()} disabled={loading&&!snapshot}><RefreshCw size={14}/>Reload status</button></div></div>
    <p className="source-inventory-feedback" role="status" aria-live="polite">{retryState.kind==='submitting'?`Retry request pending for ${retryNames}.`:retryState.kind==='success'?`Retry request accepted for ${retryNames}. Checks run when eligible and capacity is available.`:retryState.kind==='error'?`Retry request failed for ${retryNames}. Try again.`:selectedGameIds.length===0?'Expand a game to retry its checks, or add games to your room.':''}</p>
    {loading&&!snapshot&&<p className="source-inventory-state">Loading source inventory…</p>}
    {error&&<p className="source-inventory-error" role="alert">{error}</p>}
    {snapshot&&<div className="source-inventory-leagues">
      <div className="source-inventory-filters"><label>League<select aria-label="League" value={league}
        onChange={event=>{if(isInventoryScope(event.target.value))setSelectedLeague(event.target.value);}}>
        {Object.entries(leagueName).map(([value,label])=><option key={value} value={value}>{label}</option>)}
      </select></label></div>
      {content}
    </div>}
  </section>;
}
