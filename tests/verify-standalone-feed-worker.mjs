import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { Worker } from 'node:worker_threads';
import registry from '../lib/football/source-registry.json' with {type:'json'};
import { LeagueSchema } from '../lib/football/shared.ts';

const standalone=resolve(process.env.SUNDAY_ROOM_STANDALONE_ROOT ?? '.next/standalone');
for(const name of ['target','src','Cargo.toml','Cargo.lock'])
  assert.equal(existsSync(join(standalone,'native/collector',name)),false,`Rust build input leaked into standalone output: ${name}`);
const directory=mkdtempSync(join(tmpdir(),'sunday-standalone-feed-'));
const worker=new Worker(join(standalone,'lib/football/runtime/worker.ts'),{
  workerData:{dataDir:directory,browserCollectorsAvailable:false},execArgv:['--experimental-strip-types'],
});
let timer;
try {
  await new Promise((done,fail)=>{
    timer=setTimeout(()=>fail(new Error('Standalone feed worker timed out')),15000);
    worker.once('error',fail);
    worker.on('message',message=>{
      try {
        if(message.id===1){
          assert.equal(message.reply.kind,'sources');
          const {sources,scheduleScopes}=message.reply.snapshot;
          assert.deepEqual(sources.map(source=>source.id).sort(),registry.map(source=>source.id).sort());
          assert.deepEqual(scheduleScopes.map(scope=>scope.league).sort(),[...LeagueSchema.options].sort());
          worker.postMessage({id:2,command:{kind:'stop'}});
        }
        if(message.id===2){assert.equal(message.reply.kind,'ok');done();}
      }catch(error){fail(error);}
    });
    worker.postMessage({id:1,command:{kind:'sources'}});
  });
  console.log(`Standalone feed worker loaded ${registry.length} sources and ${LeagueSchema.options.length} league scopes, then stopped.`);
}finally{
  clearTimeout(timer);
  await worker.terminate();
  assert.equal(dirname(directory),resolve(tmpdir()));
  assert.ok(basename(directory).startsWith('sunday-standalone-feed-'));
  rmSync(directory,{recursive:true,force:true});
}
