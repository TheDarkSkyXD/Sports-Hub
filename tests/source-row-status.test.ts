import assert from 'node:assert/strict';
import {test} from 'node:test';
import {feedStateSummary,sourceRowStatus} from '../components/source-feed-status.ts';
import type {CandidateSummary,FeedHealth} from '../lib/football/shared.ts';

const counts={available:0,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0};
const health=(status:FeedHealth['status'],change:Partial<FeedHealth['counts']>={}):FeedHealth=>({counts:{...counts,...change},status,nextRetryAt:null});
const proof={kind:'advancing-video',version:1,startupMs:1,observedMs:1,mediaAdvanceMs:1,presentedFrames:1} as const;
const feed=(id:string,availability:CandidateSummary['availability']):CandidateSummary=>
  ({id,gameId:'g',label:id,sourceIds:['s'],observedAt:1,availability});
const playable=(id:string)=>feed(id,{kind:'playable',checkedAt:1,proof});

test('a source is green only for feeds the player selector lists',()=>{
  assert.deepEqual(sourceRowStatus(health({kind:'available',count:1},{available:1,waiting:1}),[],[playable('a'),playable('b')]),
    {tone:'playable',label:'2 playable'});
  for(const status of [{kind:'waiting',count:1},{kind:'queued',count:2},{kind:'active',count:1},{kind:'pending-collection',count:1}] as const)
    assert.equal(sourceRowStatus(health(status),[{kind:'collected',checkedAt:1,candidateIds:['a']}],[]).tone,'checking');
});

test('checking states say what is happening',()=>{
  assert.equal(sourceRowStatus(health({kind:'waiting',count:1}),[],[]).label,'1 feed found · waiting to check');
  assert.equal(sourceRowStatus(health({kind:'queued',count:3}),[],[]).label,'3 feeds queued for checks');
  assert.equal(sourceRowStatus(health({kind:'active',count:1},{active:1,queued:1}),[],[]).label,'Checking 1 of 2 feeds');
  assert.equal(sourceRowStatus(health({kind:'pending-collection',count:2}),[],[]).label,'Refreshing 2 feeds');
});

test('failed and incomplete checks need attention with their retry time',()=>{
  assert.deepEqual(sourceRowStatus(health({kind:'deferred',count:2}),[],[]),{tone:'attention',label:'Check incomplete · 2 feeds'});
  assert.deepEqual(sourceRowStatus(health({kind:'unavailable',checkedAt:1,retryAt:5}),[],[]),
    {tone:'attention',label:'Not playable',retryAt:5});
});

test('feeds for games that have not started wait without asking for attention',()=>{
  assert.deepEqual(sourceRowStatus({...health({kind:'scheduled',count:3},{scheduled:3}),nextRetryAt:9},[],[]),
    {tone:'idle',label:'Not live yet · 3 feeds',retryAt:9});
  assert.equal(feedStateSummary([playable('a'),feed('b',{kind:'checking',progress:{kind:'scheduled',since:1,retryAt:2}})]),
    '1 playable feed · 1 not live yet');
});

test('sources without current feeds explain their listing evidence',()=>{
  const none=health({kind:'no-current-feed'});
  assert.deepEqual(sourceRowStatus(none,[{kind:'pending'}],[]),{tone:'checking',label:'Looking for feeds'});
  assert.deepEqual(sourceRowStatus(none,[{kind:'failed',checkedAt:1,failure:'timed-out',retryAt:9}],[]),
    {tone:'attention',label:'Feed list refresh failed',retryAt:9});
  assert.deepEqual(sourceRowStatus(none,[{kind:'missing',checkedAt:1,reason:'not-yet-published',retryAt:7}],[]),
    {tone:'idle',label:'Player not yet published',retryAt:7});
  assert.deepEqual(sourceRowStatus(none,[{kind:'collected',checkedAt:1,candidateIds:[]}],[]),{tone:'idle',label:'No feeds published'});
});

test('the event summary counts the feeds the selector lists as playable',()=>{
  const checking={kind:'checking',progress:{kind:'queued',since:1}} as const;
  assert.equal(feedStateSummary([playable('a'),playable('b'),feed('c',{kind:'unknown'}),feed('d',checking),
    feed('e',{kind:'checking',progress:{kind:'deferred',since:1,retryAt:2}}),
    feed('f',{kind:'unavailable',checkedAt:1,retryAt:2,reason:'playback'})]),'2 playable feeds · 2 checking · 2 not playable');
  assert.equal(feedStateSummary([playable('a')]),'1 playable feed');
  assert.equal(feedStateSummary([]),'No feeds found');
});
