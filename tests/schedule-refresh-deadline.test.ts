import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import {SCHEDULES} from '../lib/football/adapters/schedule.ts';

const initial=Date.parse('2026-10-22T14:00:00Z');

test('the refresh wake does not cancel a reader that owns its optional deadline',async()=>{
  let clock=initial,started=false,cancelled=false;
  const completion=Promise.withResolvers<void>();
  const coordinator=createFootballCoordinator(':memory:',{
    now:()=>clock,sources:[],schedules:[SCHEDULES[0]],
    readSchedule:async(_source,_at,signal,onProgress)=>{
      signal.addEventListener('abort',()=>{cancelled=true;completion.resolve();},{once:true});
      onProgress?.({games:[],league:'nfl',at:initial});
      started=true;
      await completion.promise;
      return {games:[],league:'nfl',at:initial};
    },
  });
  const refreshing=coordinator.refresh();
  try{
    for(let turn=0;turn<50&&!started;turn++)await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(started,true);
    clock=initial+30_000;
    await coordinator.command({kind:'board'});
    assert.equal(cancelled,false,'The reader, not the refresh wake, owns optional enrichment cancellation');
    completion.resolve();
    await refreshing;
    const reply=await coordinator.command({kind:'board'});
    assert.equal(reply.kind,'board');
    if(reply.kind!=='board')throw new Error('Expected board');
    assert.deepEqual(reply.board.leagues.nfl.errors,[]);
  }finally{completion.resolve();await refreshing;await coordinator.stop();}
});

for(const id of ['nfl','boxing'])for(const elapsed of [29_999,30_000,31_000]){
  test(`${id} healthy completion at ${elapsed}ms does not become an optional timeout`,async()=>{
    const source=SCHEDULES.find(source=>source.id===id);
    assert.ok(source);
    let clock=initial;
    const coordinator=createFootballCoordinator(':memory:',{
      now:()=>clock,sources:[],schedules:[source],
      readSchedule:async(_source,_at,_signal,onProgress)=>{
        clock=initial+elapsed;
        const result={games:[],league:source.league,at:clock};
        onProgress?.(result);
        return result;
      },
    });
    try{
      await coordinator.refresh();
      const reply=await coordinator.command({kind:'board'});
      assert.equal(reply.kind,'board');
      if(reply.kind!=='board')throw new Error('Expected board');
      assert.deepEqual(reply.board.leagues[source.league].errors,[]);
      assert.equal(reply.board.leagues[source.league].scoresAt,new Date(clock).toISOString());
    }finally{await coordinator.stop();}
  });
}

test('a completed reader keeps genuine future-day failures visible',async()=>{
  const coordinator=createFootballCoordinator(':memory:',{
    now:()=>initial,sources:[],schedules:[SCHEDULES[0]],
    readSchedule:async()=>({games:[],league:'nfl',at:initial,horizonErrors:['20261023:http-503']}),
  });
  try{
    await coordinator.refresh();
    const reply=await coordinator.command({kind:'board'});
    assert.equal(reply.kind,'board');
    if(reply.kind!=='board')throw new Error('Expected board');
    assert.deepEqual(reply.board.leagues.nfl.errors,['NFL future schedule is incomplete: 20261023:http-503']);
  }finally{await coordinator.stop();}
});
