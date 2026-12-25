import assert from 'node:assert/strict';
import {test} from 'node:test';
import {feedProgressSummary} from '../components/source-feed-status.ts';

test('native physical-route counts label ten deferred aliases as one incomplete check',()=>{
  assert.equal(feedProgressSummary({counts:{available:0,waiting:0,queued:0,active:0,deferred:1,scheduled:0,unavailable:0},
    status:{kind:'deferred',count:1},nextRetryAt:1000}),'1 checks incomplete');
});
