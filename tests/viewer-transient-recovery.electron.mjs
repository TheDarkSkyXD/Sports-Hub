import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {build} from 'esbuild';

const root=resolve('.'),directory=resolve('.desktop-runtime/feed-fixes/viewer-transient-recovery');
const cases=['capacity','upstream','timeout','unverified','cancelled','connection-retry','connection-exhausted','fatal','capture-diagnostics','early-wake'];
const selected=process.argv.find(value=>value.startsWith('--case='))?.slice(7);
assert.ok(!selected||cases.includes(selected),'Unknown --case');
await mkdir(directory,{recursive:true});
await build({stdin:{contents:`
  import React,{useState} from 'react';
  import {createRoot} from 'react-dom/client';
  import {BrowserProviderPlayer} from './components/browser-provider-player';
  function Fixture(){
    const [playing,setPlaying]=useState(true),[audible,setAudible]=useState(false),[volume,setVolume]=useState(50);
    return <BrowserProviderPlayer gameId="nba-viewer-fixture" focused={false} audible={audible} volume={volume}
      defaultQuality="auto" playing={playing} onPlayingChange={setPlaying} onAudibleChange={setAudible} onVolumeChange={setVolume}/>;
  }
  createRoot(document.getElementById('root')).render(<Fixture/>);
`,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},outfile:resolve(directory,'fixture.js'),logLevel:'silent',
  plugins:[{name:'retain-real-player-callbacks',setup(plugin){
    plugin.onResolve({filter:/^\.\/managed-player$/},args=>args.importer===resolve(root,'components/browser-provider-player.tsx')?
      {path:'managed-player-callbacks',namespace:'viewer-fixture'}:undefined);
    plugin.onLoad({filter:/.*/,namespace:'viewer-fixture'},()=>({loader:'tsx',resolveDir:root,contents:`
      import React from 'react';
      import {ManagedPlayer as ActualManagedPlayer} from ${JSON.stringify(resolve(root,'components/managed-player.tsx'))};
      export function ManagedPlayer(props){
        window.fixturePlayers??=[];
        if(!window.fixturePlayers.some(value=>value.feed.url===props.feed.url))window.fixturePlayers.push(props);
        return <ActualManagedPlayer {...props}/>;
      }
    `}));
  }}]});
await writeFile(resolve(directory,'preload.cjs'),`const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('sundayPlayer',{
  mount:value=>ipcRenderer.invoke('viewer-transient:mount',value),
  update:value=>ipcRenderer.invoke('viewer-transient:update',value),
  release:value=>ipcRenderer.invoke('viewer-transient:release',value),
  subscribe:listener=>{const wrapped=(_event,value)=>listener(value);ipcRenderer.on('sunday-player:state',wrapped);return()=>ipcRenderer.removeListener('sunday-player:state',wrapped);}
});`);
if(process.argv.includes('--bundle-only')){
  console.log('Viewer transient recovery bundle validated. Electron was not contacted.');
  process.exit(0);
}
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
  '-t','8','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'fixture.mp4'),
],{windowsHide:true,timeout:20000});

async function verify(directory,kinds){
  const require=process.mainModule.require.bind(process.mainModule);
  const {BrowserWindow,session,ipcMain}=process.mainModule.require('electron');
  const fs=require('node:fs/promises'),{join}=require('node:path'),{randomUUID}=require('node:crypto');
  const media=await fs.readFile(join(directory,'fixture.mp4'));
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const results={};
  for(const kind of kinds){
    const own=session.fromPartition('viewer-transient-'+randomUUID()),origin='http://127.0.0.1:9000';
    const sessionId=randomUUID(),capability=randomUUID(),checkedAt=Date.now()-60000;
    const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50};
    const commands=[],evidence=[],presentations=[],bridge=[],recoveryLabels=[];
    const candidates=['original','alternative'].map(id=>({id,gameId:'nba-viewer-fixture',label:id,sourceIds:['streameast'],
      observedAt:checkedAt,availability:{kind:'playable',checkedAt,proof}}));
    let generation=0,candidateId='original',pending=null,earlyHeartbeat=false,staleSent=false,repeatedWait=false,retryDeadline=null,retryGrantedAt=null;
    let canSwitch=true,selectableCandidateIds=['original','alternative'];
    const playback=()=>({session:{id:sessionId,gameId:'nba-viewer-fixture',candidateId,generation,state:'active',graceEndsAt:null},
      candidates,canSwitch,selected:candidates.find(candidate=>candidate.id===candidateId)??null,
      selectableCandidateIds,display:{kind:'playing'}});
    const busy=()=>Response.json({error:'Checking the next available stream.',retryAfter:pending,
      disposition:{kind:'wait',retryAt:pending}},{status:503});
    own.protocol.handle('http',async request=>{
      const url=new URL(request.url);
      if(url.pathname==='/')return new Response(`<!doctype html><style>
        body{margin:0;background:#181a20;color:white}.provider-player,.provider-surface,.native-player,.isolated-player-slot{position:relative;width:760px;height:420px}
        video{width:100%;height:100%}.player-message{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:12px}
        </style><div id="root"></div><script src="/fixture.js"></script>`,{headers:{'content-type':'text/html'}});
      if(url.pathname==='/fixture.js')return new Response(await fs.readFile(join(directory,'fixture.js')),{headers:{'content-type':'text/javascript'}});
      if(url.pathname==='/fixture-health')return Response.json({candidates});
      if(url.pathname==='/api/playback'&&request.method==='POST')return Response.json(playback());
      if(url.pathname==='/api/playback'&&request.method==='DELETE')return Response.json({kind:'ok'});
      if(url.pathname==='/api/playback'&&request.method==='PATCH'){
        const body=await request.json();
        if(body.kind==='playback-evidence'){evidence.push(body);return Response.json({kind:'ok'});}
        commands.push({at:Date.now(),body});
        if(body.failure){
          candidates[0].availability={kind:'unavailable',reason:'playback',checkedAt:Date.now(),retryAt:Date.now()+300000};
          if(kind!=='fatal')return Response.json({error:'Temporary outcomes must use deferred retry.',disposition:{kind:'reject'}},{status:422});
          canSwitch=false;selectableCandidateIds=['alternative'];
          generation++;candidateId='alternative';return Response.json(playback());
        }
        if(body.retry&&body.deferred){pending=Date.now()+500;retryDeadline=pending;return busy();}
        if(pending!==null){
          if(kind==='early-wake'&&!repeatedWait){repeatedWait=true;return busy();}
          if(Date.now()<pending){earlyHeartbeat=true;return busy();}
          retryGrantedAt=Date.now();pending=null;generation++;return Response.json(playback());
        }
        return Response.json(playback());
      }
      if(url.pathname.endsWith('/presentation')){
        presentations.push({at:Date.now(),url:request.url});
        if(generation>0||kind==='connection-retry'&&presentations.length>1)
          return Response.json({kind:'progressive',url:'/api/stream/media/'+'a'.repeat(48)});
        if(kind==='capacity'||kind==='upstream')return Response.json({kind:'isolated-embed',capability});
        if(kind==='fatal')return Response.json({outcome:{kind:'unavailable',reason:'invalid-media',phase:'decode'}},{status:422});
        if(kind==='connection-retry')return new Response('',{status:503,headers:{'retry-after':'2'}});
        const reason=kind==='connection-exhausted'?'capacity':kind==='capture-diagnostics'?'byte-budget':kind==='early-wake'?'timeout':kind;
        return Response.json({outcome:{kind:'deferred',reason,phase:kind==='capture-diagnostics'?'capture':'resolution',retryAfterMs:90000,
          ...(kind==='capture-diagnostics'?{timings:{captureMs:16248}}:{})}},{status:503});
      }
      if(url.pathname==='/api/stream/media/'+'a'.repeat(48)){
        const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range')||'');
        const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(media.length-1,Number(range[2])):media.length-1;
        return new Response(media.subarray(start,end+1),{status:range?206:200,headers:{'content-type':'video/mp4',
          'accept-ranges':'bytes','content-length':String(end-start+1),...(range?{'content-range':`bytes ${start}-${end}/${media.length}`}:{})}});
      }
      return new Response('',{status:404});
    });
    const host=new BrowserWindow({show:false,width:800,height:500,webPreferences:{session:own,preload:join(directory,'preload.cjs'),
      sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}});
    const handlers={
      mount:async(event,value)=>{
        bridge.push({action:'mount',value});
        if(value.capability!==capability)throw new Error('Unexpected fixture capability');
        if(kind==='capacity')return {kind:'capacity'};
        setTimeout(()=>{if(!event.sender.isDestroyed())event.sender.send('sunday-player:state',{capability,kind:'failed',reason:'upstream'});},50);
        return {kind:'ready'};
      },
      update:async(_event,value)=>{bridge.push({action:'update',value});return {kind:'ready'};},
      release:async(_event,value)=>{bridge.push({action:'release',value});return {kind:'ready'};},
    };
    for(const [action,handler] of Object.entries(handlers))ipcMain.handle('viewer-transient:'+action,(event,value)=>{
      if(event.sender!==host.webContents)throw new Error('Wrong fixture IPC sender');
      return handler(event,value);
    });
    try{
      await host.loadURL(origin+'/');host.showInactive();
      const deadline=Date.now()+8500;
      while(Date.now()<deadline&&!evidence.length){
        if(pending!==null)recoveryLabels.push(await host.webContents.executeJavaScript(`({label:document.querySelector('.player-message strong')?.textContent,manual:[...document.querySelectorAll('.player-message button')].some(button=>button.textContent.includes('Try again'))})`));
        if(generation>0&&!staleSent&&await host.webContents.executeJavaScript(`window.fixturePlayers?.some(value=>new URL(value.feed.url,location.href).searchParams.get('generation')==='1')`)){
          staleSent=true;
          host.webContents.send('sunday-player:state',{capability,kind:'failed',reason:'upstream'});
          await host.webContents.executeJavaScript(`(()=>{
            const previous=window.fixturePlayers.find(value=>new URL(value.feed.url,location.href).searchParams.get('generation')==='0');
            previous.onDeferred(previous.feed.url,'upstream',{phase:'decode',retryAfterMs:30000});
            previous.onFatal(previous.feed.url,'invalid-media','decode');
          })()`);
        }
        if(kind==='cancelled'&&presentations.length){await wait(350);break;}
        if(commands.some(value=>value.body.failure)&&kind!=='fatal')break;
        await wait(50);
      }
      await wait(250);
      const health=await host.webContents.executeJavaScript(`fetch('/fixture-health').then(response=>response.json())`);
      results[kind]={commands,evidence,presentations,bridge,generation,candidateId,earlyHeartbeat,retryDeadline,retryGrantedAt,staleSent,recoveryLabels,health,checkedAt,
        player:await host.webContents.executeJavaScript(`(()=>{const video=document.querySelector('video');return {advancing:!!video&&!video.paused&&video.currentTime>0,frames:video?.getVideoPlaybackQuality().totalVideoFrames??0,label:document.querySelector('.player-message strong')?.textContent??null};})()`)};
    }catch(error){results[kind]={failure:error.message,commands,evidence,presentations,bridge};}
    finally{
      host.destroy();
      for(const action of Object.keys(handlers))ipcMain.removeHandler('viewer-transient:'+action);
      own.protocol.unhandle('http');
    }
  }
  return results;
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
assert.equal(targets.length,1,'The app owner must restart the existing app with main inspector 9331 before runtime verification');
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Viewer transient fixture timed out')),100000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(directory)},${JSON.stringify(selected?[selected]:cases)})`,awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(resolve(directory,selected?selected+'.json':'results.json'),JSON.stringify(result,null,2)+'\n');
  const failures=[];
  for(const [kind,value] of Object.entries(result)){
    try{
      assert.equal(value.failure,undefined,value.failure);
      const changes=value.commands.filter(value=>value.body.retry||value.body.failure||value.body.candidateId);
      if(kind==='cancelled'){
        assert.equal(value.presentations.length,1,'Cancellation must actually reach the player');
        assert.deepEqual(changes,[],'Cancelled attempts must not change the session');
        assert.equal(value.health.candidates[0].availability.kind,'playable');
        continue;
      }
      if(kind==='connection-retry'){
        assert.equal(value.presentations.length,2,'The player must retry the transient connection inside startup');
        assert.equal(new Set(value.presentations.map(value=>value.url)).size,1);
        assert.deepEqual(changes,[],'Local connection recovery must not rotate or recreate the session');
        assert.equal(value.generation,0);
      }else if(kind==='fatal'){
        assert.equal(changes.length,1);assert.equal(changes[0].body.failure,true);
        assert.equal(changes[0].body.retry,false);assert.equal(value.candidateId,'alternative');
        assert.equal(value.health.candidates[0].availability.kind,'unavailable');
      }else{
        const expectedReason=kind==='connection-exhausted'?'capacity':kind==='capture-diagnostics'?'byte-budget':kind==='early-wake'?'timeout':kind;
        const details=kind==='capacity'?{phase:'activation',retryAfterMs:2000}:
          kind==='upstream'?{phase:'decode',retryAfterMs:30000}:{phase:kind==='capture-diagnostics'?'capture':'resolution',retryAfterMs:90000};
        assert.equal(changes.length,1,'Each temporary attempt must send exactly one deferred retry');
        assert.deepEqual(changes[0].body,{kind:'session',sessionId:value.evidence[0]?.sessionId??changes[0].body.sessionId,generation:0,
          failure:false,retry:true,deferred:{reason:expectedReason,...details}},'Temporary outcomes must preserve their reason and context in the session command');
        assert.equal(value.generation,1,'A heartbeat after retryAfter must receive the replacement generation');
        assert.equal(value.candidateId,'original','The fixture server retries the same feed, including capacity');
        assert.ok(value.commands.some(value=>!value.body.retry&&!value.body.failure&&value.body.generation===0),'503 recovery must send a heartbeat');
        assert.ok(value.retryGrantedAt>=value.retryDeadline,'Recovery must respect the authoritative server deadline');
        assert.ok(value.commands.filter(value=>!value.body.retry&&!value.body.failure).length<=3,'Repeated wait replies must not cause a heartbeat loop');
        assert.ok(value.recoveryLabels.some(value=>value.label==='Reconnecting'&&!value.manual),'Recovery must remain automatic');
        assert.equal(value.staleSent,true,'Old native state and renderer callbacks must be delivered after replacement');
        assert.equal(value.health.candidates[0].availability.kind,'playable','Temporary viewer trouble must preserve feed health');
        assert.equal(value.health.candidates[0].availability.checkedAt,value.checkedAt,'Viewer retry must not refresh or erase existing proof');
      }
      assert.equal(value.evidence.length,1,'The recovered real media must emit one playback proof');
      assert.equal(value.evidence[0].generation,value.generation);
      assert.equal(value.evidence[0].candidateId,value.candidateId);
      assert.equal(value.evidence[0].evidence.kind,'advancing-video');
      assert.ok(value.evidence[0].evidence.mediaAdvanceMs>=2000);
      assert.ok(value.evidence[0].evidence.presentedFrames>=3);
      assert.equal(value.player.advancing,true);assert.ok(value.player.frames>=3);
      assert.notEqual(value.player.label,'Connection delayed');
    }catch(error){failures.push(kind+': '+error.message);}
  }
  console.log(JSON.stringify({cases:Object.keys(result),failures}));
  assert.deepEqual(failures,[]);
}finally{socket.close();}
