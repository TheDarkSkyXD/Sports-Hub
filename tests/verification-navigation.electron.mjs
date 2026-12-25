import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {promisify} from 'node:util';

const root=resolve('.'),directory=resolve('.desktop-runtime/feed-fixes/navigation');
await mkdir(directory,{recursive:true});
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
  '-t','8','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'fixture.mp4'),
],{windowsHide:true,timeout:20000});

async function verify(root,directory,baseline){
  const require=process.mainModule.require.bind(process.mainModule);
  const {BrowserWindow,WebContentsView,session}=process.mainModule.require('electron');
  const {join}=require('node:path'),fs=require('node:fs/promises'),{randomUUID}=require('node:crypto');
  if(!BrowserWindow.getAllWindows().some(window=>/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL())))
    throw new Error('The shared Electron room must be running');
  const modulePath=join(root,'desktop','isolated-player.cjs');
  const localRequire=require('node:module').createRequire(modulePath);
  const source=await fs.readFile(baseline?join(root,'.desktop-runtime/feed-fixes/baseline/desktop__isolated-player.cjs'):modulePath,'utf8');
  const exports=require('node:vm').runInThisContext(`(function(require,module){${source};return module.exports;})`)(localRequire,{exports:{}});
  const media=await fs.readFile(join(directory,'fixture.mp4'));
  const own=session.fromPartition('verification-navigation-host-'+randomUUID(),{cache:false});
  own.protocol.handle('http',()=>new Response('<!doctype html><title>Verification navigation fixture</title>'));
  const host=new BrowserWindow({show:false,width:640,height:360,useContentSize:true,
    webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  const states=[],contents=[],players=[];
  const stalled=Promise.withResolvers();
  const send=host.webContents.send.bind(host.webContents);
  host.webContents.send=(channel,value)=>{if(channel==='sunday-player:state')states.push(value);send(channel,value);};
  let documentLoaded=false,mounting;
  const factory=exports.createIsolatedPlayers({authorizeTarget:async()=>true,
    createProxy:()=>({credentials:{username:'fixture',password:'fixture'},start:async()=>{},stop(){}}),
    createSession(){
      const player=session.fromPartition('verification-navigation-player-'+randomUUID(),{cache:false});
      players.push(player);
      player.protocol.handle('https',async request=>{
        const url=new URL(request.url);
        if(url.pathname==='/slow.js'){await stalled.promise;return new Response('',{headers:{'content-type':'application/javascript'}});}
        if(url.pathname==='/video.mp4'){
          const range=/^bytes=(\d+)-(\d*)$/.exec(request.headers.get('range')||'');
          const start=range?Number(range[1]):0,end=range?.[2]?Math.min(media.length-1,Number(range[2])):media.length-1;
          return new Response(media.subarray(start,end+1),{status:range?206:200,headers:{'content-type':'video/mp4',
            'accept-ranges':'bytes','content-length':String(end-start+1),...(range?{'content-range':`bytes ${start}-${end}/${media.length}`}:{})}});
        }
        return new Response('<!doctype html><body style="margin:0"><div id="player"><video muted autoplay loop style="width:640px;height:360px" src="/video.mp4"></video></div><script async src="/slow.js"></script>',
          {headers:{'content-type':'text/html'}});
      });
      return player;
    },
    createView(preferences){
      const view=new WebContentsView({webPreferences:preferences});contents.push(view.webContents);
      view.webContents.once('did-finish-load',()=>{documentLoaded=true;});return view;
    },
  });
  try{
    await host.loadURL('http://127.0.0.1:9000/');factory.registerHost(host,'http://127.0.0.1:9000','verification');
    const event={sender:host.webContents,senderFrame:host.webContents.mainFrame};
    const capability=await factory.offer({target:{sessionId:randomUUID(),candidateId:'navigation',gameId:'fixture',generation:0,purpose:'verification'},
      player:{url:'https://embed.st/embed/basketball/fixture/1',referer:'https://ppv.st/events/fixture'},deadline:Date.now()+30000});
    mounting=factory.mount(event,{capability});
    mounting.catch(()=>{});
    const deadline=Date.now()+10000;
    while(!contents.length&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,25));
    await factory.update(event,{capability,bounds:{x:0,y:0,width:640,height:360},visible:true,playing:true,audible:false,volume:0});
    while(!states.some(value=>value.kind==='decoded')&&Date.now()<deadline)await new Promise(resolve=>setTimeout(resolve,100));
    const video=contents[0]&&!contents[0].isDestroyed()?await contents[0].mainFrame.executeJavaScript(`(()=>{const video=document.querySelector('video');return video?{time:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,width:video.videoWidth}:null})()`):null;
    return {baseline,documentLoaded,video,states:states.map(({kind,reason,proof})=>({kind,...(reason?{reason}:{}),...(proof?{proof}:{})}))};
  }finally{
    stalled.resolve();await mounting?.catch(()=>{});await factory.stop();host.destroy();own.protocol.unhandle('http');
    for(const player of players)player.protocol.unhandle('https');
  }
}

const baseline=process.argv.includes('--baseline');
const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
assert.equal(targets.length,1,'The shared Electron main inspector must be available');
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Verification navigation fixture timed out')),25000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(root)},${JSON.stringify(directory)},${baseline})`,awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(resolve(directory,baseline?'before.json':'after.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
  assert.equal(result.documentLoaded,false,'The slow resource must keep navigation pending during the observation');
  assert.ok(result.video?.width>0&&result.video.frames>=48,'The fixture must decode advancing video');
  assert.equal(result.states.some(value=>value.kind==='decoded'),true,'Advancing video must be verified while the page is still loading');
}finally{socket.close();}
