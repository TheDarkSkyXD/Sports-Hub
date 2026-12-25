import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import {StreameastCatalogSchema,type StoredStreameastCatalog,type StreameastCatalog} from '../lib/football/shared.ts';
import {policyAt as at,policyInput} from './fixtures/native-policy-ui-input.ts';

type Event=StreameastCatalog['events'][number];
type Collected=Extract<Event['detail'],{kind:'collected'}>;
const server:Collected['servers'][number]={id:'2',label:'Server 2',url:'https://v2.streameast.ga/nfl/away-vs-home/2',availability:{kind:'free-page'}};
const collected=(time:number,servers:Collected['servers']=[server]):Event['detail']=>({kind:'collected',at:time,servers});
const failed:Event['detail']={kind:'failed',at,reason:'rate-limited'};
function catalog(detail:Event['detail'],time=at,changes:Partial<Event>={}):StoredStreameastCatalog {
  return {receivedAt:time,catalog:StreameastCatalogSchema.parse({
    runId:time===at?'11111111-1111-4111-8111-111111111111':time===at-1000?'22222222-2222-4222-8222-222222222222':'33333333-3333-4333-8333-333333333333',
    sequence:0,startedAt:time,state:{kind:'complete',at:time},categories:{nfl:{kind:'collected',at:time},ncaaf:{kind:'pending'}},
    events:[{id:'nfl:10000',url:'https://v2.streameast.ga/nfl/away-vs-home/',league:'nfl',title:'Away at Home',
      teams:['Away','Home'],kickoff:at,espnEventId:null,detail,...changes}],rejectedGames:[],
  })};
}
function project(current:StoredStreameastCatalog,previous:StoredStreameastCatalog,lastComplete:StoredStreameastCatalog=previous){
  const input=policyInput();
  return sourceInventory({...input,observations:[],details:[],
    sources:[{id:'streameast',family:'streameast',kind:'browser-catalog',url:'https://v2.streameast.ga/nfl-streams/',leagues:['nfl']}],
    streameastCatalog:{current,previous,lastComplete}}).streameast.current?.games[0];
}

test('native failed current detail references the newest exact-game saved scan',()=>{
  const result=project(catalog(failed),catalog(collected(at-2000),at-2000),catalog(collected(at-1000),at-1000));
  assert.deepEqual(result?.retainedDetail,{run:'lastComplete',eventId:'nfl:10000',eventUrl:'https://v2.streameast.ga/nfl/away-vs-home/'});
  assert.deepEqual(result?.detail,failed);
});

test('native history references a newer collected empty detail instead of reviving old rows',()=>{
  const result=project(catalog(failed),catalog(collected(at-1000,[]),at-1000),catalog(collected(at-2000),at-2000));
  assert.deepEqual(result?.retainedDetail,{run:'previous',eventId:'nfl:10000',eventUrl:'https://v2.streameast.ga/nfl/away-vs-home/'});
});

test('native current collected detail is authoritative even when empty',()=>{
  const result=project(catalog(collected(at,[])),catalog(collected(at-1000),at-1000));
  assert.equal(result?.retainedDetail,null);
  assert.deepEqual(result?.detail,{kind:'collected',at,servers:[]});
});

test('native retained rows require the same source event and matched game',()=>{
  const changes=[{id:'nfl:99999'},{url:'https://v2.streameast.ga/nfl/other-game/'},{league:'ncaaf'},
    {teams:['Other away','Other home'],title:'Other away at Other home'}] satisfies Partial<Event>[];
  for(const change of changes)assert.equal(project(catalog(failed),catalog(collected(at-1000),at-1000,change))?.retainedDetail,null);
});

test('native pending current detail can reference matching saved rows',()=>{
  const result=project(catalog({kind:'pending'}),catalog(collected(at-1000),at-1000));
  assert.deepEqual(result?.retainedDetail,{run:'previous',eventId:'nfl:10000',eventUrl:'https://v2.streameast.ga/nfl/away-vs-home/'});
});
