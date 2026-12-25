import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {copyFile,mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {build} from 'esbuild';

const root=resolve('.'),directory=resolve('.desktop-runtime/feed-startup');
const compare=process.argv.includes('--compare');
await mkdir(directory,{recursive:true});
if(process.argv.includes('--save-baseline'))await copyFile('desktop/sportsurge-observer.cjs',resolve(directory,'baseline-observer.cjs'));
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
  '-t','12','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'fixture.mp4'),
],{windowsHide:true,timeout:20000});
await build({stdin:{contents:"export {observedPublicPage} from './lib/playback/providers/public-page.ts';",resolveDir:root},
  outfile:resolve(directory,'public-page.cjs'),platform:'node',target:'node24',format:'cjs',bundle:true,packages:'external'});

async function verify(root,compare){
  const require=process.mainModule.require.bind(process.mainModule);
  const electron=process.mainModule.require('electron');
  const {BrowserWindow,WebContentsView,session}=electron;
  const {join}=require('node:path'),{readFile,writeFile}=require('node:fs/promises');
  const {createRequire}=require('node:module'),{runInThisContext}=require('node:vm');
  const directory=join(root,'.desktop-runtime/feed-startup');
  const shared=BrowserWindow.getAllWindows().filter(window=>!window.isDestroyed()&&
    /^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL()));
  if(!shared.length)throw new Error('The shared Electron app must already be ready');
  const originalEnvironment={origin:process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN,token:process.env.SUNDAY_ROOM_CONTROL_TOKEN};
  const {observedPublicPage}=require(join(directory,'public-page.cjs'));
  const entry='https://embed.st/embed/basketball/game/1',media='https://media-fixture.example/video.bin';
  const bytes=await readFile(join(directory,'fixture.mp4'));
  const runs=[];
  const variants=compare?Array.from({length:10},(_,index)=>index%2?'current':'baseline'):['current'];
  try{
    for(const variant of variants){
      const sessions=[],windows=[],states=[];let sourceRequests=0,playback,players,host,observer;
      const sourceFile=join(root,'desktop/sportsurge-observer.cjs');
      const source=await readFile(variant==='baseline'?join(directory,'baseline-observer.cjs'):sourceFile,'utf8');
      const localRequire=createRequire(sourceFile),token=require('node:crypto').randomUUID();
      const fixtureResponse=request=>{
        sourceRequests++;
        return request.url===entry?new Response(`<!doctype html><body style="margin:0"><div id="player"><video autoplay muted loop style="width:640px;height:360px"></video></div><script>
          fetch(${JSON.stringify(media)}).then(r=>r.arrayBuffer()).then(bytes=>{const video=document.querySelector('video');video.src=URL.createObjectURL(new Blob([bytes],{type:'video/mp4'}));video.play().catch(()=>{});});
          </script>`,{headers:{'content-type':'text/html'}}):
          new Response(bytes,{headers:{'content-type':'application/octet-stream','access-control-allow-origin':'*'}});
      };
      const ownSessions={fromPartition(partition,options){
        const own=session.fromPartition(partition,options);sessions.push({own,scheme:'https'});
        own.protocol.handle('https',fixtureResponse);return own;
      }};
      class PrivateWindow extends BrowserWindow{constructor(options){super(options);windows.push(this);}}
      const createObserver=runInThisContext(`(function(require,module){${source}\nreturn createSportsurgeObserver;})`,{filename:sourceFile})(
        name=>name==='electron'?{...electron,BrowserWindow:PrivateWindow,session:ownSessions}:localRequire(name),{exports:{}});
      try{
        observer=createObserver({controlToken:token,resolveAddress:async()=>({address:'93.184.216.34',family:4})});
        const observerOrigin=await observer.start();
        process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=observerOrigin;process.env.SUNDAY_ROOM_CONTROL_TOKEN=token;
        const started=performance.now();
        playback=await observedPublicPage(new URL(entry),new AbortController().signal,'playback');
        const resolutionMs=performance.now()-started;
        if(!playback?.player)throw new Error('The production provider must return the owned browser player');
        const own=session.fromPartition(`startup-host-${token}`,{cache:false});sessions.push({own,scheme:'http'});
        own.protocol.handle('http',()=>new Response('<!doctype html><title>Private startup fixture</title>',{headers:{'content-type':'text/html'}}));
        host=new PrivateWindow({show:false,width:800,height:600,webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
        await host.loadURL('http://127.0.0.1:9000/');
        const send=host.webContents.send.bind(host.webContents);
        host.webContents.send=(channel,value)=>{if(channel==='sunday-player:state')states.push(value);send(channel,value);};
        const {createIsolatedPlayers}=require(join(root,'desktop/isolated-player.cjs'));
        players=createIsolatedPlayers({authorizeTarget:async()=>true,createSession:()=>ownSessions.fromPartition(`startup-player-${token}`,{cache:false}),
          createView:webPreferences=>new WebContentsView({webPreferences})});
        players.registerHost(host,'http://127.0.0.1:9000','viewing');
        const capability=await players.offer({target:{sessionId:token,generation:0,gameId:'startup',candidateId:'one'},player:playback.player});
        const event={sender:host.webContents,senderFrame:host.webContents.mainFrame};
        await players.update(event,{capability,bounds:{x:0,y:0,width:640,height:360},visible:true,playing:true,audible:false,volume:0,focused:false});
        await players.mount(event,{capability});
        const deadline=performance.now()+12000;
        while(!states.some(state=>state.kind==='decoded')&&performance.now()<deadline)await new Promise(accept=>setTimeout(accept,50));
        const decoded=states.find(state=>state.kind==='decoded');
        if(!decoded)throw new Error('No advancing decoded video was reported');
        runs.push({variant,resolutionMs:Math.round(resolutionMs),totalMs:Math.round(performance.now()-started),
          mediaAdvanceMs:decoded.proof.mediaAdvanceMs,presentedFrames:decoded.proof.presentedFrames,sourceRequests,
          failures:states.filter(state=>state.kind==='failed').length});
        await writeFile(join(directory,'progress.json'),JSON.stringify(runs,null,2));
      }finally{
        playback?.close();await players?.stop();await observer?.stop();
        for(const window of windows)if(!window.isDestroyed())window.destroy();
        for(const {own,scheme} of sessions){own.protocol.unhandle(scheme);await own.closeAllConnections();await own.clearStorageData();}
      }
    }
    return {runs,sharedIntact:shared.every(window=>!window.isDestroyed())};
  }finally{
    for(const [key,value] of Object.entries({SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN:originalEnvironment.origin,SUNDAY_ROOM_CONTROL_TOKEN:originalEnvironment.token}))
      if(value===undefined)delete process.env[key];else process.env[key]=value;
  }
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
let result;
try{
  await new Promise((accept,reject)=>{socket.addEventListener('open',accept,{once:true});socket.addEventListener('error',reject,{once:true});});
  result=await new Promise((accept,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Feed startup Electron fixture timed out')),compare?240000:45000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else accept(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(root)},${compare})`,awaitPromise:true,returnByValue:true}}));
  });
}finally{socket.close();}
await writeFile(resolve(directory,compare?'comparison.json':'result.json'),JSON.stringify(result,null,2));
assert.equal(result.sharedIntact,true);
for(const run of result.runs){
  assert.ok(run.presentedFrames>=3);assert.ok(run.mediaAdvanceMs>=2000);assert.equal(run.sourceRequests,4);assert.equal(run.failures,0);
  if(run.variant==='current')assert.ok(run.resolutionMs<5000,`Owned player resolution waited ${run.resolutionMs}ms`);
}
console.log(JSON.stringify(result));
