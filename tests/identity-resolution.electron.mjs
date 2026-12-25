import assert from 'node:assert/strict';
import {readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const target=targets.find(row=>row.type==='node');
assert.ok(target,'The existing Electron app must expose its local main inspector on port 9331');
const fixture=JSON.parse(await readFile(new URL('./fixtures/sportsurge-matching-variants.json',import.meta.url),'utf8'));
const expected={
  'Brigham Young Cougars vs Notre Dame Fighting Irish':'ncaaf-401856809',
  'Maple Leaf vs Islanders':'nhl-401892523',
  'Canadeins vs Sabres':'nhl-401892524',
  'Daniel Dubois vs Fabio Wardley':'boxing-26306077464387',
  'UFC Fight Night Buckley vs Mike Malott':'ufc-600060773',
  'Jamel Herring vs John Dodson':'boxing-218065792495125',
};
const expression=`(async()=>{
  const require=process.mainModule.require('node:module').createRequire(${JSON.stringify(resolve('desktop/main.cjs'))});
  const assert=require('node:assert/strict');
  const {readFileSync}=require('node:fs');
  const {BrowserWindow}=require('electron');
  const {createNativeMatcher}=require(${JSON.stringify(resolve('native/collector/bridge.cjs'))});
  const fixture=${JSON.stringify(fixture)},expected=${JSON.stringify(expected)};
  const match=createNativeMatcher('source',JSON.stringify(fixture.games),'current');
  for(const observation of fixture.observations){
    const result=JSON.parse(match.call(JSON.stringify({observation,now:fixture.now,
      evidence:{undated:'published-listing',externalGameId:null}})));
    assert.deepEqual(result.match,{kind:'matched',gameId:expected[observation.title]});
  }
  const corpus=JSON.parse(readFileSync(${JSON.stringify(resolve('tests/fixtures/rust-pipeline-domain.json'))},'utf8'));
  const {games,observation,now}=corpus.cases.find(row=>row.operation==='match').input;
  const name='Москва Bears';
  const game={...games[0],home:{...games[0].home,name,short:name,abbreviation:name}};
  const unicode=createNativeMatcher('observation',JSON.stringify([game]),'current');
  const wrong=JSON.parse(unicode.call(JSON.stringify({observation:{...observation,
    teams:['Казань Bears',game.away.name]},now})));
  assert.deepEqual(wrong,{kind:'unmatched',reason:'unknown-teams',possibleGameIds:[]});
  const eventRef={provider:'espn',league:games[0].league,id:'401700001'};
  const first={...games[0],eventRef},second={...first,id:'second-event',
    eventRef:{...eventRef,id:'401700002'},date:new Date(Date.parse(first.date)+7200000).toISOString()};
  const references=createNativeMatcher('source',JSON.stringify([first,second]),'current');
  const referenced=JSON.parse(references.call(JSON.stringify({observation:{...observation,eventRef,
    teams:['Unmapped home label','Unmapped away label']},now,evidence:{undated:'none',externalGameId:null}})));
  assert.deepEqual(referenced.match,{kind:'matched',gameId:first.id});
  const bills={...games[0],home:{...games[0].home,id:'espn:nfl:2',name:'Buffalo Bills',short:'Buffalo',abbreviation:'BUF'},
    away:{...games[0].away,id:'espn:nfl:15',name:'Miami Dolphins',short:'Miami',abbreviation:'MIA'}};
  const undated=createNativeMatcher('source',JSON.stringify([bills]),'current');
  const undecided=title=>JSON.parse(undated.call(JSON.stringify({observation:{...observation,
    title,teams:['Buffalo Bills','Miami Dolphins'],kickoff:null},now,
    evidence:{undated:'published-listing',externalGameId:null}})));
  assert.equal(undecided('Buffalo Bills vs Miami Dolphins').kind,'matched');
  assert.equal(undecided('New York Giants vs Miami Dolphins').kind,'rejected');
  const room=BrowserWindow.getAllWindows().find(window=>/^http:\\/\\/127\\.0\\.0\\.1:\\d+\\/$/.test(window.webContents.getURL()));
  assert.ok(room,'The local app main window must remain open');
  const visible=await room.webContents.executeJavaScript(
    '(async()=>{const responses=await Promise.all([fetch("/api/games"),fetch("/api/sources")]);const [board,sources]=await Promise.all(responses.map(r=>r.json()));return {statuses:responses.map(r=>r.status),games:Array.isArray(board.games),sources:Array.isArray(sources.sources),rendered:document.body.textContent.includes("Watch room")};})()');
  assert.deepEqual(visible,{statuses:[200,200],games:true,sources:true,rendered:true});
  const manifest=JSON.parse(readFileSync(${JSON.stringify(resolve('.desktop-runtime/rust-collector-addon/active.json'))},'utf8'));
  assert.ok(Object.keys(require.cache).some(path=>path.endsWith(manifest.filename)),'Electron must load the current native addon');
  const build=JSON.parse(readFileSync(${JSON.stringify(resolve('.desktop-runtime/local-builds/current.json'))},'utf8'));
  const completion=JSON.parse(readFileSync(require('node:path').join(${JSON.stringify(resolve('.desktop-runtime/local-builds'))},
    build.id,'standalone','.sunday-room-complete.json'),'utf8'));
  const sourceId=await require(${JSON.stringify(resolve('desktop/source-identity.cjs'))}).sourceIdentity(${JSON.stringify(resolve('.'))});
  assert.equal(completion.sourceId,sourceId,'The compiled app must match the current source inputs');
  return {electron:process.versions.electron,matchedCases:fixture.observations.length,
    unicodeCollisionRejected:true,verifiedReferenceResolved:true,undatedContradictionRejected:true,
    nativeArtifact:manifest.filename,sourceId,buildId:build.id,app:visible};
})()`;
const socket=new WebSocket(target.webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Electron identity verification timed out')),30000);
    socket.addEventListener('message',event=>{
      const response=JSON.parse(event.data);
      if(response.id!==1)return;
      clearTimeout(timer);
      if(response.error||response.result?.exceptionDetails)reject(new Error(JSON.stringify(response.error??response.result.exceptionDetails)));
      else resolve(response.result.result.value);
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
  });
  if(process.argv[2])await writeFile(process.argv[2],JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}finally{socket.close();}
