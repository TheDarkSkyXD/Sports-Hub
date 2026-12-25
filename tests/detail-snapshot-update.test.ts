import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {createNativeStore} from '../native/collector/bridge.cjs';

const detail=(id:string,at:number)=>({outcome:'unresolved',observationId:id,generation:'generation',at,
  reason:'not-yet-published',failures:0,nextEligibleAt:at+100});

for(const mismatch of ['key','timestamp'])test(`detail updates preserve accepted rows with different SQL ${mismatch}`,()=>{
  const directory=mkdtempSync(join(tmpdir(),'detail-snapshot-'));
  const path=join(directory,'state.sqlite'),store=createNativeStore(path);
  try{
    const prior=detail(mismatch==='key'?'new':'old',100),next=detail('new',200);
    const db=new DatabaseSync(path);
    try{db.prepare('INSERT INTO details VALUES (?,?,?)').run('old',JSON.stringify(prior),mismatch==='timestamp'?1000:100);}
    finally{db.close();}
    assert.deepEqual(JSON.parse(store.call('detailEvidence','[]')),[prior]);
    store.call('saveDetailEvidence',JSON.stringify([next]));
    assert.deepEqual(JSON.parse(store.call('detailEvidence','[]')),mismatch==='key'?[next,prior]:[prior,next]);
  }finally{store.close();rmSync(directory,{recursive:true,force:true});}
});
