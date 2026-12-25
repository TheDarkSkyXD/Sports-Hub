import type { CandidateLocator, CollectionAttempt, DetailEvidence, Game, League, Match, MissingPlayerReason, Observation, ResolvedPlayer, SeasonMembership, SourceAttempt, SourceEventBinding, StoredSportsurgeCatalog, StoredStreameastCatalog, VerificationTarget } from '../shared.ts';
import type { WorkingFeed } from './working-feed.ts';
import type {FeedCheck} from './feed-check.ts';

export type CandidateProbeResult=import('../shared.ts').MediaCheckResult;
export type CandidatePreparationResult={kind:'prepared';screen?:import('../shared.ts').VideoScreen}|Exclude<CandidateProbeResult,{kind:'playable'}>;

export type ProbeProgress={kind:'waiting'|'active';since:number};

export type ScheduleSource = { id: string; league: League; sport?: 'football' | 'basketball' | 'hockey' | 'baseball' | 'racing' | 'mma'; path: string; group: string | null };
export type ListingSource = { id: string; url: string; family: string; kind?: 'catalog' | 'pending' | 'browser-catalog'; name?: string; publicUrls?: readonly string[]; publicCategories?: readonly {league:League;url:string}[]; parserVersion?: number; leagues?: readonly League[] };
export type SchedulePartition = { games: Game[]; at: number; week?: number };
export type ScheduleHistoryIssue={kind:'loading';day:string}|{kind:'failed';day:string;reason:string};
export type ScheduleProgress=SchedulePartition&{league:League;horizonErrors?:string[];history?:ScheduleHistoryIssue};
export type ScheduleResult=Omit<ScheduleProgress,'history'>&{history?:Extract<ScheduleHistoryIssue,{kind:'failed'}>};
export type ListingResult = { observations: Observation[]; changedDetails?: string[]; outcome: 'parsed' | 'empty' | 'unsupported' | 'parser-changed' };

export class PartialListingReadError extends Error {
  readonly html:string;
  readonly retryAfterMs:number;
  constructor(html:string,failure:Error,retryAfterMs:number) {
    super(failure.message,{cause:failure});
    this.name='PartialListingReadError';
    this.html=html;
    this.retryAfterMs=retryAfterMs;
  }
}

export interface FootballRepository {
  finishedGameRetentionMinutes(): number;
  setFinishedGameRetentionMinutes(minutes:number):void;
  workingFeeds(): WorkingFeed[];
  replaceWorkingIdentity(gameId:string,identityHash:string,feeds:readonly WorkingFeed[]):void;
  removeWorkingGames(gameIds:readonly string[]):void;
  feedChecks(now:number):FeedCheck[];
  saveFeedCheck(check:FeedCheck):void;
  removeFeedCheck(gameId:string,identityHash:string):void;
  partition(id: string): SchedulePartition | undefined;
  savePartition(id: string, value: SchedulePartition): void;
  finals(): Game[];
  observe(observation: Observation, result: Match): void;
  observations(): Observation[];
  observation(id:string):Observation|null;
  sourceEventBindings():SourceEventBinding[];
  removeFinalEvidence(gameIds:readonly string[],now:number):void;
  sourceAttempts(): Record<string,SourceAttempt>;
  collectionHistory(now:number): CollectionAttempt[];
  saveListingAttempt(id:string, attempt:SourceAttempt, observations:{observation:Observation;result:Match}[],bindings?:SourceEventBinding[]):void;
  detailEvidence(): DetailEvidence[];
  saveDetailEvidence(value:DetailEvidence, observation?:{observation:Observation;result:Match}):void;
  sportsurgeCatalog(): {current:StoredSportsurgeCatalog|null;lastComplete:StoredSportsurgeCatalog|null;previous:StoredSportsurgeCatalog|null};
  saveSportsurgeCatalog(value:StoredSportsurgeCatalog,observations:{observation:Observation;result:Match}[],bindings?:SourceEventBinding[]): void;
  streameastCatalog(): {current:StoredStreameastCatalog|null;lastComplete:StoredStreameastCatalog|null;previous:StoredStreameastCatalog|null};
  saveStreameastCatalog(value:StoredStreameastCatalog,observations:{observation:Observation;result:Match}[]): void;
  membership(season: number): SeasonMembership | undefined;
  saveMembership(value: SeasonMembership): void;
  alias(oldId: string, gameId: string): void;
  aliases(): Record<string, string>;
  sweep(now: number): void;
  close(): void;
}

export type VerificationReleaseOwner = 'adapter' | 'pipeline';
type VerificationOperation<Result> = ((
  locator: CandidateLocator,
  signal: AbortSignal,
  onProgress: (progress: ProbeProgress) => void,
  target: VerificationTarget,
  releaseOwner?: VerificationReleaseOwner,
) => Promise<Result>) & { readonly concurrency?: number };

export type FootballDependencies = {
  browserCollectorsAvailable?:boolean;
  store: FootballRepository;
  schedules: readonly ScheduleSource[];
  sources: readonly ListingSource[];
  readSchedule: (source: ScheduleSource, now: number, signal: AbortSignal, onCurrent?: (result: ScheduleProgress) => void) => Promise<ScheduleResult>;
  closeSchedule?: () => Promise<void>;
  readSeasonMembership: (season: number, signal: AbortSignal) => Promise<SeasonMembership>;
  readHtml: (url: string, signal: AbortSignal) => Promise<string>;
  parseListings: (source: ListingSource, html: string, now: number) => ListingResult;
  parseListingBatch?: (sources: readonly ListingSource[], html: string, now: number) => ListingResult[];
  enrichObservation: (observation: Observation, html: string) => Observation;
  compatiblePlayers?: (gameId: string, observation: Observation, html: string) => ResolvedPlayer[];
  tvappPlayers?: (gameId:string,observation:Observation,html:string,signal:AbortSignal)=>Promise<ResolvedPlayer[]>;
  resolvePlayers?: (gameId:string,observation:Observation,html:string,signal:AbortSignal)=>Promise<ResolvedPlayer[]>;
  missingPlayerReason: (observation: Observation, html: string) => MissingPlayerReason;
  probeCandidate: VerificationOperation<CandidateProbeResult>;
  prepareCandidate?: VerificationOperation<CandidatePreparationResult>;
  releaseVerification?: (target:VerificationTarget)=>Promise<void>;
  probeIdentity?: (locator: CandidateLocator) => string;
  persistableLocator?: (locator: CandidateLocator) => boolean;
  retryAfterMs: (error: unknown) => number;
  now: () => number;
  id: () => string;
};
