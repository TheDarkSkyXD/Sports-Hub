import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import {policyAt as at,policyCandidate,policyDetail,policyInput,policyObservation} from './fixtures/native-policy-ui-input.ts';

test('native failed-feed health reports the completed check and earliest retry',()=>{
  const snapshot=sourceInventory(policyInput([
    {candidate:policyCandidate('1'),availability:{kind:'unavailable',checkedAt:at+2000,retryAt:at+302000,reason:'playback'}},
    {candidate:policyCandidate('2'),availability:{kind:'unavailable',checkedAt:at+3000,retryAt:at+303000,reason:'timeout'}},
  ]));
  assert.deepEqual(snapshot.games[0].sourceLinks[0].health.status,{kind:'unavailable',checkedAt:at+3000,retryAt:at+302000});
  assert.equal(snapshot.games[0].health.nextRetryAt,at+302000);
});

test('native pending checks cannot report no working feeds',()=>{
  const snapshot=sourceInventory(policyInput([
    {candidate:policyCandidate('1'),availability:{kind:'unavailable',checkedAt:at,retryAt:at+302000,reason:'playback'}},
    {candidate:policyCandidate('2'),availability:{kind:'checking',progress:{kind:'queued',since:at}}},
  ]));
  assert.deepEqual(snapshot.games[0].sourceLinks[0].health.status,{kind:'queued',count:1});
  assert.deepEqual(sourceInventory(policyInput()).games[0].sourceLinks[0].health.status,{kind:'no-current-feed'});
});

test('native verified health stays available while a sibling fails',()=>{
  const snapshot=sourceInventory(policyInput([
    {candidate:policyCandidate('1'),availability:{kind:'playable',checkedAt:at,proof:{kind:'advancing-video',version:1,
      startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}},
    {candidate:policyCandidate('2'),availability:{kind:'unavailable',checkedAt:at,retryAt:at+303000,reason:'timeout'}},
  ]));
  assert.deepEqual(snapshot.games[0].sourceLinks[0].health.status,{kind:'available',count:1});
  assert.equal(snapshot.sources[0].summary.attention,true);
});

for(const published of [true,false])test(`public grouped collection health excludes retained feeds with ${published?'replacement':'empty'} references`,()=>{
  const second={...policyObservation,id:'second-page',url:'https://fixture.example/second-page'};
  const input=policyInput(['retained','replacement'].map(id=>({candidate:policyCandidate(id),availability:{kind:'playable',checkedAt:at,
    proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}})));
  const snapshot=sourceInventory({...input,observations:[policyObservation,second],
    details:[policyDetail(policyObservation,published?['replacement']:[]),policyDetail(second,published?['replacement']:[])]});
  const counts={available:0,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0};
  const sourceHealth={counts:{...counts,available:2},status:{kind:'available',count:2},nextRetryAt:null};
  const collectedHealth={counts:{...counts,available:published?1:0},status:published?{kind:'available',count:1}:{kind:'no-current-feed'},nextRetryAt:null};
  const game=snapshot.games[0];
  assert.deepEqual(game.health,sourceHealth);
  assert.deepEqual(game.sources[0].health,sourceHealth);
  assert.equal(game.watchable,true);
  assert.deepEqual(game.candidates.map(candidate=>candidate.id),['replacement','retained']);
  assert.deepEqual(game.sourceLinks.map(link=>link.health),[collectedHealth,collectedHealth]);
  assert.deepEqual(game.sources[0].groupedEvidence,{kind:'collected',checkedAt:at,candidateIds:published?['replacement']:[],health:collectedHealth});
});

test('native grouped evidence combines two team pages without losing either feed',()=>{
  const second={...policyObservation,id:'other-event',url:'https://fixture.example/other'};
  const input=policyInput(['1','2'].map(id=>({candidate:policyCandidate(id),availability:{kind:'unknown'}})));
  const snapshot=sourceInventory({...input,observations:[policyObservation,second],
    details:[policyDetail(policyObservation,['1']),{...policyDetail(second,['2','1']),at:at+2000}]});
  assert.deepEqual(snapshot.games[0].sources[0].groupedEvidence,{kind:'collected',checkedAt:at+2000,candidateIds:['1','2'],
    health:{counts:{available:0,waiting:2,queued:0,active:0,deferred:0,scheduled:0,unavailable:0},status:{kind:'waiting',count:2},nextRetryAt:null}});
  const mixed=sourceInventory({...input,observations:[policyObservation,second],details:[policyDetail(policyObservation,['1'])]});
  assert.equal(mixed.games[0].sources[0].groupedEvidence,null);
  assert.equal(mixed.games[0].sourceLinks.length,2);
});
