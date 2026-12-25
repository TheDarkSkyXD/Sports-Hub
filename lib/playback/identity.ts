import {z} from 'zod';
import {pipelineDomain} from '../../native/collector/bridge.cjs';
import {EventIdentitySchema,type EventIdentity,type Game,type League,type Observation} from '../football/shared.ts';

const ComparisonSchema=z.enum(['matches','conflicting','unknown']);
type Publication=Pick<Observation,'title'>&Partial<Pick<Observation,'teams'|'league'|'sport'|'kickoff'|'eventRef'>>&{category?:string};
type LegacyMatchup={league:League;teams:readonly [string,string];kickoff?:number};

export function expectedEvent(game:Game):EventIdentity {
  return EventIdentitySchema.parse(JSON.parse(pipelineDomain('eventIdentity',JSON.stringify([game]))));
}
export function comparePublishedEvent(expected:EventIdentity,publication:Publication) {
  return ComparisonSchema.parse(JSON.parse(pipelineDomain('comparePublication',JSON.stringify([expected,publication]))));
}
export function publishedFootballMatchup(expected:EventIdentity|LegacyMatchup|undefined,title:string) {
  if(!expected)return 'unknown' as const;
  return 'subject' in expected?comparePublishedEvent(expected,{title}):
    ComparisonSchema.parse(JSON.parse(pipelineDomain('compareLegacyMatchup',JSON.stringify([expected,title]))));
}

export function catalogParticipants(title:string,structured:[string,string]|null):[string,string]|null {
  return z.tuple([z.string(),z.string()]).nullable().parse(JSON.parse(pipelineDomain('catalogParticipants',JSON.stringify([title,structured]))));
}

export function comparePublishedEvidence(expected:Publication,publication:Publication) {
  return ComparisonSchema.parse(JSON.parse(pipelineDomain('compareEvidence',JSON.stringify([expected,publication]))));
}
