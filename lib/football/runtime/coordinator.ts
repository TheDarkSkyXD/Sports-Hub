import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {FootballStore} from '../adapters/store.ts';
import {PartialListingReadError,type FootballDependencies} from '../domain/ports.ts';
import {CandidateSchema,CandidateLocatorSchema,LeagueSchema,ObservationSchema,ReplySchema,VerificationTargetSchema,type Command,type Reply,type SnapshotKind,type SnapshotReply} from '../shared.ts';

const TokenSchema=z.object({id:z.number(),epoch:z.number(),healthRevision:z.number()});
const TargetSchema=VerificationTargetSchema.extend({sessionId:z.string()});
const NativeReplySchema=z.union([ReplySchema,z.object({kind:z.literal('verification-authorized'),candidate:CandidateSchema,target:TargetSchema,deadline:z.number().int().nonnegative()})]);
const SourceSchema=z.object({id:z.string(),url:z.string(),family:z.string(),kind:z.enum(['catalog','pending','browser-catalog']).optional(),name:z.string().optional(),publicUrls:z.array(z.string()).optional(),publicCategories:z.array(z.object({league:LeagueSchema,url:z.string()})).optional(),parserVersion:z.number().optional(),leagues:z.array(LeagueSchema).optional()});
const ScheduleSchema=z.object({id:z.string(),league:LeagueSchema,sport:z.enum(['football','basketball','hockey','baseball','racing','mma']).optional(),path:z.string(),group:z.union([z.string(),z.number()]).nullable().transform(group=>group===null?null:String(group))});
const EffectSchema=z.discriminatedUnion('kind',[
  z.object({kind:z.literal('collect'),token:TokenSchema}),
  z.object({kind:z.literal('schedule'),token:TokenSchema,source:ScheduleSchema,at:z.number()}),
  z.object({kind:z.literal('membership'),token:TokenSchema,season:z.number()}),
  z.object({kind:z.literal('listing'),token:TokenSchema,sources:z.array(SourceSchema).min(1),at:z.number()}),
  z.object({kind:z.literal('detail'),token:TokenSchema,observation:ObservationSchema,gameId:z.string(),at:z.number()}),
  z.object({kind:z.literal('resolve'),token:TokenSchema,observation:ObservationSchema,gameId:z.string(),body:z.string(),at:z.number()}),
  z.object({kind:z.literal('verify'),token:TokenSchema,locator:CandidateLocatorSchema,target:TargetSchema}),
  z.object({kind:z.literal('prepare-verification'),token:TokenSchema,locator:CandidateLocatorSchema,target:TargetSchema}),
  z.object({kind:z.literal('release-verification'),token:TokenSchema,target:TargetSchema}),
  z.object({kind:z.literal('id'),token:TokenSchema}),
  z.object({kind:z.literal('close-schedule'),token:TokenSchema}),
  z.object({kind:z.literal('metadata'),token:TokenSchema,locators:z.array(CandidateLocatorSchema)}),
  z.object({kind:z.literal('flush-probes'),token:TokenSchema}),
]);
const BatchSchema=z.object({replies:z.array(z.object({requestId:z.number(),viewId:z.number().int().positive().optional(),value:NativeReplySchema})),launch:z.array(EffectSchema),cancel:z.array(TokenSchema),wake:z.object({at:z.number(),version:z.number()}).nullable()});
type Effect=z.infer<typeof EffectSchema>;
type Token=z.infer<typeof TokenSchema>;
type Completion=z.infer<typeof BatchSchema>['replies'][number];
type Pending={resolve:(reply:Completion)=>void;reject:(error:unknown)=>void};

type CollectSource = (id: number, at: number | undefined, signal: AbortSignal) => Promise<string | null>;

export class FootballCoordinator {
  private readonly collect?: CollectSource;
  private readonly dependencies:FootballDependencies;
  private readonly pipeline:ReturnType<FootballStore['nativePipeline']>;
  private readonly pending=new Map<number,Pending>();
  private readonly effects=new Map<number,AbortController>();
  private readonly fixtureClock:boolean;
  private readonly fixtureSources:boolean;
  private sourceConfiguration:string;
  private readonly snapshots = new Map<'sources' | 'room-sources', {viewId: number; body: string; etag: string}>();
  private nextRequest=0;
  private wake:ReturnType<typeof setTimeout>|undefined;
  private closing:Promise<void>|undefined;
  private readonly inputs:unknown[]=[];
  private readonly completedSources: Array<{token: Token; result: unknown}> = [];
  private draining=false;

  constructor(dependencies: FootballDependencies, fixtureOperations: readonly string[] = Object.keys(dependencies),
    attach?: (pipeline: ReturnType<FootballStore['nativePipeline']>) => CollectSource) {
    if(!(dependencies.store instanceof FootballStore))throw new Error('The pipeline requires the native football repository.');
    this.dependencies=dependencies;
    this.fixtureClock=fixtureOperations.includes('now');
    this.fixtureSources=fixtureOperations.includes('sources');
    this.sourceConfiguration=JSON.stringify(dependencies.sources);
    this.pipeline=dependencies.store.nativePipeline(JSON.stringify({sources:dependencies.sources,schedules:dependencies.schedules,
      browserCollectorsAvailable:dependencies.browserCollectorsAvailable===true,probeConcurrency:dependencies.probeCandidate.concurrency??2,
      preparationConcurrency:dependencies.prepareCandidate?dependencies.prepareCandidate.concurrency??16:undefined,
      now:this.fixtureClock?dependencies.now():undefined,fixtureOperations}));
    this.collect = attach?.(this.pipeline);
    queueMicrotask(()=>this.step({kind:'wake'}));
  }

  start():void {this.step({kind:'start'});}
  async refresh(force=false):Promise<void> {await this.request(requestId=>({kind:'refresh',requestId,force}));}
  async command(value: Command): Promise<Reply> {
    const reply = await this.request(requestId => ({kind: 'command', requestId, value}));
    return reply.value;
  }

  async snapshot(kind: SnapshotKind, ifNoneMatch?: string): Promise<SnapshotReply> {
    const cached = kind === 'board' ? undefined : this.snapshots.get(kind);
    const command = kind === 'board' ? {kind} : {kind: 'snapshot', room: kind === 'room-sources', previous: cached?.viewId};
    const {value, viewId} = await this.request(requestId => ({kind: 'command', requestId, value: command}));
    if (value.kind === 'error') return value;
    if (value.kind === 'ok' && cached && viewId === cached.viewId) {
      return cached.etag === ifNoneMatch
        ? {kind: 'not-modified', etag: cached.etag}
        : {kind: 'snapshot', body: cached.body, etag: cached.etag};
    }
    if (value.kind === 'board' && kind === 'board') return {kind: 'snapshot', body: JSON.stringify(value.board)};
    if (kind !== 'board' && value.kind === kind && viewId !== undefined) {
      const body = JSON.stringify(value.snapshot);
      // Native view IDs start over when a worker restarts.
      const etag = `"${randomUUID()}"`;
      this.snapshots.set(kind, {viewId, body, etag});
      return {kind: 'snapshot', body, etag};
    }
    throw new Error('Unexpected pipeline snapshot');
  }
  stop():Promise<void> {
    return this.closing??=this.command({kind:'stop'}).then(async()=>{
      if(this.wake)clearTimeout(this.wake);
      this.wake=undefined;
      await this.dependencies.closeSchedule?.();
    });
  }

  private request(input:(requestId:number)=>unknown):Promise<Completion> {
    const requestId=++this.nextRequest;
    return new Promise((resolve,reject)=>{
      this.pending.set(requestId,{resolve,reject});
      try {this.step(input(requestId));}catch(error){this.pending.delete(requestId);reject(error);}
    });
  }

  private step(input:unknown):void {
    // Deliver completed source work before the next command, clock change, or cancellation.
    if(this.completedSources.length)this.inputs.push(this.takeCompletedSources());
    if(this.fixtureSources){
      const sources=JSON.stringify(this.dependencies.sources);
      if(sources!==this.sourceConfiguration){this.sourceConfiguration=sources;this.inputs.push({kind:'configure',sources:this.dependencies.sources});}
    }
    this.inputs.push(input);
    if(this.draining)return;
    this.draining=true;
    try {while(this.inputs.length)this.apply(this.inputs.shift());}
    finally{this.draining=false;}
  }

  private apply(input:unknown):void {
    const batch=BatchSchema.parse(JSON.parse(this.pipeline.step(JSON.stringify(input),this.fixtureClock?this.dependencies.now():undefined)));
    if(this.wake)clearTimeout(this.wake);
    this.wake=undefined;
    for(const token of batch.cancel)this.effects.get(token.id)?.abort(new Error('request-cancelled'));
    for(const reply of batch.replies){const pending=this.pending.get(reply.requestId);this.pending.delete(reply.requestId);pending?.resolve(reply);}
    if(batch.wake){this.wake=setTimeout(()=>this.step({kind:'wake'}),Math.min(2_147_483_647,Math.max(0,batch.wake.at-this.dependencies.now())));this.wake.unref();}
    for(const effect of batch.launch){
      const controller=new AbortController();this.effects.set(effect.token.id,controller);
      if(effect.kind==='id'){
        try{this.complete(effect.token,this.dependencies.id());}
        catch(error){this.complete(effect.token,{kind:'error',message:error instanceof Error?error.message:'request-failed'});}
        continue;
      }
      if(effect.kind==='verify'){
        let settled=false;
        const finish=(result:unknown)=>{
          if(settled)return;
          settled=true;
          this.complete(effect.token,result);
        };
        const fail=(error:unknown)=>finish({kind:'error',message:error instanceof Error?error.message:'request-failed',retryAfterMs:this.dependencies.retryAfterMs(error)});
        try{void this.dependencies.probeCandidate(effect.locator,controller.signal,value=>{
          if(!controller.signal.aborted)this.step({kind:'progress',token:effect.token,value});
        },effect.target,this.dependencies.prepareCandidate?'pipeline':'adapter').then(finish,fail);}
        catch(error){fail(error);}
        continue;
      }
      const sourceResult = effect.kind === 'collect' || effect.kind === 'resolve' || effect.kind === 'detail' || effect.kind === 'listing';
      void this.external(effect,controller.signal).then(
        result=>this.complete(effect.token,result,sourceResult),
        error=>this.complete(effect.token,{kind:'error',message:error instanceof Error?error.message:'request-failed',retryAfterMs:this.dependencies.retryAfterMs(error)},sourceResult),
      );
    }
  }

  private complete(token:Token,result:unknown,sourceResult=false):void {
    this.effects.delete(token.id);
    if(sourceResult){
      this.completedSources.push({token,result});
      if(this.completedSources.length===1)queueMicrotask(()=>{
        if(this.completedSources.length)this.submit(this.takeCompletedSources());
      });
      return;
    }
    this.submit({kind:'complete',token,result});
  }

  private takeCompletedSources(){
    const results=this.completedSources.splice(0);
    return results.length===1?{kind:'complete',...results[0]}:{kind:'collected',results};
  }

  private submit(input:unknown):void {
    try {this.step(input);}
    catch(error){for(const pending of this.pending.values())pending.reject(error);this.pending.clear();}
  }

  private async external(effect:Exclude<Effect,{kind:'id'|'verify'}>,signal:AbortSignal):Promise<unknown> {
    signal.throwIfAborted();
    const ports=this.dependencies;
    const progress=(value:unknown)=>{if(!signal.aborted)this.step({kind:'progress',token:effect.token,value});};
    switch(effect.kind){
      case 'prepare-verification':{
        if(!ports.prepareCandidate)throw new Error('Verification preparation is unavailable');
        return ports.prepareCandidate(effect.locator,signal,progress,effect.target,'pipeline');
      }
      case 'release-verification':{
        if(!ports.releaseVerification)throw new Error('Verification release is unavailable');
        await ports.releaseVerification(effect.target);return null;
      }
      case 'schedule':return ports.readSchedule(effect.source,effect.at,signal,progress);
      case 'membership':return ports.readSeasonMembership(effect.season,signal);
      case 'collect': {
        if (!this.collect) throw new Error('Source collection is unavailable');
        return this.collect(effect.token.id, this.fixtureClock ? ports.now() : undefined, signal);
      }
      case 'listing':{
        let body:string;
        let partial:{failure:string;retryAfterMs:number}|undefined;
        try {body=await ports.readHtml(effect.sources[0].url,signal);}
        catch(error){
          if(!(error instanceof PartialListingReadError))throw error;
          body=error.html;
          partial={failure:error.message,retryAfterMs:error.retryAfterMs};
        }
        const at=ports.now();
        if (effect.sources.length > 1 && ports.parseListingBatch) {
          return ports.parseListingBatch(effect.sources, body, at).map(result => ({...result,at,partial}));
        }
        return effect.sources.map(source=>{
          try {return {...ports.parseListings(source,body,at),at,partial};}
          catch(error){return {kind:'error',message:error instanceof Error?error.message:'request-failed',retryAfterMs:ports.retryAfterMs(error)};}
        });
      }
      case 'detail':{
        const body=await ports.readHtml(effect.observation.url,signal);
        return {body,observation:ports.enrichObservation(effect.observation,body)};
      }
      case 'resolve':{
        const players=ports.resolvePlayers?await ports.resolvePlayers(effect.gameId,effect.observation,effect.body,signal):
          ['tvapp','tvapp-nba','tvapp-nhl','tvapp-mlb'].includes(effect.observation.sourceId)&&ports.tvappPlayers?
            await ports.tvappPlayers(effect.gameId,effect.observation,effect.body,signal):ports.compatiblePlayers?.(effect.gameId,effect.observation,effect.body)??[];
        return {players,reason:players.length?undefined:ports.missingPlayerReason(effect.observation,effect.body)};
      }
      case 'close-schedule':await ports.closeSchedule?.();return null;
      case 'metadata':return {
        identities:Object.fromEntries(effect.locators.map(locator=>[JSON.stringify(locator),ports.probeIdentity?.(locator)??JSON.stringify(locator)])),
        persistable:Object.fromEntries(effect.locators.map(locator=>[JSON.stringify(locator),Boolean(ports.persistableLocator?.(locator))])),
      };
      case 'flush-probes':await new Promise<void>(resolve=>setImmediate(resolve));return null;
      default:{const exhaustive:never=effect;return exhaustive;}
    }
  }
}
