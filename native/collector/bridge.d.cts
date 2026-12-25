export interface NativeCollector {
  sourceCount(): number;
  beginRequest(): number;
  cancelRequest(id: number): void;
  readHtml(id: number, url: string): Promise<string>;
  enqueueFixture(scriptJson: string): void;
  fixtureRequests(): string;
  fixtureCancels(): string;
  parseListings(sourceJson: string, body: string, now: number): string;
  parseListingBatch(sourcesJson: string, body: string, now: number): string;
  enrichObservation(rowJson: string, body: string): string;
  compatiblePlayers(gameId: string, rowJson: string, body: string): string;
  missingPlayerReason(rowJson: string, body: string): string;
  allowedDiscoveryUrl(value: string): boolean;
  digest(value: string): string;
  parseKickoff(value: string): number | null;
  beginResolve(gameId: string, rowJson: string, body: string): string;
  validateResolveResponse(id: number, requestIndex: number, body: string): boolean;
  advanceResolve(id: number, responsesJson: string): string;
  closeResolve(id: number): void;
  beginSweep(kind: string, runId: string, now: number): string;
  advanceSweep(id: number, resultJson: string, now: number): string;
  closeSweep(id: number): void;
  browserHelper(kind: string, helper: string, argsJson: string): string;
}

export function createNativeCollector(fixtureMode?: boolean): NativeCollector;

export interface NativeStore {
  call(operation: string, argsJson: string): string;
  close(): void;
  createPipeline(configJson: string): NativePipeline;
}

export interface NativePipeline {
  attachCollector(collector: NativeCollector): void;
  collect(id: number, at?: number): Promise<string | null>;
  step(inputJson: string, at?: number): string;
}

export function createNativeStore(databasePath: string, ownerToken?: string, reclaimToken?: string): NativeStore;
export function createNativePipeline(databasePath: string, configJson: string): NativePipeline;
export function pipelineDomain(operation: string, inputJson: string): string;
export function pipelineView(operation: string, inputJson: string): string;
export interface NativeMatcher { call(inputJson: string): string; }
export function createNativeMatcher(kind: 'observation' | 'source' | 'finished', gamesJson: string, mode?: 'current' | 'inventory-live'): NativeMatcher;

export interface NativeSchedule {
  begin(): number;
  read(sourceJson: string, now: number, requestId: number, onProgress: (json: string) => void): Promise<string>;
  membership(season: number, requestId: number): Promise<string>;
  cancel(requestId: number): void;
  close(): void;
  enqueueFixture(scriptJson: string): void;
  fixtureRequests(): string;
  fixtureCancels(): string;
  releaseFixtureGate(gate: string): void;
}
export function createNativeSchedule(fixtureMode?: boolean): NativeSchedule;

export interface NativePlaybackCatalog {
  select(locatorJson: string, response?: string): string;
}
export function createPlaybackCatalog(url: string, body: string): NativePlaybackCatalog;
export function playbackUrl(locatorJson: string, stage: 'catalog' | 'streams' | 'player', body?: string): string;
export function publishedFrame(provider: 'streamcenter' | 'streameast' | 'wikisport' | 'rockyvideo', html: string): {stream: string; url: string} | null;
export function publishedManifest(html: string): string | null;

export interface VideoScreen {
  status: 'motion' | 'still' | 'invalid' | 'unknown' | 'timeout' | 'busy';
  frames: number;
  spanMs: number;
  bytes: number;
  decodeMs: number;
}
export function screenVideo(bytes: Buffer, complete: boolean, signal: AbortSignal, hasPlayer?: boolean,
  otherVariants?: boolean): Promise<VideoScreen & {next: 'confirm' | 'player' | 'defer'}>;
export interface HlsMedia {
  uri: string;
  range?: {start: number; length: number};
  encryption?: {uri: string; iv: string};
}
export function inspectHls(bytes: Buffer):
  | {kind: 'segment'; media: HlsMedia; map: HlsMedia | null; retryUri?: string}
  | {kind: 'variants'; variants: Array<{uri: string; audio: string | null}>}
  | {kind: 'unsupported'} | {kind: 'invalid-media'};
export function mediaSignature(bytes: Buffer, length: number, audio: boolean): boolean;
export function hlsLayout(body: string): {
  fragments: string[];
  references: Array<{uri: string; playlist: boolean; sequence?: string; duration?: number}>;
} | null;
export function validByteRange(value: string): boolean;
export function createDashScope(body: string, base: string): {
  readonly base: string;
  allows(reference: string, kind: 'manifest' | 'segment'): boolean;
};
export function decodePixelTs(bytes: Buffer): Promise<Buffer>;

export interface PublicMedia {
  url: string;
  identity: string;
  hlsSequenceNamespace?: string;
}

export interface GoozTarget {
  url: string;
  identity: string;
  direct: boolean;
}

export interface NativeVideoProgress {
  sample(now: number, changed: boolean, watching: boolean, video: {
    time: number; frames: number; width: number; height: number; playing: boolean;
  } | null): {advanced: boolean; stalled: boolean; proof?: import('../../lib/playback/advancing-video.ts').AdvancingVideo};
}

export interface NativePlayback {
  transportTablesOnly(data: Buffer): boolean;
  streamFreePlaylist(player: string, page: string, metadata: string, now: number): string | null;
  NativeVideoProgress: new (startedAt: number, confirmRecovery: boolean) => NativeVideoProgress;
  selectedFrameUrl(selected: string, actual: string): boolean;
  embeddedPlayerKind(event: string, server: string): 'nfl' | 'legacy' | 'trend' | 'sportsbite' | 'dudestream' | 'piratecat' | null;
  isPlayerDocument(value: string): boolean;
  observedMediaKind(url: string, contentType: string): 'hls' | 'dash' | 'flv' | 'mpegts' | 'progressive' | null;
  observerFrameLimit(value: string, nfl: boolean): 32 | 64;
  isOfflinePlayerFrame(expected: '/sd0embed/NBA' | '/sd0embed/NFL', value: string): boolean;
  recognizedDlivePixelTransport(evidence: {
    playerUrl: string;
    frameUrl: string;
    jwSource: string;
    observedUrl: string;
    loaderConfigured: boolean;
  }): boolean;
  offlinePlayerPath(source: string, event: string | null): '/sd0embed/NBA' | '/sd0embed/NFL' | null;
  observedPlayerDocument(url: string, referer: string): {url: string; referer: string} | null;
  observerOutcome(body: string):
    | {kind: 'no-feed'; phase: 'activation'}
    | {kind: 'incomplete'; phase: 'activation' | 'capture' | 'ownership' | 'replay'; retryAfterMs: number;
       reason: import('../../lib/football/shared.ts').MediaDeferralReason; player?: {url: string; referer: string}}
    | null;
  observedPlayerFailure(state: {
    title: string; readyState: string; hasVideo: boolean; status?: string; description?: string;
    errorVisible?: boolean; errorHeading?: string; errorDescription?: string;
  }): 'offline' | 'player-network-error' | null;
  isWrappedMediaPrefix(bytes: Buffer): boolean;
  decodeObservedMedia(bytes: Buffer): Promise<Buffer>;
  topstreamerEvent(server: string, parent: string): string | null;
  topstreamerFrame(html: string, event: string): string | null;
  topstreamerPlayer(html: string, frame: string): string | null;
  topstreamerSnapshot(player: string, body: string): {
    readonly master: string;
    hasVariant(name: string): boolean;
    refresh(name: string, body: string): string | null;
    media(name: string, reference: string): {url: string; identity: string} | null;
  } | null;
  NativeSportsurgePages: new (locator: string) => {
    inspect(url: string, body: string, entry: boolean): {frame?: string; conflict?: string; embeddedParent?: string};
    conflict(url: string): string | null;
  };
  goozSourceFromEmbed(body: string, playerId: string): string | null;
  goozTarget(reference: string, playerId: string, kind: string, parent?: string): GoozTarget | null;
  validSignedMedia(provider: 'edgestream' | 'wikisport' | 'rockyvideo', value: string, stream: string, host: string, kind: string, now: number): boolean;
  rockyManifest(body: string, stream: string, now: number): string | null;
  wikiManifests(body: string, stream: string): string[];
  publicPlaybackUrl(value: string, maxLength: number): string | null;
  isPublicAddress(value: string): boolean;
  publicMedia(base: string, reference: string | null, media: boolean, playlist: boolean): PublicMedia | null;
  publishedVideo(body: string, page: string): string | null;
}
export function nativePlayback(): NativePlayback;
