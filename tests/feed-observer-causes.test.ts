import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {observedPublicPage} from '../lib/playback/providers/public-page.ts';
import {ProviderDeferredError} from '../lib/playback/provider.ts';
import {MediaCheckResultSchema,CandidateSummarySchema} from '../lib/football/shared.ts';
import {FeedCheckSchema} from '../lib/football/domain/feed-check.ts';
import {FootballStore} from '../lib/football/adapters/store.ts';
import {candidateEvidence} from '../components/source-inventory-view.ts';

const causes=['deadline','byte-budget','request-budget','connect-budget','tunnel-budget','frame-budget',
  'frame-detached','script-failed','ambiguous-player','unrecognized-player','selection-changed','window-closed','player-network-error','upstream-http'] as const;

test('observer failures preserve their typed cause instead of collapsing to unverified',async t=>{
 let reason:string=causes[0];
 const server=createServer((_request,response)=>{response.writeHead(503,{'content-type':'application/json'});response.end(JSON.stringify({kind:'incomplete',phase:'ownership',reason,retryAfterMs:30000}));});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const priorOrigin=process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN,priorToken=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
 process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=`http://127.0.0.1:${address.port}`;process.env.SUNDAY_ROOM_CONTROL_TOKEN='fixture';
 t.after(async()=>{if(priorOrigin===undefined)delete process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;else process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=priorOrigin;if(priorToken===undefined)delete process.env.SUNDAY_ROOM_CONTROL_TOKEN;else process.env.SUNDAY_ROOM_CONTROL_TOKEN=priorToken;server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));});
 for(const cause of causes){reason=cause;await assert.rejects(observedPublicPage(new URL('https://player.example/watch'),new AbortController().signal,'probe'),error=>{
  assert.ok(error instanceof ProviderDeferredError);assert.equal(error.reason,cause);assert.equal(error.phase,'ownership');
  assert.ok(error.timings?.captureMs!==undefined,'Failed capture must retain its measured duration');return true;
 });}
 reason='unknown-provider-detail';await assert.rejects(observedPublicPage(new URL('https://player.example/watch'),new AbortController().signal,'probe'),{name:'ProviderDeferredError',reason:'unverified'});
});

test('observer causes survive verification and native feed-check persistence',()=>{
 const store=new FootballStore(':memory:');
 try{for(const [index,reason]of causes.entries()){
  const result=MediaCheckResultSchema.parse({kind:'deferred',reason,phase:'capture',retryAfterMs:30000});assert.equal(result.reason,reason);
  const check=FeedCheckSchema.parse({version:1,gameId:'100',gameDate:'2026-10-24T18:00:00Z',identityHash:String(index).padStart(64,'0'),owner:{league:'nfl',home:{name:'Home'},away:{name:'Away'},partitionIds:['nfl']},outcome:{kind:'incomplete',checkedAt:1000,retryAt:31000,incompleteAttempts:1,reason,phase:'capture'}});
  store.saveFeedCheck(check);
  assert.equal(store.feedChecks(2000).find(row=>row.identityHash===check.identityHash)?.outcome.reason,reason);
 }}finally{store.close();}
});

test('overdue incomplete checks show queue waiting and the previous failure separately',()=>{
 const candidate=CandidateSummarySchema.parse({id:'one',gameId:'100',label:'Feed',sourceIds:['fixture'],observedAt:1000,availability:{kind:'checking',progress:{kind:'deferred',since:1000,retryAt:31000,reason:'byte-budget',phase:'capture'}}});
 assert.equal(candidateEvidence(candidate,153000),'Waiting for a playback check · Eligible 2m 2s ago · Previous check hit its data limit while finding the video');
});
