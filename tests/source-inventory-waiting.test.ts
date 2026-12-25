import assert from 'node:assert/strict';
import {test} from 'node:test';
import {candidateEvidence,groupSourceLinks,sourceLinkKey} from '../components/source-inventory-view.ts';
import {SourcesSnapshotSchema,type CandidateSummary} from '../lib/football/shared.ts';

const at=Date.parse('2026-10-08T20:00:00Z');
const candidate:CandidateSummary={
  id:'server-1',gameId:'game-1',label:'Server 1',sourceIds:['fixture'],observedAt:at,
  availability:{kind:'unavailable',reason:'upstream',checkedAt:at,retryAt:at+300_000},
};

test('waiting time counts down to the real media retry deadline',()=>{
  assert.equal(candidateEvidence(candidate,at),'Source media unavailable · Retry eligible in 5m 0s');
  assert.equal(candidateEvidence(candidate,at+60_000),'Source media unavailable · Retry eligible in 4m 0s');
  assert.equal(candidateEvidence(candidate,at+300_000),'Source media unavailable · Retry due · Waiting 0s');
});

test('an already queued check does not show an invented countdown',()=>{
  const queued:CandidateSummary={...candidate,availability:{kind:'checking',progress:{kind:'queued',since:at}}};
  assert.equal(candidateEvidence(queued,at),'Playback check scheduled');
  assert.equal(candidateEvidence(queued,at+300_000),'Playback check scheduled');
});

test('a candidate outside the admission frontier is not shown as queued',()=>{
  const unknown:CandidateSummary={...candidate,availability:{kind:'unknown'}};
  assert.equal(candidateEvidence(unknown,at),'Waiting for first playback check');
});

const published=SourcesSnapshotSchema.shape.sources.element.shape.links.element.parse({
  observationId:'piratecat:2026-10-25:628972',title:'Pittsburgh Steelers at New Orleans Saints',
  url:'https://piratecat.store/api_schedule.php?action=get_schedule&date=2026-10-25',gameId:null,league:'nfl',
  observedAt:at,freshness:'fresh',evidence:{kind:'pending'},classification:{kind:'league',league:'nfl'},
  health:{counts:{available:0,waiting:12,queued:0,active:0,deferred:0,scheduled:0,unavailable:0},status:{kind:'waiting',count:12},nextRetryAt:null},
});

test('unmatched publications keep distinct IDs when their URL and matchup title are identical',()=>{
  const second={...published,observationId:'piratecat:2026-10-25:628974'};
  const groups=groupSourceLinks([published,second,published]);
  assert.deepEqual([...groups.keys()],[published.observationId,second.observationId]);
  assert.deepEqual([...groups.values()],[ [published],[second] ]);
  const refreshed=groupSourceLinks([{...published,observedAt:at+1000},{...second,observedAt:at+1000}]);
  assert.deepEqual([...refreshed.keys()],[...groups.keys()]);
  assert.equal(sourceLinkKey(published),published.observationId);
  assert.equal(published.url,second.url);
});

test('matched publications share a game card while retaining distinct listing row identities',()=>{
  const first={...published,gameId:'401'},second={...first,observationId:'piratecat:2026-10-25:628974'};
  const groups=groupSourceLinks([first,second,first]);
  assert.deepEqual([...groups.keys()],['401']);
  assert.deepEqual(groups.get('401'),[first,second]);
  assert.notEqual(sourceLinkKey(first),sourceLinkKey(second));
});

test('legacy links without observation IDs retain URL identity and game grouping',()=>{
  const first={...published,observationId:undefined};
  const second={...first,url:'https://api.kultsport.com/api/matches/all#buffalo-sabres-vs-dallas-stars-2591545'};
  assert.equal(sourceLinkKey(first),first.url);
  assert.deepEqual([...groupSourceLinks([first,second]).keys()],[first.url,second.url]);
  assert.deepEqual([...groupSourceLinks([{...first,gameId:'401'},{...second,gameId:'401'}]).keys()],['401']);
});
