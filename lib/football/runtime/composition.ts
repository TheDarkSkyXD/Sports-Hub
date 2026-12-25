import { randomUUID } from 'node:crypto';
import { FootballStore } from '../adapters/store.ts';
import { SCHEDULES } from '../adapters/schedule.ts';
import { SOURCES, createSourceRunner, SourceFetchError, compatiblePlayers, enrichObservation, missingPlayerReason, parseListingBatch, parseListings, readHtml, resolvePlayers, tvappPlayers } from '../adapters/sources.ts';
import type { FootballDependencies } from '../domain/ports.ts';
import { FootballCoordinator } from './coordinator.ts';
import { NativeScheduleClient } from './native-schedule.ts';
import { PartialListingReadError } from '../domain/ports.ts';
import { configuredPrepareCandidate, configuredProbeCandidate, configuredReleaseVerification, probeIdentity } from '../../playback/probe.ts';
import { persistableLocator } from '../../playback/persistent-locator.ts';

type Overrides = Partial<Omit<FootballDependencies, 'store'>> & {
  ownerToken?: string;
  reclaimToken?: string;
  sourceCollector?: Parameters<typeof createSourceRunner>[0];
};

export function createFootballCoordinator(path: string, options: Overrides = {}): FootballCoordinator {
  const store = new FootballStore(path,{ownerToken:options.ownerToken,reclaimToken:options.reclaimToken});
  let scheduleClient:NativeScheduleClient|undefined;
  let scheduleReader=options.readSchedule;
  if(!scheduleReader){scheduleClient=new NativeScheduleClient();scheduleReader=scheduleClient.readSchedule.bind(scheduleClient);}
  try {
    const customSources = options.readHtml || options.parseListings || options.parseListingBatch ||
      options.enrichObservation || options.resolvePlayers || options.compatiblePlayers ||
      options.tvappPlayers || options.missingPlayerReason;
    const runner = customSources ? undefined : createSourceRunner(options.sourceCollector);
    return new FootballCoordinator({
      store,
      browserCollectorsAvailable:options.browserCollectorsAvailable,
      schedules:options.schedules ?? SCHEDULES,
      sources:options.sources ?? SOURCES,
      readSchedule:scheduleReader,
      closeSchedule:options.closeSchedule ?? (async()=>{await scheduleClient?.close();}),
      readSeasonMembership:options.readSeasonMembership ?? ((season,signal)=>(scheduleClient??=new NativeScheduleClient()).readSeasonMembership(season,signal)),
      readHtml:options.readHtml ?? readHtml,
      parseListings:options.parseListings ?? parseListings,
      parseListingBatch:options.parseListingBatch ?? (options.parseListings ? undefined : parseListingBatch),
      enrichObservation:options.enrichObservation ?? enrichObservation,
      compatiblePlayers:options.compatiblePlayers ?? compatiblePlayers,
      tvappPlayers:options.tvappPlayers ?? tvappPlayers,
      resolvePlayers:options.resolvePlayers ?? (options.compatiblePlayers||options.tvappPlayers?undefined:resolvePlayers),
      missingPlayerReason:options.missingPlayerReason ?? missingPlayerReason,
      probeCandidate:options.probeCandidate ?? configuredProbeCandidate,
      prepareCandidate:options.prepareCandidate ?? (options.probeCandidate?undefined:configuredPrepareCandidate),
      releaseVerification:options.releaseVerification ?? configuredReleaseVerification,
      probeIdentity:options.probeIdentity ?? probeIdentity,
      persistableLocator:options.persistableLocator ?? persistableLocator,
      retryAfterMs:options.retryAfterMs ?? (error => error instanceof SourceFetchError || error instanceof PartialListingReadError ? error.retryAfterMs || 0 : 0),
      now:options.now ?? Date.now,
      id:options.id ?? randomUUID,
    }, Object.keys(options), runner);
  } catch(error) { void scheduleClient?.close(); store.close(); throw error; }
}
