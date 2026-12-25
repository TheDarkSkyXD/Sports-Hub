import assert from 'node:assert/strict';
import {test} from 'node:test';
import {candidateEvidence} from '../components/source-inventory-view.ts';
import type {CandidateSummary} from '../lib/football/shared.ts';

test('an incomplete feed distinguishes its cooldown from a due retry',()=>{
  const candidate:CandidateSummary={id:'feed-1',gameId:'100',label:'Server 1',sourceIds:['fixture'],observedAt:1000,
    availability:{kind:'checking',progress:{kind:'deferred',since:1000,retryAt:31_000,phase:'replay'}}};
  assert.equal(candidateEvidence(candidate,1000),'Previous check was incomplete while reading the stream · Retry eligible in 30s');
  assert.equal(candidateEvidence(candidate,31_000),'Waiting for a playback check · Eligible 0s ago · Previous check was incomplete while reading the stream');
  assert.equal(candidateEvidence(candidate,93_000),'Waiting for a playback check · Eligible 1m 2s ago · Previous check was incomplete while reading the stream');
});

test('a feed for a game that has not started says when it is checked again',()=>{
  const candidate:CandidateSummary={id:'feed-1',gameId:'100',label:'Server 1',sourceIds:['fixture'],observedAt:1000,
    availability:{kind:'checking',progress:{kind:'scheduled',since:1000,retryAt:1000+9_000_000,reason:'deadline',phase:'capture'}}};
  assert.equal(candidateEvidence(candidate,1000),'Not live yet · No video found · Next check in 2h 30m');
  assert.equal(candidateEvidence(candidate,9_001_000),'Not live yet · Waiting for a playback check');
});
