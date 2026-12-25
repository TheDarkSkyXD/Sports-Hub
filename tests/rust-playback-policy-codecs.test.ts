import assert from 'node:assert/strict';
import {test} from 'node:test';
import {CommandSchema,PlaybackDispositionSchema,PlaybackSchema,ReplySchema} from '../lib/football/shared.ts';

const id='00000000-0000-4000-8000-000000000001';
test('the playback boundary preserves ended observations and rejects conflicting actions',()=>{
  const value={kind:'session',sessionId:id,generation:0,ended:true};
  assert.deepEqual(CommandSchema.parse(value),{...value,failure:false,retry:false});
  for(const extra of [{next:true},{candidateId:'b'},{failure:true},{retry:true},{retry:true,deferred:{reason:'capacity'}}]){
    assert.equal(CommandSchema.safeParse({...value,...extra}).success,false);
  }
});

test('playback policy fields survive successful replies and typed error replies',()=>{
  const value={session:{id,gameId:'100',candidateId:'manual',generation:0,state:'active',graceEndsAt:null},
    candidates:[],selected:null,selectableCandidateIds:[],canSwitch:false,display:{kind:'checking',retryAt:3000}};
  assert.deepEqual(PlaybackSchema.parse(value),value);
  assert.deepEqual(ReplySchema.parse({...value,kind:'session'}),{...value,kind:'session'});
  const error={kind:'error',status:409,message:'Waiting.',disposition:{kind:'wait',retryAt:3000}};
  assert.deepEqual(ReplySchema.parse(error),error);
  assert.equal(PlaybackDispositionSchema.safeParse({kind:'wait'}).success,false);
  assert.equal(PlaybackSchema.safeParse({...value,display:undefined}).success,false);
});
