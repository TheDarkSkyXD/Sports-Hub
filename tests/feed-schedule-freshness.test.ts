import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';

const initial=Date.parse('2026-10-21T17:00:00Z');

for(const progressFirst of [false,true])test(progressFirst
  ? 'optional schedule completion preserves the current-read timestamp'
  : 'accepting delayed current results preserves their actual completion time',async()=>{
  let clock=initial;
  const current={games:[],league:'nfl' as const,at:initial};
  const coordinator=createFootballCoordinator(':memory:',{
    now:()=>clock,sources:[],schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    readSchedule:async(_source,_at,_signal,onProgress)=>{
      if(progressFirst)onProgress?.({...current,history:{kind:'loading',day:'20261020'}});
      clock=initial+60_000;
      return current;
    },
  });
  try{
    await coordinator.refresh();
    const reply=await coordinator.command({kind:'board'});
    assert.ok(reply.kind==='board');
    assert.equal(reply.board.leagues.nfl.scoresAt,new Date(initial).toISOString(),
      'Later enrichment or transport receipt must not renew current schedule evidence');
  }finally{await coordinator.stop();}
});

test('optional membership cannot hold a completed current schedule beyond the refresh budget',async()=>{
  let clock=initial,membershipStarted=false,finished=false;
  const membership=Promise.withResolvers<never>();
  const coordinator=createFootballCoordinator(':memory:',{
    now:()=>clock,sources:[],schedules:[{id:'fbs',league:'ncaaf',path:'college-football',group:'80'}],
    readSchedule:async()=>({games:[{id:'ncaaf-100',league:'ncaaf',name:'Away at Home',date:new Date(clock).toISOString(),
      season:2026,home:{name:'Home',short:'Home',abbreviation:'H',color:'112233',score:null},
      away:{name:'Away',short:'Away',abbreviation:'A',color:'332211',score:null},
      lifecycle:'live',status:'in',detail:'Q1',redzone:false,partitions:['fbs']}],league:'ncaaf',at:clock}),
    readSeasonMembership:(_season,signal)=>{
      membershipStarted=true;
      signal.addEventListener('abort',()=>membership.reject(signal.reason),{once:true});
      return membership.promise;
    },
  });
  const refreshing=coordinator.refresh().then(()=>{finished=true;});
  try{
    for(let turn=0;turn<50&&!membershipStarted;turn++)await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(membershipStarted,true);
    clock=initial+30_000;
    await coordinator.command({kind:'board'});
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(finished,true,'Optional membership must release the current refresh at its absolute budget');
  }finally{
    membership.reject(new Error('Fixture complete'));
    await refreshing;await coordinator.stop();
  }
});
