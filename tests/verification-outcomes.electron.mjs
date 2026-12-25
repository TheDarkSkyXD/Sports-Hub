import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {build} from 'esbuild';

const root=resolve('.'),directory=resolve('.desktop-runtime/feed-fixes/viewer-verification-outcomes');
const cases=['game-timeout','game-paused','game-invalid','game-success','isolated-timeout','isolated-upstream','isolated-fatal','pending-layout'];
const selected=process.argv.find(value=>value.startsWith('--case='))?.slice(7);
assert.ok(!selected||cases.includes(selected),'Unknown --case');
await mkdir(directory,{recursive:true});
await build({stdin:{contents:`
  import React,{useState} from 'react';
  import {createRoot} from 'react-dom/client';
  import {GamePlayer} from './components/game-player';
  import {ManagedPlayer} from './components/managed-player';
  const kind=location.pathname.slice(1);
  const timeout=window.setTimeout.bind(window),interval=window.setInterval.bind(window);
  window.setTimeout=(callback,delay,...args)=>timeout(callback,kind==='isolated-timeout'&&delay>=50000?250:delay,...args);
  window.setInterval=(callback,delay,...args)=>interval(callback,kind.startsWith('game-')&&kind!=='game-success'&&delay===2000?100:delay,...args);
  window.fixtureOutcomes=[];
  function Fixture(){
    const [playing,setPlaying]=useState(kind!=='game-paused');
    window.fixtureResume=()=>setPlaying(true);
    const common={purpose:'verification',focused:false,audible:false,volume:0,defaultQuality:'auto',playing,
      onPlayingChange:setPlaying,onAudibleChange:()=>{},onVolumeChange:()=>{},
      onFatal:(url,reason,phase)=>window.fixtureOutcomes.push({kind:'unavailable',url,reason,phase}),
      onDeferred:(url,reason,details)=>window.fixtureOutcomes.push({kind:'deferred',url,reason,...details}),
      onDecoded:(url,proof,timings)=>window.fixtureOutcomes.push({kind:'playable',url,proof,timings})};
    return kind.startsWith('game-')?
      <GamePlayer {...common} startupTimeoutMs={kind==='game-success'?15000:150} format="progressive" feed={{url:'/media/'+kind,label:kind}}/>:
      <ManagedPlayer {...common} feed={{url:'/api/stream/nba-verifier/index.m3u8?session=00000000-0000-4000-8000-000000000001&candidate='+kind+'&generation=0',label:kind}}/>;
  }
  createRoot(document.getElementById('root')).render(<Fixture/>);
`,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},outfile:resolve(directory,'fixture.js'),logLevel:'silent'});
await writeFile(resolve(directory,'preload.cjs'),`const {contextBridge,ipcRenderer}=require('electron');
contextBridge.exposeInMainWorld('sundayPlayer',{
  mount:value=>ipcRenderer.invoke('viewer-verification:mount',value),
  update:value=>ipcRenderer.invoke('viewer-verification:update',value),
  release:value=>ipcRenderer.invoke('viewer-verification:release',value),
  subscribe:listener=>{const wrapped=(_event,value)=>listener(value);ipcRenderer.on('sunday-player:state',wrapped);return()=>ipcRenderer.removeListener('sunday-player:state',wrapped);}
});`);
if(process.argv.includes('--bundle-only')){
  console.log('Verification outcomes bundle validated. Electron was not contacted.');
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
  const media=await fs.readFile(join(directory,'fixture.mp4')),results={};
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  for(const kind of kinds){
    const own=session.fromPartition('viewer-verification-'+randomUUID()),origin='http://127.0.0.1:9000',capability=randomUUID();
    const bridge=[],requests=[],streams=new Set();
    let mountSettled=false,resolveMount;
    own.protocol.handle('http',async request=>{
      const url=new URL(request.url);requests.push(url.pathname);
      if(url.pathname==='/'+kind)return new Response(`<!doctype html><style>
        body{margin:0;background:#181a20;color:white}main{margin:20px;width:640px;height:360px}
        .native-player,.isolated-player-slot{position:relative;width:100%;height:100%}video{width:100%;height:100%}
        .player-message{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:12px;pointer-events:none}
        </style><main id="root"></main><script src="/fixture.js"></script>`,{headers:{'content-type':'text/html'}});
      if(url.pathname==='/fixture.js')return new Response(await fs.readFile(join(directory,'fixture.js')),{headers:{'content-type':'text/javascript'}});
      if(url.pathname.endsWith('/presentation'))return Response.json({kind:'isolated-embed',capability});
      if(url.pathname==='/media/game-invalid')return new Response('This is not a media file.',{headers:{'content-type':'video/mp4'}});
      if(url.pathname==='/media/game-success'){
        const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range')||'');
        const start=range?Number(range[1]):0,end=range&&range[2]?Math.min(media.length-1,Number(range[2])):media.length-1;
        return new Response(media.subarray(start,end+1),{status:range?206:200,headers:{'content-type':'video/mp4','accept-ranges':'bytes',
          'content-length':String(end-start+1),...(range?{'content-range':`bytes ${start}-${end}/${media.length}`}:{})}});
      }
      if(url.pathname.startsWith('/media/'))return new Response(new ReadableStream({
        start(controller){streams.add(controller);},cancel(){},
      }),{headers:{'content-type':'video/mp4'}});
      return new Response('',{status:404});
    });
    const host=new BrowserWindow({show:false,width:800,height:500,webPreferences:{session:own,preload:join(directory,'preload.cjs'),
      sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}});
    const emit=state=>{if(!host.isDestroyed())host.webContents.send('sunday-player:state',{capability,...state});};
    const handlers={
      mount:async(_event,value)=>{
        bridge.push({action:'mount',value,mountSettled});
        if(value.capability!==capability)throw new Error('Unexpected fixture capability');
        if(kind==='pending-layout')await new Promise(resolve=>{resolveMount=resolve;});
        mountSettled=true;
        if(kind==='isolated-upstream'||kind==='isolated-fatal')setTimeout(()=>emit({kind:'failed',reason:kind==='isolated-upstream'?'upstream':'playback'}),50);
        return {kind:'ready'};
      },
      update:async(_event,value)=>{bridge.push({action:'update',value,mountSettled});return {kind:'ready'};},
      release:async(_event,value)=>{bridge.push({action:'release',value,mountSettled});return {kind:'ready'};},
    };
    for(const [action,handler] of Object.entries(handlers))ipcMain.handle('viewer-verification:'+action,(event,value)=>{
      if(event.sender!==host.webContents)throw new Error('Wrong fixture IPC sender');
      return handler(event,value);
    });
    const outcomes=()=>host.webContents.executeJavaScript('window.fixtureOutcomes??[]');
    const until=async(predicate,message,timeout=6000)=>{
      const deadline=Date.now()+timeout;
      while(Date.now()<deadline){if(await predicate())return;await wait(25);}
      throw new Error(message);
    };
    try{
      await host.loadURL(origin+'/'+kind);host.showInactive();
      let beforeResume=null,pendingLayout=null;
      if(kind==='pending-layout'){
        await until(()=>bridge.some(value=>value.action==='mount'),'The actual ManagedPlayer did not call mount');
        await wait(200);
        const initial=bridge.filter(value=>value.action==='update'&&!value.mountSettled);
        await host.webContents.executeJavaScript(`document.querySelector('main').style.width='520px'`);
        await wait(250);
        pendingLayout={initial,afterResize:bridge.filter(value=>value.action==='update'&&!value.mountSettled)};
        resolveMount();await wait(100);
      }else{
        if(kind==='game-paused'){
          await until(()=>host.webContents.executeJavaScript(`!!document.querySelector('video')`),'Paused GamePlayer was not mounted');
          await wait(400);beforeResume=await outcomes();
          await host.webContents.executeJavaScript('window.fixtureResume()');
        }
        await until(async()=>(await outcomes()).length>0,'No terminal player outcome was reported',kind==='game-success'?10000:6000);
        if(kind.startsWith('isolated-')){
          emit({kind:'decoded',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50}});
          emit({kind:'failed',reason:'playback'});
        }
        await wait(350);
      }
      results[kind]={outcomes:await outcomes(),beforeResume,pendingLayout,bridge,requests,
        media:await host.webContents.executeJavaScript(`(()=>{const v=document.querySelector('video');return v?{time:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,error:v.error?.code??null}:null})()`)};
    }catch(error){results[kind]={failure:error.message,outcomes:await outcomes(),bridge,requests};}
    finally{
      resolveMount?.();host.destroy();
      for(const controller of streams){try{controller.close();}catch{}}
      for(const action of Object.keys(handlers))ipcMain.removeHandler('viewer-verification:'+action);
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
    const timer=setTimeout(()=>reject(new Error('Verification outcomes fixture timed out')),65000);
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
      if(kind==='pending-layout'){
        assert.equal(value.bridge[0].action,'update','Initial native layout must arrive before mount starts navigation');
        assert.ok(value.pendingLayout.initial.some(value=>value.value.visible&&value.value.bounds.width===640&&value.value.bounds.height===360),
          'Native ownership checks need visible initial bounds before mount settles');
        assert.ok(value.pendingLayout.afterResize.some(value=>value.value.visible&&value.value.bounds.width===520),
          'Bounds changes must continue reaching native while mount navigation is pending');
        assert.deepEqual(value.outcomes,[]);
        continue;
      }
      assert.equal(value.outcomes.length,1,'An attempt must settle once and reject late callbacks');
      const outcome=value.outcomes[0];
      if(kind==='game-success'){
        assert.equal(outcome.kind,'playable');assert.equal(outcome.proof.kind,'advancing-video');
        assert.ok(outcome.proof.mediaAdvanceMs>=2000);assert.ok(outcome.proof.presentedFrames>=3);
        assert.ok(value.media.time>=2);assert.ok(value.media.frames>=3);assert.equal(value.media.error,null);
      }else if(kind==='game-invalid'){
        assert.equal(outcome.kind,'unavailable','Invalid media must remain a fatal result');
        assert.ok(['invalid-media','unsupported'].includes(outcome.reason));assert.equal(outcome.phase,'decode');
        assert.ok(value.media.error===3||value.media.error===4,'The real decoder must reject the invalid payload');
      }else if(kind==='isolated-fatal'){
        assert.deepEqual(outcome,{kind:'unavailable',url:'/api/stream/nba-verifier/index.m3u8?session=00000000-0000-4000-8000-000000000001&candidate=isolated-fatal&generation=0',reason:'playback',phase:'decode'});
      }else{
        assert.equal(outcome.kind,'deferred','Startup exhaustion must defer verification, never mark a feed unavailable');
        assert.equal(outcome.reason,kind==='isolated-upstream'?'upstream':'timeout');
        assert.equal(outcome.phase,'decode');
        if(outcome.retryAfterMs!==undefined)assert.ok(outcome.retryAfterMs>=2000&&outcome.retryAfterMs<=300000);
        if(kind==='game-paused')assert.deepEqual(value.beforeResume,[],'An explicit pause must not consume the startup budget');
      }
      if(kind.startsWith('isolated-'))assert.equal(value.bridge.filter(value=>value.action==='release').length,1,'Terminal native attempts must release exactly once');
      if(kind.startsWith('game-'))assert.ok(value.requests.includes('/media/'+kind),'The actual GamePlayer must load the media endpoint');
    }catch(error){failures.push(kind+': '+error.message);}
  }
  console.log(JSON.stringify({cases:Object.keys(result),failures}));
  assert.deepEqual(failures,[]);
}finally{socket.close();}
