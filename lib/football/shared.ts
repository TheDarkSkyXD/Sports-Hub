import { z } from 'zod';

export const LeagueSchema = z.enum(['nfl', 'ncaaf', 'nba', 'wnba', 'nhl', 'mlb', 'f1', 'nascar-cup', 'nascar-truck', 'motogp', 'motorsport', 'ufc', 'boxing', 'wwe', 'tna', 'aew', 'wrestling']);
export const SportSchema=z.enum(['football','basketball','hockey','baseball','motorsport','combat','wrestling']);
export const ProviderEventRefSchema=z.object({provider:z.literal('espn'),league:LeagueSchema,id:z.string().min(1)}).strict();
export const EventIdentitySchema=z.object({league:LeagueSchema,kickoff:z.number().int().nullable(),eventRef:ProviderEventRefSchema.optional(),sessionRef:ProviderEventRefSchema.optional(),
  subject:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('matchup'),teams:z.tuple([z.object({id:z.string(),name:z.string(),aliases:z.array(z.string())}),z.object({id:z.string(),name:z.string(),aliases:z.array(z.string())})])}),
    z.object({kind:z.literal('race'),round:z.string(),session:z.string()}),
    z.object({kind:z.literal('combat'),title:z.string()}),
    z.object({kind:z.literal('wrestling'),title:z.string()}),
  ])}).strict();
export type EventIdentity=z.infer<typeof EventIdentitySchema>;
const ProviderIdentityFields={eventRef:ProviderEventRefSchema.optional(),sessionRef:ProviderEventRefSchema.optional()};
const MatchupLeagueSchema = LeagueSchema.exclude(['f1','nascar-cup','nascar-truck','motogp','motorsport','ufc','boxing','wwe','tna','aew','wrestling']);
const RaceLeagueSchema=LeagueSchema.extract(['f1','nascar-cup','nascar-truck','motogp','motorsport']);
const CombatLeagueSchema=LeagueSchema.extract(['ufc','boxing']);
const WrestlingLeagueSchema=LeagueSchema.extract(['wwe','tna','aew','wrestling']);
const BrowserCatalogLeagueSchema = LeagueSchema.exclude(['wwe','tna','aew','wrestling']);
const BrowserEventIdSchema=z.string().regex(new RegExp('^(?:'+BrowserCatalogLeagueSchema.options.join('|')+'):\\d{1,12}$'));
const BrowserGameIdSchema=z.string().regex(new RegExp('^(?:(?:'+BrowserCatalogLeagueSchema.options.filter(league=>league!=='nfl').join('|')+')-)?\\d{1,20}$'));
function browserCategories<T extends z.ZodTypeAny>(category:T) {
  return z.record(z.string(),category).refine(values=>values.nfl!==undefined&&values.ncaaf!==undefined&&
    Object.keys(values).every(key=>BrowserCatalogLeagueSchema.safeParse(key).success),'Unknown or missing browser category');
}
export const TeamSchema = z.object({
  id: z.string().optional(), name: z.string(), short: z.string(), abbreviation: z.string(),
  color: z.string(), logo: z.string().optional(), score: z.string().nullable(), record: z.string().optional(),
  aliases: z.array(z.string()).optional(),
  membership: z.object({subdivision:z.enum(['fbs','fcs','d2-d3']),season:z.number().int(),observedAt:z.number(),source:z.literal('espn-core')}).optional(),
});
const GameFields = z.object({...ProviderIdentityFields,
  id: z.string(), league: MatchupLeagueSchema, name: z.string(), date: z.string().optional(),
  home: TeamSchema, away: TeamSchema,
  season: z.number().optional(), partitions: z.array(z.string()).optional(),
  detail: z.string(), redzone: z.boolean(), possession: z.string().optional(), down: z.string().optional(),
  lastPlay: z.string().optional(), venue: z.string().optional(), broadcast: z.string().optional(),
  sourceUrl: z.string().optional(), sourceUrls: z.array(z.string()).optional(),
});
const NonfinalFields = { finalObservedAt:z.never().optional(), graceEndsAt:z.never().optional() };
const ScheduledGameSchema = GameFields.extend({...NonfinalFields,status:z.literal('pre'),lifecycle:z.literal('scheduled')}).strict();
const LiveGameSchema = GameFields.extend({...NonfinalFields,status:z.literal('in'),lifecycle:z.literal('live')}).strict();
const UnknownGameSchema = GameFields.extend({...NonfinalFields,status:z.enum(['pre','in','post','unknown']),lifecycle:z.literal('unknown')}).strict();
const RawFinalGameSchema = GameFields.extend({...NonfinalFields,status:z.literal('post'),lifecycle:z.literal('final')}).strict();
const FinalGameSchema = GameFields.extend({status:z.literal('post'),lifecycle:z.literal('final'),sourceUrls:z.tuple([]).optional(),finalObservedAt:z.number(),graceEndsAt:z.number()}).strict();
const RaceFields = z.object({...ProviderIdentityFields,
  id:z.string().regex(/^(?:f1|nascar-cup|nascar-truck|motogp|motorsport)-\d{1,20}$/),league:RaceLeagueSchema,name:z.string().min(1),date:z.string(),
  race:z.object({eventId:z.string().regex(/^\d{1,20}$/),sessionId:z.string().regex(/^\d{1,20}$/),
    session:z.enum(['practice','practice-1','practice-2','practice-3','practice-4','sprint-qualifying','sprint','qualifying','race']),
    round:z.string().min(1),circuit:z.string().min(1).optional()}).strict(),
  season:z.number().optional(),partitions:z.array(z.string()).optional(),detail:z.string(),
  broadcast:z.string().optional(),sourceUrl:z.string().optional(),sourceUrls:z.array(z.string()).optional(),
});
const RaceScheduledSchema=RaceFields.extend({...NonfinalFields,status:z.literal('pre'),lifecycle:z.literal('scheduled')}).strict();
const RaceLiveSchema=RaceFields.extend({...NonfinalFields,status:z.literal('in'),lifecycle:z.literal('live')}).strict();
const RaceUnknownSchema=RaceFields.extend({...NonfinalFields,status:z.enum(['pre','in','post','unknown']),lifecycle:z.literal('unknown')}).strict();
const RaceRawFinalSchema=RaceFields.extend({...NonfinalFields,status:z.literal('post'),lifecycle:z.literal('final')}).strict();
const RaceFinalSchema=RaceFields.extend({status:z.literal('post'),lifecycle:z.literal('final'),sourceUrls:z.tuple([]).optional(),finalObservedAt:z.number(),graceEndsAt:z.number()}).strict();
const WrestlingFields=z.object({...ProviderIdentityFields,
  id:z.string().regex(/^(?:wwe|tna|aew|wrestling)-\d{1,20}$/),league:WrestlingLeagueSchema,name:z.string().min(1),date:z.string(),
  wrestling:z.object({eventId:z.string().regex(/^\d{1,20}$/),endsAt:z.number().int().positive().optional()}).strict(),
  partitions:z.array(z.string()).optional(),detail:z.string(),broadcast:z.string().optional(),
  sourceUrl:z.string().optional(),sourceUrls:z.array(z.string()).optional(),
});
const WrestlingScheduledSchema=WrestlingFields.extend({...NonfinalFields,status:z.literal('pre'),lifecycle:z.literal('scheduled')}).strict();
const WrestlingLiveSchema=WrestlingFields.extend({...NonfinalFields,status:z.literal('in'),lifecycle:z.literal('live')}).strict();
const WrestlingUnknownSchema=WrestlingFields.extend({...NonfinalFields,status:z.enum(['pre','in','post','unknown']),lifecycle:z.literal('unknown')}).strict();
const WrestlingRawFinalSchema=WrestlingFields.extend({...NonfinalFields,status:z.literal('post'),lifecycle:z.literal('final')}).strict();
const WrestlingFinalSchema=WrestlingFields.extend({status:z.literal('post'),lifecycle:z.literal('final'),sourceUrls:z.tuple([]).optional(),finalObservedAt:z.number(),graceEndsAt:z.number()}).strict();
const CombatFields=z.object({...ProviderIdentityFields,
  id:z.string().regex(/^(?:ufc|boxing)-\d{1,20}$/),league:CombatLeagueSchema,name:z.string().min(1),date:z.string(),
  combat:z.object({eventId:z.string().min(1).max(160)}).strict(),
  season:z.number().optional(),partitions:z.array(z.string()).optional(),detail:z.string(),
  broadcast:z.string().optional(),sourceUrl:z.string().optional(),sourceUrls:z.array(z.string()).optional(),
});
const CombatScheduledSchema=CombatFields.extend({...NonfinalFields,status:z.literal('pre'),lifecycle:z.literal('scheduled')}).strict();
const CombatLiveSchema=CombatFields.extend({...NonfinalFields,status:z.literal('in'),lifecycle:z.literal('live')}).strict();
const CombatUnknownSchema=CombatFields.extend({...NonfinalFields,status:z.enum(['pre','in','post','unknown']),lifecycle:z.literal('unknown')}).strict();
const CombatRawFinalSchema=CombatFields.extend({...NonfinalFields,status:z.literal('post'),lifecycle:z.literal('final')}).strict();
const CombatFinalSchema=CombatFields.extend({status:z.literal('post'),lifecycle:z.literal('final'),sourceUrls:z.tuple([]).optional(),finalObservedAt:z.number(),graceEndsAt:z.number()}).strict();
export const MatchupScheduleGameSchema=z.discriminatedUnion('lifecycle',[ScheduledGameSchema,LiveGameSchema,UnknownGameSchema,RawFinalGameSchema]);
export const MatchupGameSchema=z.discriminatedUnion('lifecycle',[ScheduledGameSchema,LiveGameSchema,UnknownGameSchema,FinalGameSchema]);
export const RaceScheduleGameSchema=z.discriminatedUnion('lifecycle',[RaceScheduledSchema,RaceLiveSchema,RaceUnknownSchema,RaceRawFinalSchema]);
export const RaceGameSchema=z.discriminatedUnion('lifecycle',[RaceScheduledSchema,RaceLiveSchema,RaceUnknownSchema,RaceFinalSchema]);
export const WrestlingScheduleGameSchema=z.discriminatedUnion('lifecycle',[WrestlingScheduledSchema,WrestlingLiveSchema,WrestlingUnknownSchema,WrestlingRawFinalSchema]);
export const WrestlingGameSchema=z.discriminatedUnion('lifecycle',[WrestlingScheduledSchema,WrestlingLiveSchema,WrestlingUnknownSchema,WrestlingFinalSchema]);
export const CombatScheduleGameSchema=z.discriminatedUnion('lifecycle',[CombatScheduledSchema,CombatLiveSchema,CombatUnknownSchema,CombatRawFinalSchema]);
export const CombatGameSchema=z.discriminatedUnion('lifecycle',[CombatScheduledSchema,CombatLiveSchema,CombatUnknownSchema,CombatFinalSchema]);
export const ScheduleGameSchema=z.union([MatchupScheduleGameSchema,RaceScheduleGameSchema,CombatScheduleGameSchema,WrestlingScheduleGameSchema]);
export const GameSchema=z.union([MatchupGameSchema,RaceGameSchema,CombatGameSchema,WrestlingGameSchema]);
export const LeagueFeedSchema = z.object({ week: z.number().optional(), scoresAt: z.string().nullable(), sourceAt: z.string().nullable(), errors: z.array(z.string()) });
export const FinishedGameRetentionMinutesSchema = z.number().int().min(5).max(10080);
export const DEFAULT_FINISHED_GAME_RETENTION_MINUTES = 1440;
export const BoardSchema = z.object({
  schemaVersion: z.literal(2), revision: z.number().int().nonnegative(), games: z.array(GameSchema), updatedAt: z.string(),
  scheduleState: z.enum(['loading','ready']),
  finishedGameRetentionMinutes: FinishedGameRetentionMinutesSchema.default(DEFAULT_FINISHED_GAME_RETENTION_MINUTES),
  leagues: z.object({ nfl: LeagueFeedSchema, ncaaf: LeagueFeedSchema, nba: LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), wnba: LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), nhl: LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), mlb: LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), f1:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), 'nascar-cup':LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), 'nascar-truck':LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), motogp:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), motorsport:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), ufc:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), boxing:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), wwe:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), tna:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), aew:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}), wrestling:LeagueFeedSchema.default({scoresAt:null,sourceAt:null,errors:[]}) }), aliases: z.record(z.string()),
});
export type Team = z.infer<typeof TeamSchema>;
export type Game = z.infer<typeof GameSchema>;
export type MatchupGame=z.infer<typeof MatchupGameSchema>;
export type RaceGame=z.infer<typeof RaceGameSchema>;
export type WrestlingGame=z.infer<typeof WrestlingGameSchema>;
export type WrestlingLeague=z.infer<typeof WrestlingLeagueSchema>;
export type CombatGame=z.infer<typeof CombatGameSchema>;
export function isMotorsportsLeague(league:League):league is RaceGame['league'] { return league==='f1'||league==='nascar-cup'||league==='nascar-truck'||league==='motogp'||league==='motorsport'; }
export function isRaceGame(game:Game):game is RaceGame { return isMotorsportsLeague(game.league); }
export function isCombatGame(game:Game):game is CombatGame { return isCombatSportsLeague(game.league); }
export function isWrestlingGame(game:Game):game is WrestlingGame { return isWrestlingLeague(game.league); }
export function isWrestlingLeague(league:League):league is WrestlingLeague { return league==='wwe'||league==='tna'||league==='aew'||league==='wrestling'; }
export function isCombatSportsLeague(league:League):league is 'ufc'|'boxing' { return league==='ufc'||league==='boxing'; }
export function isMatchupGame(game:Game):game is MatchupGame { return !isRaceGame(game)&&!isCombatGame(game)&&!isWrestlingGame(game); }
export type ScheduleGame = z.infer<typeof ScheduleGameSchema>;
export type FinalGame = z.infer<typeof FinalGameSchema>|z.infer<typeof RaceFinalSchema>|z.infer<typeof CombatFinalSchema>|z.infer<typeof WrestlingFinalSchema>;
export type RawFinalGame = z.infer<typeof RawFinalGameSchema>|z.infer<typeof RaceRawFinalSchema>|z.infer<typeof CombatRawFinalSchema>|z.infer<typeof WrestlingRawFinalSchema>;
export type League = z.infer<typeof LeagueSchema>;
export type LeagueFeedStatus = z.infer<typeof LeagueFeedSchema>;
export type Board = z.infer<typeof BoardSchema>;

export const SeasonMembershipSchema = z.object({
  season:z.number().int(),at:z.number(),teams:z.record(z.enum(['fbs','fcs','d2-d3'])),
});
export type SeasonMembership = z.infer<typeof SeasonMembershipSchema>;

export const ObservationSchema = z.object({
  sport:SportSchema.optional(),eventRef:ProviderEventRefSchema.optional(),
  id: z.string(), sourceId: z.string(), url: z.string(), title: z.string(),
  league: LeagueSchema.nullable(), teams: z.tuple([z.string(), z.string()]).nullable(),
  kickoff: z.number().nullable(), rawTime: z.string(), observedAt: z.number(), parserVersion: z.union([z.literal(1),z.literal(2),z.literal(3)]),
  endsAt:z.number().int().positive().optional(),
  legacyId: z.string().optional(),
  kickoffLineage:z.object({observedAt:z.number(),rawTime:z.string()}).optional(),
});
export type Observation = z.infer<typeof ObservationSchema>;
export const SourceEventBindingSchema=z.object({
  sourceId:z.string(),eventId:z.string(),url:z.string().url(),league:LeagueSchema,
  teams:z.tuple([z.string(),z.string()]),gameId:z.string(),observedAt:z.number(),
});
export type SourceEventBinding=z.infer<typeof SourceEventBindingSchema>;
export type Match = { kind: 'matched'; gameId: string } | { kind: 'unmatched'; reason: string; possibleGameIds: string[] };
export const MediaPhaseSchema=z.enum(['resolution','activation','capture','ownership','replay','decode']);
export type MediaPhase=z.infer<typeof MediaPhaseSchema>;
export const MediaFailureReasonSchema=z.enum(['upstream','unsupported','invalid-media','timeout','playback','no-feed','blocked','not-found']);
export type MediaFailureReason=z.infer<typeof MediaFailureReasonSchema>;
export const AdvancingVideoSchema=z.object({
  kind:z.literal('advancing-video'),version:z.literal(1),
  startupMs:z.number().int().nonnegative().max(300000),
  observedMs:z.number().int().min(2000).max(300000),
  mediaAdvanceMs:z.number().int().min(2000).max(300000),
  presentedFrames:z.number().int().min(3).max(1_000_000),
}).strict();
export type AdvancingVideo=z.infer<typeof AdvancingVideoSchema>;
export const MediaDeferralReasonSchema=z.enum(['capacity','upstream','timeout','cancelled','unverified',
  'deadline','byte-budget','request-budget','connect-budget','tunnel-budget','frame-budget','frame-detached',
  'script-failed','ambiguous-player','unrecognized-player','selection-changed','window-closed','player-network-error','upstream-http']);
export type MediaDeferralReason=z.infer<typeof MediaDeferralReasonSchema>;
export const VideoScreenSchema = z.object({
  status: z.enum(['motion','still','invalid','unknown','timeout','busy']),
  frames: z.number().int().min(0).max(128),
  spanMs: z.number().int().min(0).max(300_000),
  bytes: z.number().int().min(0).max(2 * 1024 * 1024),
  decodeMs: z.number().int().min(0).max(300_000),
  elapsedMs: z.number().int().min(0).max(300_000),
}).strict();
export type VideoScreen = z.infer<typeof VideoScreenSchema>;
export const MediaTimingsSchema=z.object({screen:VideoScreenSchema.optional(),resolutionMs:z.number().int().nonnegative().max(300000).optional(),
  captureMs:z.number().int().nonnegative().max(300000).optional(),decodeMs:z.number().int().nonnegative().max(300000).optional(),
  path:z.enum(['hls','dash','progressive','flv','mpegts','isolated-embed']).optional(),fallback:z.boolean().optional()}).strict();
export type MediaTimings=z.infer<typeof MediaTimingsSchema>;
export const MediaCheckResultSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('playable'),proof:AdvancingVideoSchema,timings:MediaTimingsSchema.optional()}).strict(),
  z.object({kind:z.literal('unavailable'),reason:MediaFailureReasonSchema,phase:MediaPhaseSchema.optional(),timings:MediaTimingsSchema.optional()}).strict(),
  z.object({kind:z.literal('deferred'),retryAfterMs:z.number().int().min(2000).max(300000),reason:MediaDeferralReasonSchema.optional(),
    phase:MediaPhaseSchema.optional(),timings:MediaTimingsSchema.optional()}).strict(),
]);
export type MediaCheckResult=z.infer<typeof MediaCheckResultSchema>;
export const VerificationTargetSchema=z.object({
  sessionId:z.string().uuid(),gameId:z.string().min(1).max(100),
  candidateId:z.string().min(1).max(100),generation:z.literal(0),
  gameDay:z.number().int().safe().optional(),
}).strict();
export type VerificationTarget=z.infer<typeof VerificationTargetSchema>;
export const CandidateAvailabilitySchema = z.discriminatedUnion('kind',[
  z.object({kind:z.literal('unknown')}),
  z.object({kind:z.literal('checking'),progress:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('queued'),since:z.number()}),
    z.object({kind:z.literal('active'),since:z.number()}),
    z.object({kind:z.literal('deferred'),since:z.number(),retryAt:z.number(),phase:MediaPhaseSchema.optional(),
      reason:MediaDeferralReasonSchema.optional(),retryAfterMs:z.number().int().min(2000).max(600000).optional(),timings:MediaTimingsSchema.optional()}),
    z.object({kind:z.literal('scheduled'),since:z.number(),retryAt:z.number(),phase:MediaPhaseSchema.optional(),
      reason:MediaDeferralReasonSchema.optional(),retryAfterMs:z.number().int().nonnegative().optional(),timings:MediaTimingsSchema.optional()}),
  ])}),
  z.object({kind:z.literal('playable'),checkedAt:z.number(),proof:AdvancingVideoSchema,timings:MediaTimingsSchema.optional()}),
  z.object({kind:z.literal('unavailable'),checkedAt:z.number(),retryAt:z.number(),reason:MediaFailureReasonSchema,phase:MediaPhaseSchema.optional(),timings:MediaTimingsSchema.optional()}),
]);
export type CandidateAvailability = z.infer<typeof CandidateAvailabilitySchema>;
export const CandidateSummarySchema = z.object({
  id: z.string(), gameId: z.string(), label: z.string(), sourceIds: z.array(z.string()), observedAt: z.number(),availability:CandidateAvailabilitySchema,
});
export type CandidateSummary = z.infer<typeof CandidateSummarySchema>;
export const SwacLocatorSchema = z.object({provider:z.literal('swac'),eventId:z.string().regex(/^[a-f0-9]{32}$/)});
export const GoozLocatorSchema = z.object({provider:z.literal('gooz'),playerId:z.string().regex(/^\d{1,20}$/)});
export const StreamcenterLocatorSchema = z.object({provider:z.literal('streamcenter'),eventId:z.string().regex(/^\d{5,12}$/),linkId:z.string().uuid(),league:z.enum(['ncaaf','nba','wnba','nhl','mlb']).optional()});
export const EventPageLocatorSchema = z.object({provider:z.literal('event-page'),gameId:z.string().regex(/^(?:(?:ncaaf|nba|wnba|nhl|mlb|f1|nascar-cup|nascar-truck|motogp|motorsport|ufc|boxing|wwe|tna|aew|wrestling)-)?\d{1,20}$/),
  eventUrl:z.string().url().max(2000),serverUrl:z.string().url().max(2000)}).strict();
export const CatalogStreamLocatorSchema = z.object({provider:z.literal('catalog-stream'),gameId:z.string().regex(/^(?:(?:ncaaf|nba|wnba|nhl|mlb|f1|nascar-cup|nascar-truck|motogp|motorsport|ufc|boxing|wwe|tna|aew|wrestling)-)?\d{1,20}$/),
  source:z.enum(['livesportpro','piratecat','rockyvideo','streamfree']),eventUrl:z.string().url().max(400),eventId:z.string().min(1).max(160),
  sourceName:z.string().min(1).max(40),sourceId:z.string().min(1).max(160),
  streamNo:z.number().int().min(1).max(100),kickoff:z.number().int(),
  title:z.string().min(1).max(300),teams:z.tuple([z.string(),z.string()]).nullable(),expectedEvent:EventIdentitySchema.optional()}).strict();
export const TvappLocatorSchema = z.object({provider:z.literal('tvapp'),gameId:z.string().regex(/^(?:(?:ncaaf|nba|wnba|nhl|mlb)-)?\d{1,20}$/),
  eventUrl:z.string().url().max(2000),source:z.string().regex(/^[a-z0-9-]{1,32}$/),
  sourceId:z.string().regex(/^[a-zA-Z0-9_-]{1,120}$/),streamNo:z.number().int().min(1).max(100),
  kickoff:z.number().int(),title:z.string().min(1).max(200),expectedEvent:EventIdentitySchema.optional(),teams:z.tuple([z.string().min(1),z.string().min(1)])}).strict();
export const CandidateLocatorSchema = z.discriminatedUnion('provider',[
  SwacLocatorSchema,
  GoozLocatorSchema,
  StreamcenterLocatorSchema,
  z.object({provider:z.literal('streameast'),channelId:z.string().regex(/^\d{1,4}$/)}),
  z.object({provider:z.literal('streameast-server'),gameId:BrowserGameIdSchema,
    sourceEventId:BrowserEventIdSchema,eventUrl:z.string().url().max(400),
    serverId:z.string().regex(/^[1-9]\d{0,3}$/)}).strict(),
  z.object({provider:z.literal('sportsurge-v2'),eventId:BrowserEventIdSchema,providerId:z.string().min(1).max(100),url:z.string().url().max(2000),
    expectedEvent:EventIdentitySchema.optional(),
    expectedMatchup:z.object({league:LeagueSchema,teams:z.tuple([z.string().min(1).max(120),z.string().min(1).max(120)]),
      kickoff:z.number().int().nonnegative().optional()}).strict().optional()}),
  z.object({provider:z.literal('wikisport'),section:z.enum(['0nhl','strm']),playerId:z.string().regex(/^\d{1,4}$/)}),
  EventPageLocatorSchema,
  CatalogStreamLocatorSchema,
  TvappLocatorSchema,
]);
export type CandidateLocator = z.infer<typeof CandidateLocatorSchema>;
export const CandidateSchema = CandidateSummarySchema.omit({availability:true}).extend({locator:CandidateLocatorSchema});
export type Candidate = z.infer<typeof CandidateSchema>;
export function candidateSummary(candidate: Candidate, availability:CandidateAvailability={kind:'unknown'}): CandidateSummary {
  const {id,gameId,label,sourceIds,observedAt} = candidate;
  return {id,gameId,label,sourceIds,observedAt,availability};
}
const SessionFields = z.object({
  id: z.string(), gameId: z.string(), candidateId: z.string(), generation: z.number(),
});
export const SessionSchema = z.discriminatedUnion('state',[
  SessionFields.extend({state:z.literal('active'),graceEndsAt:z.null()}).strict(),
  SessionFields.extend({state:z.literal('draining'),graceEndsAt:z.number()}).strict(),
  SessionFields.extend({state:z.literal('closed'),graceEndsAt:z.number()}).strict(),
]);
export type Session = z.infer<typeof SessionSchema>;
export const PlaybackDisplaySchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('playing')}),
  z.object({kind:z.literal('checking'),retryAt:z.number().int().nonnegative()}),
  z.object({kind:z.literal('ended'),reason:z.enum(['final','media'])}),
]);
export const PlaybackDispositionSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('reconcile')}),z.object({kind:z.literal('reopen')}),
  z.object({kind:z.literal('wait'),retryAt:z.number().int().nonnegative()}),
  z.object({kind:z.literal('ended'),reason:z.enum(['final','media'])}),z.object({kind:z.literal('reject')}),
]);
export type PlaybackDisposition=z.infer<typeof PlaybackDispositionSchema>;
export const PlaybackSchema = z.object({ session: SessionSchema, candidates: z.array(CandidateSummarySchema),canSwitch:z.boolean(),
  selected:CandidateSummarySchema.nullable(),selectableCandidateIds:z.array(z.string()),display:PlaybackDisplaySchema });
export type Playback = z.infer<typeof PlaybackSchema>;
export const SourceAttemptSchema = z.object({
  at:z.number(),outcome:z.enum(['parsed','empty','unsupported','parser-changed','failed']),
  failure:z.enum(['not-found','blocked','rate-limited','timed-out','network-unavailable','unsupported-address','source-moved','collector-busy','response-too-large','invalid-response','upstream-error']).optional(),
  count:z.number().int().nonnegative().optional(),failures:z.number().int().nonnegative().optional(),nextEligibleAt:z.number().optional(),
  parserVersion:z.number().int().positive().optional(),
});
export type SourceAttempt = z.infer<typeof SourceAttemptSchema>;
export type CollectionAttempt = {sourceId:string;league:League|null;at:number;outcome:SourceAttempt['outcome'];count:number};
export const ResolvedPlayerSchema = CandidateSchema.pick({id:true,label:true,locator:true});
export type ResolvedPlayer = z.infer<typeof ResolvedPlayerSchema>;
export const MissingPlayerReasonSchema=z.enum(['no-compatible-media','not-yet-published','no-published-player',
  'unsupported-player','paid-only','conflicting-game','parser-changed']);
export type MissingPlayerReason=z.infer<typeof MissingPlayerReasonSchema>;
const DetailEventSchema=z.object({gameId:z.string(),date:z.string().nullable()}).strict();
const DetailPollingSchema=z.object({signature:z.string(),unchangedChecks:z.number().int().min(0).max(3)}).strict();
const LastDetailSuccessSchema=z.object({identity:z.string(),at:z.number(),count:z.number().int().positive(),
  publication:z.object({players:z.array(ResolvedPlayerSchema).min(1),event:DetailEventSchema}).strict().optional()});
export const DetailEvidenceSchema = z.discriminatedUnion('outcome',[
  z.object({outcome:z.literal('resolved'),observationId:z.string(),generation:z.string(),identity:z.string().optional(),at:z.number(),players:z.array(ResolvedPlayerSchema),nextEligibleAt:z.number(),lastSuccess:LastDetailSuccessSchema.optional(),polling:DetailPollingSchema.optional(),event:DetailEventSchema.optional()}),
  z.object({outcome:z.literal('unresolved'),observationId:z.string(),generation:z.string(),identity:z.string().optional(),at:z.number(),reason:MissingPlayerReasonSchema,failures:z.number().int().nonnegative(),nextEligibleAt:z.number(),lastSuccess:LastDetailSuccessSchema.optional(),polling:DetailPollingSchema.optional(),event:DetailEventSchema.optional()}),
  z.object({outcome:z.literal('failed'),observationId:z.string(),generation:z.string(),identity:z.string().optional(),at:z.number(),failure:SourceAttemptSchema.shape.failure.unwrap(),failures:z.number().int().nonnegative(),nextEligibleAt:z.number(),lastSuccess:LastDetailSuccessSchema.optional(),polling:DetailPollingSchema.optional(),event:DetailEventSchema.optional()}),
]);
export type DetailEvidence = z.infer<typeof DetailEvidenceSchema>;
export const SourceMatchReasonSchema=z.enum(['not-a-matchup','unknown-teams','unverified-kickoff','unverified-contextual-kickoff',
  'ambiguous-matchup','conflicting-date','conflicting-game-id','finished-game','other']);
export type SourceMatchReason=z.infer<typeof SourceMatchReasonSchema>;
export const SportsurgeFailureSchema=z.enum(['blocked','rate-limited','timeout','parser-changed','unavailable','invalid-detail-url','limit']);
export const SportsurgeProviderSchema=z.object({
  id:z.string().min(1).max(100),label:z.string().min(1).max(160),observedAt:z.number().int().nonnegative(),
  destination:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('link'),url:z.string().url().max(2000)}).strict(),
    z.object({kind:z.literal('rejected'),reason:z.enum(['insecure','credentials','private-host','credential-query','oversized']),display:z.string().max(240).nullable()}).strict(),
    z.object({kind:z.literal('malformed'),reason:z.enum(['missing','invalid-url'])}).strict(),
  ]),
}).strict();
export type SportsurgeProvider=z.infer<typeof SportsurgeProviderSchema>;
export const SportsurgeDetailSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('pending')}).strict(),
  z.object({kind:z.literal('collected'),at:z.number().int().nonnegative(),retainedFromRunId:z.string().uuid().optional(),providers:z.array(SportsurgeProviderSchema)}).strict(),
  z.object({kind:z.literal('failed'),at:z.number().int().nonnegative(),reason:SportsurgeFailureSchema}).strict(),
]);
export const SportsurgeEventSchema=z.object({
  id:BrowserEventIdSchema,url:z.string().url().max(400),league:BrowserCatalogLeagueSchema,
  title:z.string().min(1).max(240),teams:z.tuple([z.string().min(1).max(120),z.string().min(1).max(120)]).nullable(),
  sourceStatus:z.enum(['live','upcoming','unknown']),kickoff:z.number().int().nonnegative().nullable(),
  advertisedLinkCount:z.number().int().nonnegative().nullable(),detail:SportsurgeDetailSchema,
}).strict();
export const SportsurgeCategorySchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('pending')}).strict(),
  z.object({kind:z.literal('collected'),at:z.number().int().nonnegative()}).strict(),
  z.object({kind:z.literal('failed'),at:z.number().int().nonnegative(),reason:SportsurgeFailureSchema}).strict(),
]);
export const SportsurgeCatalogSchema=z.object({
  runId:z.string().uuid(),sequence:z.number().int().nonnegative(),startedAt:z.number().int().nonnegative(),
  state:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('collecting')}).strict(),
    z.object({kind:z.literal('complete'),at:z.number().int().nonnegative()}).strict(),
    z.object({kind:z.literal('partial'),at:z.number().int().nonnegative(),reason:SportsurgeFailureSchema}).strict(),
  ]),
  categories:browserCategories(SportsurgeCategorySchema),
  events:z.array(SportsurgeEventSchema),
  rejectedGames:z.array(z.object({league:BrowserCatalogLeagueSchema,title:z.string().max(240),reason:z.enum(['invalid-detail-url','duplicate-game-id'])}).strict()),
  catalogIssues:z.array(z.object({league:BrowserCatalogLeagueSchema,title:z.string().max(240),reason:z.literal('duplicate-game-id')}).strict()),
}).strict();
export type SportsurgeCatalog=z.infer<typeof SportsurgeCatalogSchema>;
export const StoredSportsurgeCatalogSchema=z.object({catalog:SportsurgeCatalogSchema,receivedAt:z.number().int().nonnegative()}).strict();
export type StoredSportsurgeCatalog=z.infer<typeof StoredSportsurgeCatalogSchema>;
export const StreameastFailureSchema=z.enum(['blocked','rate-limited','timeout','parser-changed','unavailable','limit']);
export const StreameastCategorySchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('pending')}).strict(),
  z.object({kind:z.literal('collected'),at:z.number().int().nonnegative()}).strict(),
  z.object({kind:z.literal('failed'),at:z.number().int().nonnegative(),reason:StreameastFailureSchema}).strict(),
]);
export const StreameastAvailabilitySchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('free-channel'),channelId:z.string().regex(/^\d{1,4}$/)}).strict(),
  z.object({kind:z.literal('free-wikisport'),section:z.enum(['0nhl','strm']),playerId:z.string().regex(/^\d{1,4}$/)}).strict(),
  z.object({kind:z.literal('free-page')}).strict(),
  z.object({kind:z.literal('free-unsupported')}).strict(),
  z.object({kind:z.literal('free-unresolved')}).strict(),
  z.object({kind:z.literal('premium')}).strict(),
  z.object({kind:z.literal('unknown')}).strict(),
]);
export const StreameastServerSchema=z.object({
  id:z.string().regex(/^\d{1,4}$/),label:z.string().min(1).max(120),url:z.string().url().max(400),
  availability:StreameastAvailabilitySchema,
}).strict();
export const StreameastDetailSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('pending')}).strict(),
  z.object({kind:z.literal('collected'),at:z.number().int().nonnegative(),retainedFromRunId:z.string().uuid().optional(),servers:z.array(StreameastServerSchema),
    publication:z.object({premium:z.number().int().nonnegative(),unknown:z.number().int().nonnegative()}).strict().optional()}).strict(),
  z.object({kind:z.literal('failed'),at:z.number().int().nonnegative(),reason:StreameastFailureSchema}).strict(),
]);
export const StreameastEventSchema=z.object({
  id:BrowserEventIdSchema,league:BrowserCatalogLeagueSchema,url:z.string().url().max(400),
  title:z.string().min(1).max(240),teams:z.tuple([z.string().min(1).max(120),z.string().min(1).max(120)]).nullable(),
  kickoff:z.number().int().nonnegative().nullable(),espnEventId:z.string().regex(/^\d{5,12}$/).nullable(),
  detail:StreameastDetailSchema,
}).strict();
export const StreameastCatalogSchema=z.object({
  runId:z.string().uuid(),sequence:z.number().int().nonnegative(),startedAt:z.number().int().nonnegative(),
  state:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('collecting')}).strict(),
    z.object({kind:z.literal('complete'),at:z.number().int().nonnegative()}).strict(),
    z.object({kind:z.literal('partial'),at:z.number().int().nonnegative(),reason:StreameastFailureSchema}).strict(),
  ]),
  categories:browserCategories(StreameastCategorySchema),
  events:z.array(StreameastEventSchema),
  rejectedGames:z.array(z.object({league:BrowserCatalogLeagueSchema,title:z.string().max(240),reason:z.enum(['invalid-detail-url','duplicate-game-id'])}).strict()),
}).strict();
export type StreameastCatalog=z.infer<typeof StreameastCatalogSchema>;
export const StoredStreameastCatalogSchema=z.object({catalog:StreameastCatalogSchema,receivedAt:z.number().int().nonnegative()}).strict();
export type StoredStreameastCatalog=z.infer<typeof StoredStreameastCatalogSchema>;
export const StreameastCatalogViewSchema=z.object({
  runId:z.string().uuid(),startedAt:z.number(),receivedAt:z.number(),interrupted:z.boolean(),state:StreameastCatalogSchema.shape.state,
  categories:StreameastCatalogSchema.shape.categories,gameCount:z.number().int().nonnegative(),
  collectedDetails:z.number().int().nonnegative(),pendingDetails:z.number().int().nonnegative(),failedDetails:z.number().int().nonnegative(),
  serverRows:z.number().int().nonnegative(),freeRows:z.number().int().nonnegative(),premiumRows:z.number().int().nonnegative(),
  unknownRows:z.number().int().nonnegative(),unsupportedFreeRows:z.number().int().nonnegative(),matchedCompatibleChannels:z.number().int().nonnegative(),
  rejectedGames:StreameastCatalogSchema.shape.rejectedGames,
  games:z.array(z.object({id:z.string(),title:z.string(),url:z.string().url(),league:LeagueSchema,gameId:z.string().nullable(),
    matchReason:SourceMatchReasonSchema.nullable(),detail:StreameastDetailSchema,
    retainedDetail:z.object({run:z.enum(['previous','lastComplete']),eventId:z.string(),eventUrl:z.string().url()}).nullable()})),
}).strict();
export type StreameastCatalogView=z.infer<typeof StreameastCatalogViewSchema>;
const SportsurgePublicProviderSchema=SportsurgeProviderSchema.extend({destination:z.discriminatedUnion('kind',[
  z.object({kind:z.literal('link')}).strict(),
  SportsurgeProviderSchema.shape.destination.options[1],
  SportsurgeProviderSchema.shape.destination.options[2],
])});
const SportsurgePublicDetailSchema=z.discriminatedUnion('kind',[
  SportsurgeDetailSchema.options[0],
  SportsurgeDetailSchema.options[1].extend({providers:z.array(SportsurgePublicProviderSchema)}),
  SportsurgeDetailSchema.options[2],
]);
export const SportsurgeCatalogViewSchema=z.object({
  runId:z.string().uuid(),startedAt:z.number(),receivedAt:z.number(),interrupted:z.boolean(),state:SportsurgeCatalogSchema.shape.state,
  categories:SportsurgeCatalogSchema.shape.categories,
  gameCount:z.number().int().nonnegative(),collectedDetails:z.number().int().nonnegative(),
  pendingDetails:z.number().int().nonnegative(),failedDetails:z.number().int().nonnegative(),
  providerRows:z.number().int().nonnegative(),rejectedProviders:z.number().int().nonnegative(),
  rejectedGames:SportsurgeCatalogSchema.shape.rejectedGames,
  catalogIssues:SportsurgeCatalogSchema.shape.catalogIssues,
  games:z.array(z.object({
    id:z.string(),title:z.string(),url:z.string().url(),league:LeagueSchema,gameId:z.string().nullable(),
    matchReason:SourceMatchReasonSchema.nullable(),sourceStatus:z.enum(['live','upcoming','unknown']),
    detail:SportsurgePublicDetailSchema,
  })),
});
export type SportsurgeCatalogView=z.infer<typeof SportsurgeCatalogViewSchema>;
const CollectedLinkEvidenceSchema=z.object({kind:z.literal('collected'),checkedAt:z.number(),candidateIds:z.array(z.string())});
export const LinkEvidenceSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('pending')}),
  z.object({kind:z.literal('unmatched'),reason:SourceMatchReasonSchema}),
  CollectedLinkEvidenceSchema,
  z.object({kind:z.literal('missing'),checkedAt:z.number(),reason:MissingPlayerReasonSchema,retryAt:z.number().nullable()}),
  z.object({kind:z.literal('failed'),checkedAt:z.number(),failure:SourceAttemptSchema.shape.failure.unwrap(),retryAt:z.number().nullable()}),
]);
export type LinkEvidence=z.infer<typeof LinkEvidenceSchema>;
export const CollectionHealthSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('no-baseline')}),
  z.object({kind:z.literal('healthy'),currentAt:z.number(),currentCount:z.number().int().nonnegative(),baselineAt:z.number(),baselineCount:z.number().int().positive()}),
  z.object({kind:z.literal('attention'),reason:z.enum(['parser-changed','empty-after-success','player-drop','collection-failed']),
    currentAt:z.number(),currentCount:z.number().int().nonnegative(),baselineAt:z.number(),baselineCount:z.number().int().positive()}),
]);
export type CollectionHealth=z.infer<typeof CollectionHealthSchema>;
export const SharedRouteSchema=z.object({id:z.string(),candidateIds:z.array(z.string()),sourceIds:z.array(z.string()),
  evidence:z.literal('same-published-server')});
export type SharedRoute=z.infer<typeof SharedRouteSchema>;
export const InventoryReadStateSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('complete'),checkedAt:z.number()}),
  z.object({kind:z.literal('incomplete'),reason:z.enum(['pending','stale','failed','partial','unavailable','unverified-date']),checkedAt:z.number().nullable()}),
]);
export const InventoryFeedStateSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('feeds'),discovered:z.number().int().nonnegative(),mediaVerified:z.number().int().nonnegative(),decoded:z.number().int().nonnegative(),checking:z.number().int().nonnegative()}),
  z.object({kind:z.literal('no-feeds'),checkedAt:z.number()}),
  z.object({kind:z.literal('incomplete'),reason:z.enum(['listings','details','unsupported','schedule'])}),
]);
export const FeedHealthSchema=z.object({
  counts:z.object({available:z.number().int().nonnegative(),waiting:z.number().int().nonnegative(),queued:z.number().int().nonnegative(),
    active:z.number().int().nonnegative(),deferred:z.number().int().nonnegative(),scheduled:z.number().int().nonnegative(),unavailable:z.number().int().nonnegative()}),
  status:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('available'),count:z.number().int().positive()}),
    z.object({kind:z.literal('waiting'),count:z.number().int().positive()}),
    z.object({kind:z.literal('queued'),count:z.number().int().positive()}),
    z.object({kind:z.literal('active'),count:z.number().int().positive()}),
    z.object({kind:z.literal('deferred'),count:z.number().int().positive()}),
    z.object({kind:z.literal('scheduled'),count:z.number().int().positive()}),
    z.object({kind:z.literal('pending-collection'),count:z.number().int().positive()}),
    z.object({kind:z.literal('unavailable'),checkedAt:z.number(),retryAt:z.number()}),
    z.object({kind:z.literal('no-current-feed')}),
  ]),nextRetryAt:z.number().nullable(),
});
export type FeedHealth=z.infer<typeof FeedHealthSchema>;
export const SourceStatusSchema=z.enum(['integration-pending','waiting','collector-unavailable','collecting','complete','partial','interrupted',
  'unrecorded','league-collected','league-failed',...SourceAttemptSchema.shape.outcome.options]);
export type SourceStatus=z.infer<typeof SourceStatusSchema>;
export const SourceSummarySchema=z.object({status:SourceStatusSchema,attention:z.boolean(),health:FeedHealthSchema,
  matchedGameCount:z.number().int().nonnegative(),incomplete:z.boolean()});
export type SourceSummary=z.infer<typeof SourceSummarySchema>;
export const SourceLinkClassificationSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('league'),league:LeagueSchema}),z.object({kind:z.literal('continuous')}),z.object({kind:z.literal('other-event')}),
]);
export const SourcesSnapshotSchema = z.object({
  checks:z.object({limit:z.number().int().positive(),active:z.number().int().nonnegative(),queued:z.number().int().nonnegative(),
    completed:z.number().int().nonnegative(),recent:z.array(z.object({candidateId:z.string(),gameId:z.string(),checkedAt:z.number(),
      outcome:z.enum(['playable','unavailable','deferred']),reason:z.union([MediaFailureReasonSchema,MediaDeferralReasonSchema]).optional(),
      phase:MediaPhaseSchema.optional(),retryAfterMs:z.number().int().nonnegative().optional(),queueMs:z.number().int().nonnegative(),
      activeMs:z.number().int().nonnegative(),timings:MediaTimingsSchema.optional()})).max(32)}).optional(),
  at:z.number(),revision:z.number(),windowStartAt:z.number(),lastDiscoveryAt:z.number().nullable(),browserCollectorsAvailable:z.boolean(),
  window:z.object({timeZone:z.literal('America/Chicago'),days:z.tuple([z.string(),z.string()])}).optional(),
  scheduleScopes:z.array(z.object({league:LeagueSchema,read:InventoryReadStateSchema})).default([]),
  overview:z.array(z.object({scope:z.union([z.literal('all'),LeagueSchema]),gameCount:z.number().int().nonnegative(),
    unclassifiedGameCount:z.number().int().nonnegative(),health:FeedHealthSchema,scheduleComplete:z.boolean()})),
  sportsurgeV2:z.object({current:SportsurgeCatalogViewSchema.nullable(),lastComplete:SportsurgeCatalogViewSchema.nullable(),previous:SportsurgeCatalogViewSchema.nullable()}),
  streameast:z.object({current:StreameastCatalogViewSchema.nullable(),lastComplete:StreameastCatalogViewSchema.nullable(),previous:StreameastCatalogViewSchema.nullable()}),
  sources:z.array(z.object({
    id:z.string(),name:z.string(),catalogUrl:z.string().url(),publicUrls:z.array(z.string().url()),pending:z.boolean(),
    leagues:z.array(LeagueSchema).default([]),
    summary:SourceSummarySchema,
    scopes:z.array(z.object({league:LeagueSchema,publicUrls:z.array(z.string().url()).default([]),read:InventoryReadStateSchema,eventCount:z.number().int().nonnegative(),feeds:InventoryFeedStateSchema,summary:SourceSummarySchema})).default([]),
    collectionMode:z.enum(['listings-only','compatible-feed-discovery']),
    lastAttempt:SourceAttemptSchema.nullable(),listingCount:z.number().int().nonnegative(),
    matchedGameCount:z.number().int().nonnegative(),staleListingCount:z.number().int().nonnegative(),
    freeChoiceCount:z.number().int().nonnegative().default(0),workingChoiceCount:z.number().int().nonnegative().default(0),
    collectionHealth:CollectionHealthSchema.default({kind:'no-baseline'}),
    compatibleFeedCount:z.number().int().nonnegative(),
    unmatchedListingCount:z.number().int().nonnegative(),
    unmatchedReasons:z.array(z.object({reason:SourceMatchReasonSchema,count:z.number().int().positive()})),
    links:z.array(z.object({observationId:z.string().optional(),title:z.string(),url:z.string().url(),gameId:z.string().nullable(),league:LeagueSchema.nullable().default(null),
      observedAt:z.number(),freshness:z.enum(['fresh','stale-live']),evidence:LinkEvidenceSchema.default({kind:'pending'}),health:FeedHealthSchema,classification:SourceLinkClassificationSchema})),
  })),
  games:z.array(z.object({
    gameId:z.string(),name:z.string(),sourceCount:z.number().int().nonnegative(),
    league:LeagueSchema.optional(),date:z.string().nullable().default(null),feeds:InventoryFeedStateSchema.default({kind:'incomplete',reason:'listings'}),
    uniqueFeedCount:z.number().int().nonnegative(),freeChoiceCount:z.number().int().nonnegative().default(0),
    workingChoiceCount:z.number().int().nonnegative().default(0),sharedRoutes:z.array(SharedRouteSchema).default([]),
    health:FeedHealthSchema,watchable:z.boolean(),sources:z.array(z.object({sourceId:z.string(),health:FeedHealthSchema,groupedEvidence:CollectedLinkEvidenceSchema.extend({health:FeedHealthSchema}).nullable()})),
    candidates:z.array(CandidateSummarySchema),sourceLinks:z.array(z.object({observationId:z.string().optional(),sourceId:z.string(),title:z.string(),url:z.string().url(),
      observedAt:z.number(),freshness:z.enum(['fresh','stale-live']),evidence:LinkEvidenceSchema.default({kind:'pending'}),health:FeedHealthSchema,classification:SourceLinkClassificationSchema})),
  })),
});
export type SourcesSnapshot = z.infer<typeof SourcesSnapshotSchema>;
export const RoomSourcesSnapshotSchema = z.object({
  revision:z.number(),collecting:z.boolean(),
  games:z.array(SourcesSnapshotSchema.shape.games.element.pick({gameId:true,candidates:true,health:true,watchable:true}).extend({pending:z.boolean()})),
});
export type RoomSourcesSnapshot = z.infer<typeof RoomSourcesSnapshotSchema>;
const SourceIdSchema = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9-]*$/);
const SourceGamesSchema = z.object({
  sourceId: SourceIdSchema,
  games: z.array(z.object({
    gameId: z.string(),
    name: z.string(),
    eventRef: ProviderEventRefSchema.optional(),
    feeds: z.array(z.object({
      candidateId: z.string(),
      label: z.string(),
      availability: CandidateAvailabilitySchema,
    })).min(1),
  })),
});
export const DeferredRetrySchema=z.object({
  reason:MediaDeferralReasonSchema.exclude(['cancelled']),phase:MediaPhaseSchema.optional(),
  retryAfterMs:z.number().int().min(2000).max(300000).optional(),
}).strict();
export type DeferredRetry=z.infer<typeof DeferredRetrySchema>;
export const CommandSchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('board')}),
  z.object({kind:z.literal('set-retention'),minutes:FinishedGameRetentionMinutesSchema}),
  z.object({kind:z.literal('sources')}),
  z.object({kind:z.literal('room-sources')}),
  z.object({kind: z.literal('wait-for-feed'), after: z.number().int().nonnegative()}).strict(),
  z.object({kind: z.literal('source-games'), sourceId: SourceIdSchema}).strict(),
  z.object({kind:z.literal('feed-link'),gameId:z.string().min(1).max(100),candidateId:z.string().min(1).max(100)}).strict(),
  z.object({kind:z.literal('check-sources'),gameIds:z.array(z.string().min(1).max(100)).min(1).max(4),retry:z.boolean().default(false)}),
  z.object({kind:z.literal('open'),gameId:z.string().min(1).max(100),manual:z.boolean().default(false),requestId:z.string().uuid().optional(),initialCandidateId:z.string().min(1).max(100).optional()}),
  z.object({kind:z.literal('session'),sessionId:z.string().uuid(),generation:z.number().int().nonnegative(),candidateId:z.string().max(100).optional(),next:z.literal(true).optional(),ended:z.literal(true).optional(),failure:z.boolean().default(false),retry:z.boolean().default(false),deferred:DeferredRetrySchema.optional()}),
  z.object({kind:z.literal('close'),sessionId:z.string().uuid()}),
  z.object({kind:z.literal('authorize'),sessionId:z.string().uuid(),candidateId:z.string().min(1).max(100),generation:z.number().int().nonnegative()}),
  z.object({kind:z.literal('playback-evidence'),sessionId:z.string().uuid(),candidateId:z.string().min(1).max(100),generation:z.number().int().nonnegative(),evidence:AdvancingVideoSchema}),
  z.object({kind:z.literal('refresh')}),
  z.object({kind:z.literal('sportsurge-catalog'),catalog:SportsurgeCatalogSchema}),
  z.object({kind:z.literal('streameast-catalog'),catalog:StreameastCatalogSchema}),
  z.object({kind:z.literal('collector-polling'),source:z.enum(['sportsurge-v2','streameast'])}),
  z.object({kind:z.literal('stop')}),
]).refine(value=>value.kind!=='session'||!value.deferred||value.retry&&!value.failure&&value.candidateId===undefined,
  'Deferred playback requires an automatic retry without a failure or selection.')
  .refine(value=>value.kind!=='session'||!value.next||!value.failure&&!value.retry&&!value.deferred&&!value.ended&&value.candidateId===undefined,
    'Switching servers cannot be combined with another playback action.')
  .refine(value=>value.kind!=='session'||!value.ended||!value.failure&&!value.retry&&!value.deferred&&value.candidateId===undefined,
    'Ended media cannot be combined with another playback action.');
export type Command = z.infer<typeof CommandSchema>;
export const ReplySchema = z.discriminatedUnion('kind', [
  z.object({kind:z.literal('board'),board:BoardSchema}),
  z.object({kind:z.literal('sources'),snapshot:SourcesSnapshotSchema}),
  z.object({kind:z.literal('room-sources'),snapshot:RoomSourcesSnapshotSchema}),
  z.object({kind: z.literal('feed-ready'), revision: z.number().int().nonnegative()}),
  z.object({kind: z.literal('source-games'), snapshot: SourceGamesSchema}),
  z.object({kind:z.literal('feed-link'),locator:CandidateLocatorSchema}),
  z.object({kind:z.literal('playback'),playback:PlaybackSchema}),
  PlaybackSchema.extend({kind:z.literal('session')}),
  z.object({kind:z.literal('authorized'),candidate:CandidateSchema,session:SessionSchema}),
  z.object({kind:z.literal('verification-authorized'),candidate:CandidateSchema,target:VerificationTargetSchema,deadline:z.number().int().nonnegative()}),
  z.object({kind:z.literal('ok')}),
  z.object({kind:z.literal('collector-polling'),nextSweepAt:z.number().int().nonnegative()}),
  z.object({kind:z.literal('catalog-ack'),skipDetailEventIds:z.array(z.string()),nextSweepAt:z.number().int().nonnegative().optional(),skipDetailEventUrls:z.array(z.string().url()).optional(),reuseCategories:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('sportsurge-v2'),categories:z.array(z.object({league:LeagueSchema,at:z.number().int().nonnegative()})),events:z.array(SportsurgeEventSchema)}),
    z.object({kind:z.literal('streameast'),categories:z.array(z.object({league:LeagueSchema,at:z.number().int().nonnegative()})),events:z.array(StreameastEventSchema)}),
  ]).optional(),reuseDetails:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('sportsurge-v2'),events:z.array(SportsurgeEventSchema)}),
    z.object({kind:z.literal('streameast'),events:z.array(StreameastEventSchema)}),
  ]).optional()}),
  z.object({kind:z.literal('error'),status:z.number(),message:z.string(),retryAfter:z.number().int().nonnegative().optional(),code:z.enum(['drain-exhausted']).optional(),disposition:PlaybackDispositionSchema.optional()}),
]);
export type Reply = z.infer<typeof ReplySchema>;
export type SnapshotKind = 'board' | 'sources' | 'room-sources';
export const SnapshotPayloadSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('snapshot'), body: z.string(), etag: z.string().optional()}),
  z.object({kind: z.literal('not-modified'), etag: z.string()}),
]);
export type SnapshotReply = z.infer<typeof SnapshotPayloadSchema> | Extract<Reply, {kind: 'error'}>;
