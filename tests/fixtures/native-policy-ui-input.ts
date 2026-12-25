import {sourceInventory} from '../../lib/football/domain/source-inventory.ts';
import type {Candidate,CandidateAvailability,DetailEvidence,Game,Observation} from '../../lib/football/shared.ts';

export const policyAt=Date.parse('2026-10-21T17:00:00Z');
export const policyGame:Game={id:'100',league:'nfl',name:'Away at Home',date:new Date(policyAt).toISOString(),
  home:{name:'Home',short:'Home',abbreviation:'HOM',color:'112233',score:null},
  away:{name:'Away',short:'Away',abbreviation:'AWY',color:'332211',score:null},status:'in',lifecycle:'live',detail:'Live',redzone:false};
export const policyObservation:Observation={id:'event',sourceId:'fixture',url:'https://fixture.example/event',
  title:policyGame.name,league:'nfl',teams:['Away','Home'],kickoff:policyAt,rawTime:'',observedAt:policyAt,parserVersion:3};
export const policyCandidate=(id:string,playerId=id):Candidate=>({id,gameId:'100',label:id,sourceIds:['fixture'],observedAt:policyAt,
  locator:{provider:'gooz',playerId}});
export function policyDetail(observation:Observation,candidateIds:readonly string[]):DetailEvidence {
  return {outcome:'resolved',observationId:observation.id,at:policyAt,
    generation:JSON.stringify([observation.sourceId,observation.url,observation.teams,observation.kickoff,observation.observedAt,observation.parserVersion]),
    players:candidateIds.map(id=>({id,label:id,locator:{provider:'gooz',playerId:id}})),nextEligibleAt:policyAt+300_000};
}
export function policyInput(states:readonly {candidate:Candidate;availability:CandidateAvailability}[]=[]):Parameters<typeof sourceInventory>[0] {
  return {at:policyAt,revision:1,lastDiscoveryAt:policyAt,browserCollectorsAvailable:true,
    sources:[{id:'fixture',url:'https://fixture.example/',family:'fixture',leagues:['nfl']}],games:[policyGame],
    observations:[policyObservation],candidates:new Map([['100',states.map(row=>row.candidate)]]),
    availability:candidate=>states.find(row=>row.candidate.id===candidate.id)?.availability??{kind:'unknown'},
    attempts:{fixture:{at:policyAt,outcome:'parsed'}},freshGameIds:new Set(['100']),
    details:[policyDetail(policyObservation,states.map(row=>row.candidate.id))],
    sportsurgeCatalog:{current:null,lastComplete:null,previous:null},streameastCatalog:{current:null,lastComplete:null,previous:null}};
}
