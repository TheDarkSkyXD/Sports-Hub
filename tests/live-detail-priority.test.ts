import assert from 'node:assert/strict';
import {test} from 'node:test';
import {detailPlanningFixture,planningSettled} from './fixtures/detail-planning-fixture.ts';

test('a new live listing reclaims borrowed detail capacity before future requests finish',async()=>{
  const fixture=detailPlanningFixture();
  try{
    await fixture.start();
    await fixture.insertLive();
    for(let turn=0;turn<100&&!fixture.reads.includes('https://host0.example/detail/199');turn++)await planningSettled();
    assert.ok(fixture.reads.includes('https://host0.example/detail/199'),
      'A newly live game must obtain detail capacity without manually completing a future request');
    assert.equal(fixture.peak(),8,'Reclaim waits for cancelled reads to release physical capacity');
    assert.ok([...fixture.hostPeaks.values()].every(peak=>peak<=2),'Live recovery preserves per-host limits');
    await fixture.finish();
    const reply=await fixture.coordinator.command({kind:'sources'});assert.ok(reply.kind==='sources');
    assert.equal(reply.snapshot.games.filter(game=>game.candidates.length===2).length,65,
      'Cancelled background details must resume and publish after live admission');
    assert.equal(fixture.reads.length,66,'Reclaim cancels one borrower and retries its unfinished read');
    assert.equal(fixture.reads.filter(url=>url==='https://host0.example/detail/104').length,2,
      'The newer host0 borrower yields its slot');
    assert.equal(fixture.reads.filter(url=>url==='https://host0.example/detail/100').length,1,
      'The oldest background read keeps its progress');
  }finally{await fixture.close();}
});
