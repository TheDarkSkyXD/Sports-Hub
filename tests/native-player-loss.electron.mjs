import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {build} from 'esbuild';

const root=resolve('.'),directory=resolve('.desktop-runtime/black-screen/continuity');
await mkdir(directory,{recursive:true});
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=640x360:rate=24',
  '-t','30','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'fixture.mp4'),
],{windowsHide:true,timeout:30000});
await build({stdin:{contents:`
  import React,{useState} from 'react';
  import {createRoot} from 'react-dom/client';
  import {BrowserProviderPlayer} from './components/browser-provider-player';
  function Fixture(){
    const [playing,setPlaying]=useState(true);
    return <BrowserProviderPlayer gameId="continuity" focused={false} audible={false} volume={0} defaultQuality="auto"
      playing={playing} onPlayingChange={setPlaying} onAudibleChange={()=>{}} onVolumeChange={()=>{}}/>;
  }
  createRoot(document.getElementById('root')).render(<Fixture/>);
`,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},outfile:resolve(directory,'fixture.js'),logLevel:'silent'});
await writeFile(resolve(directory,'preload.cjs'),`const {contextBridge,ipcRenderer}=require('electron');
  contextBridge.exposeInMainWorld('sundayPlayer',{
    mount:value=>ipcRenderer.invoke('player-loss:mount',value),update:value=>ipcRenderer.invoke('player-loss:update',value),
    control:value=>ipcRenderer.invoke('player-loss:control',value),release:value=>ipcRenderer.invoke('player-loss:release',value),
    subscribe:listener=>{const wrapped=(_event,value)=>listener(value);ipcRenderer.on('sunday-player:state',wrapped);return()=>ipcRenderer.removeListener('sunday-player:state',wrapped);}
  });`);

async function verify(root,directory){
  const req=process.mainModule.require.bind(process.mainModule);
  const {BrowserWindow,WebContentsView,session,ipcMain}=req('electron');
  const fs=req('node:fs/promises'),{randomUUID}=req('node:crypto'),vm=req('node:vm');
  const {createRequire}=req('node:module');
  const loaded={exports:{}},file=root+'/desktop/isolated-player.cjs';
  vm.runInThisContext('(function(require,module,exports,__dirname){'+await fs.readFile(file,'utf8')+'\n})',
    {filename:file})(createRequire(file),loaded,loaded.exports,root+'/desktop');
  const {createIsolatedPlayers}=loaded.exports;
  const main=BrowserWindow.fromId(1);
  if(!main||main.webContents.isLoadingMainFrame())throw new Error('The shared room must be ready');
  const original={url:main.webContents.getURL(),contents:main.webContents.id};
  const own=session.fromPartition('loss-host-'+randomUUID(),{cache:false}),origin='http://127.0.0.1:9000';
  const views=[],partitions=[],states=[],evidence=[],commands=[];
  const sessionId=randomUUID(),gameId='continuity';
  const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2000,mediaAdvanceMs:2000,presentedFrames:48};
  const candidates=['original','alternative'].map(id=>({id,gameId,label:id,sourceIds:['livesportpro'],observedAt:Date.now(),availability:{kind:'playable',checkedAt:Date.now(),proof}}));
  let generation=0,candidateId='original',retryAt=null;
  const playback=()=>({session:{id:sessionId,gameId,candidateId,generation,state:'active',graceEndsAt:null},
    candidates,selected:candidates.find(value=>value.id===candidateId),canSwitch:true,selectableCandidateIds:['original','alternative'],
    display:retryAt===null?{kind:'playing'}:{kind:'checking',retryAt}});
  const media=await fs.readFile(directory+'/fixture.mp4');
  const factory=createIsolatedPlayers({authorizeTarget:async target=>target.sessionId===sessionId&&target.generation===generation,
    createSession(){const source=session.fromPartition('loss-source-'+randomUUID(),{cache:false});partitions.push(source);
      source.protocol.handle('https',request=>{
        if(new URL(request.url).pathname.startsWith('/embed/'))return new Response('<!doctype html><body style="margin:0;background:black"><div id="player"><video autoplay muted loop src="https://media-fixture.example/video.mp4" style="width:640px;height:360px"></video></div>',{headers:{'content-type':'text/html'}});
        return new Response(media,{headers:{'content-type':'video/mp4'}});
      });return source;},
    createView(preferences){const view=new WebContentsView({webPreferences:preferences});if(preferences.session!==own)views.push(view);return view;},
    createProxy:()=>({credentials:{username:'fixture',password:'fixture'},start:async()=>{},stop(){}}),
  });
  const styles=await fs.readFile(root+'/app/globals.css','utf8');
  own.protocol.handle('http',async request=>{
    const url=new URL(request.url);
    if(url.pathname==='/')return new Response('<!doctype html><title>Playback continuity check</title><style>'+styles+'</style><style>body{margin:0;background:#15171c}.provider-player,.provider-surface{position:absolute;inset:0;width:640px;height:360px}.provider-controls{display:none}</style><div id="root"></div><script src="/fixture.js"></script>',{headers:{'content-type':'text/html'}});
    if(url.pathname==='/fixture.js')return new Response(await fs.readFile(directory+'/fixture.js'),{headers:{'content-type':'text/javascript'}});
    if(url.pathname==='/api/playback'){
      if(request.method==='POST')return Response.json(playback());
      if(request.method==='DELETE')return Response.json({kind:'ok'});
      const body=await request.json();
      if(body.kind==='playback-evidence'){evidence.push(body);return Response.json({kind:'ok'});}
      commands.push(body);
      if(body.deferred){retryAt=Date.now()+500;return Response.json(playback());}
      if(retryAt!==null&&Date.now()>=retryAt){candidateId='alternative';generation++;retryAt=null;}
      return Response.json(playback());
    }
    if(url.pathname.endsWith('/presentation')){
      const capability=await factory.offer({target:{sessionId,gameId,candidateId,generation},
        player:{url:'https://embed.st/embed/basketball/game/'+(generation+1),referer:'https://ppv.st/events/game'}});
      return Response.json({kind:'isolated-embed',capability});
    }
    return new Response('',{status:404});
  });
  const host=new BrowserWindow({show:false,frame:false,width:640,height:360,webPreferences:{session:own,preload:directory+'/preload.cjs',sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  const send=host.webContents.send.bind(host.webContents);
  host.webContents.send=(channel,value)=>{if(channel==='sunday-player:state')states.push(value);send(channel,value);};
  factory.registerHost(host,origin,'viewing');
  for(const action of ['mount','update','control','release'])ipcMain.handle('player-loss:'+action,async(event,value)=>await factory[action](event,value)??{kind:'ready'});
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(predicate,ms,message)=>{const deadline=Date.now()+ms;while(Date.now()<deadline){if(await predicate())return;await wait(100);}throw new Error(message);};
  const sample=contents=>contents.executeJavaScript(`(()=>{const v=document.querySelector('video');return v?{time:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,paused:v.paused,width:v.videoWidth}:null})()`);
  try{
    await host.loadURL(origin+'/');host.showInactive();
    await until(()=>evidence.length>0,10000,'Original player did not produce advancing-video evidence');
    const first=views[0].webContents,before=await sample(first);
    await first.executeJavaScript('window.savedVideo=document.querySelector("video");window.savedVideo.remove()');
    await wait(1000);
    await first.executeJavaScript('document.querySelector("#player").append(window.savedVideo);delete window.savedVideo');
    await wait(1500);
    const transient=await sample(first);
    if(states.some(value=>value.kind==='failed'))throw new Error('A short player replacement must not interrupt playback');
    if(!transient||transient.time<=before.time||transient.frames<=before.frames)throw new Error('Restored video must continue advancing');
    await first.executeJavaScript('document.querySelector("video").remove()');
    const lostAt=Date.now();
    await wait(1000);
    const image=await first.capturePage(),bytes=image.toBitmap();let dark=0;
    for(let index=0;index<bytes.length;index+=4)if(bytes[index]<12&&bytes[index+1]<12&&bytes[index+2]<12)dark++;
    const black=dark/(bytes.length/4);
    await fs.writeFile(directory+'/lost.png',image.toPNG());
    await until(()=>evidence.some(value=>value.candidateId==='alternative'),22000,'The black native player did not automatically recover to advancing video');
    const recoveryMs=Date.now()-lostAt,recovered=views.at(-1).webContents;
    const recoveredBefore=await sample(recovered);await wait(1000);const recoveredAfter=await sample(recovered);
    await fs.writeFile(directory+'/recovered.png',(await recovered.capturePage()).toPNG());
    return{black,before,transient,recoveryMs,recoveredBefore,recoveredAfter,
      failed:states.filter(value=>value.kind==='failed').map(({kind,reason})=>({kind,reason})),
      evidence:evidence.map(({candidateId,generation,evidence})=>({candidateId,generation,proof:evidence})),
      deferrals:commands.filter(value=>value.deferred).map(({generation,deferred})=>({generation,deferred})),
      views:views.length,oldClosed:first.isDestroyed(),sharedIntact:!main.isDestroyed()&&main.webContents.id===original.contents&&main.webContents.getURL()===original.url};
  }finally{
    await factory.stop();host.destroy();own.protocol.unhandle('http');for(const source of partitions)source.protocol.unhandle('https');
    for(const action of ['mount','update','control','release'])ipcMain.removeHandler('player-loss:'+action);
  }
}
const [target]=await(await fetch('http://127.0.0.1:9331/json/list')).json();
assert.ok(target,'The shared Electron inspector must be available');
const socket=new WebSocket(target.webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolveResult,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Player continuity fixture timed out')),45000);
    socket.addEventListener('message',event=>{const reply=JSON.parse(event.data);if(reply.id!==1)return;clearTimeout(timer);if(reply.error||reply.result.exceptionDetails)reject(new Error(JSON.stringify(reply.error??reply.result.exceptionDetails)));else resolveResult(reply.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(root)},${JSON.stringify(directory)})`,awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(directory+'/result.json',JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
  assert.ok(result.black>0.99,'The test must reproduce the missing-video black screen');
  assert.deepEqual(result.failed,[{kind:'failed',reason:'upstream'}]);
  assert.deepEqual(result.evidence.map(value=>value.candidateId),['original','alternative']);
  assert.ok(result.recoveredAfter.time>result.recoveredBefore.time&&result.recoveredAfter.frames>result.recoveredBefore.frames);
  assert.ok(result.deferrals.length===1&&result.deferrals[0].deferred.reason==='upstream');
  assert.equal(result.views,2);assert.equal(result.oldClosed,true);assert.equal(result.sharedIntact,true);
}finally{socket.close();}
