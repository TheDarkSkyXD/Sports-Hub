import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {performance} from 'node:perf_hooks';
import {createRequire} from 'node:module';
import {basename} from 'node:path';
import {createSourceEventMatcher} from '../lib/football/domain/matching.ts';

const args=process.argv.slice(2);
const snapshotPath=args.find(arg=>arg.startsWith('--snapshot='))?.slice(11);
const outputPath=args.find(arg=>arg.startsWith('--output='))?.slice(9);
const iterations=Number(args.find(arg=>arg.startsWith('--iterations='))?.slice(13)??1000);
if(!snapshotPath||!Number.isSafeInteger(iterations)||iterations<1||iterations>10000||
  args.some(arg=>!['--snapshot=','--output=','--iterations='].some(prefix=>arg.startsWith(prefix))))
  throw new Error('Usage: node --experimental-strip-types scripts/benchmark-identity.mjs --snapshot=PATH [--iterations=1000] [--output=PATH]');

const snapshot=JSON.parse(await readFile(snapshotPath,'utf8'));
const expected=new Map(snapshot.baseline.result.map(row=>{
  const {id,...match}=row;
  return [id,match];
}));
assert.ok(snapshot.observations.length>0,'The benchmark needs observations');
for(const row of snapshot.observations)assert.ok(snapshot.sourceEvents[row.id],'Each benchmark observation needs explicit source evidence');

function prepare(){
  return createSourceEventMatcher(snapshot.games,'current',row=>snapshot.sourceEvents[row.id].freshUntil);
}
const warm=prepare();
for(const row of snapshot.observations)
  assert.deepEqual(warm(row,snapshot.sourceEvents[row.id].evidence,snapshot.now).match,expected.get(row.id));
const samples=[];
for(let sample=0;sample<5;sample++){
  const constructionStart=performance.now();
  const match=prepare();
  const constructionMs=performance.now()-constructionStart;
  const firstPassStart=performance.now();
  const firstPass=snapshot.observations.map(row=>match(row,snapshot.sourceEvents[row.id].evidence,snapshot.now));
  const firstPassMs=performance.now()-firstPassStart;
  for(const [index,result] of firstPass.entries())
    assert.deepEqual(result.match,expected.get(snapshot.observations[index].id));
  const cpuStart=process.cpuUsage(),started=performance.now();
  let matched=0;
  for(let iteration=0;iteration<iterations;iteration++)for(const row of snapshot.observations){
    const result=match(row,snapshot.sourceEvents[row.id].evidence,snapshot.now);
    if(result.kind==='matched'&&result.gameId===expected.get(row.id).gameId)matched++;
  }
  const wallMs=performance.now()-started,cpu=process.cpuUsage(cpuStart);
  assert.equal(matched,snapshot.observations.length*iterations,'The benchmark must keep the reviewed matches');
  samples.push({constructionMs,firstPassMs,wallMs,cpuMs:(cpu.user+cpu.system)/1000});
}
const median=key=>samples.map(sample=>sample[key]).sort((a,b)=>a-b)[2];
const result={snapshot:snapshotPath,node:process.version,samples:samples.length,iterations,
  nativeArtifact:basename(Object.keys(createRequire(import.meta.url).cache).find(file=>/collector-[a-f0-9]{64}\.node$/.test(file))),
  observationsPerSample:snapshot.observations.length*iterations,
  constructionMedianMs:median('constructionMs'),firstPassMedianMs:median('firstPassMs'),
  matchingMedianMs:median('wallMs'),cpuMedianMs:median('cpuMs'),
  workload:'Prepared native source-event matching with fixed source evidence and a frozen fixture clock',
  measuredAt:new Date().toISOString()};
if(outputPath)await writeFile(outputPath,JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify(result));
