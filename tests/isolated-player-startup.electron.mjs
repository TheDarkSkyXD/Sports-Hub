import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir, writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {promisify} from 'node:util';

const directory=resolve('.desktop-runtime/player-loop-fix/white-startup');
await mkdir(directory,{recursive:true});
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
  '-t','15','-c:v','libx264','-preset','ultrafast','-movflags','+faststart',resolve(directory,'video.mp4'),
],{windowsHide:true,timeout:20000});

async function verify(root,directory){
  const require=process.mainModule.require.bind(process.mainModule);
  const {BrowserWindow,WebContentsView,session,desktopCapturer}=process.mainModule.require('electron');
  const fs=require('node:fs/promises'),{randomUUID}=require('node:crypto');
  const loader=require('node:module').createRequire(root+'/desktop/main.cjs');
  const modulePath=loader.resolve(root+'/desktop/isolated-player.cjs'),cached=loader.cache[modulePath];
  delete loader.cache[modulePath];
  const {createIsolatedPlayers}=require(modulePath);
  if(cached)loader.cache[modulePath]=cached;else delete loader.cache[modulePath];
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const gate=Promise.withResolvers(),navigationGate=Promise.withResolvers(),navigationStarted=Promise.withResolvers(),states=[],views=[],loadingViews=[],loadingLayers=[],requests=[],sessions=[];
  let holdNavigation=false,started=false;
  const own=session.fromPartition('white-host-'+randomUUID());
  own.protocol.handle('http',()=>new Response('<!doctype html><title>Player startup verification</title><style>html,body{margin:0;width:100%;height:100%;background:#15171c;color:white;display:grid;place-items:center;font:24px sans-serif}</style><body>Connecting to your feed...</body>',{headers:{'content-type':'text/html'}}));
  const host=new BrowserWindow({show:false,frame:false,width:640,height:360,alwaysOnTop:true,webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  const send=host.webContents.send.bind(host.webContents);
  host.webContents.send=(channel,value)=>{if(channel==='sunday-player:state')states.push(value);send(channel,value);};
  const factory=createIsolatedPlayers({
    authorizeTarget:async()=>true,
    createSession(){
      const source=session.fromPartition('white-source-'+randomUUID(),{cache:false});sessions.push(source);
      source.protocol.handle('https',async request=>{
        const url=new URL(request.url);requests.push(url.pathname);
        if(url.pathname==='/embed/basketball/game/1'&&holdNavigation){started=true;navigationStarted.resolve();await navigationGate.promise;}
        if(url.pathname==='/embed/basketball/game/1')return new Response('<!doctype html><body style="margin:0;background:white"><div id="player"><iframe src="https://media-fixture.example/player" style="width:640px;height:360px;border:0"></iframe></div>',{headers:{'content-type':'text/html'}});
        if(url.pathname==='/player')return new Response('<!doctype html><body style="margin:0;background:white"><div id="player" style="background:white"><video autoplay muted style="width:640px;height:360px;background:white"></video></div><script>window.startFixture=()=>{document.querySelector("video").src="https://media-fixture.example/video.mp4";};window.framesSeen=0;function frame(){window.framesSeen++;document.querySelector("video").requestVideoFrameCallback(frame);}document.querySelector("video").requestVideoFrameCallback(frame);</script>',{headers:{'content-type':'text/html'}});
        if(url.pathname==='/video.mp4'){await gate.promise;return new Response(await fs.readFile(directory+'/video.mp4'),{headers:{'content-type':'video/mp4','access-control-allow-origin':'*'}});}
        return new Response('',{status:404});
      });return source;
    },
    createView(preferences){const view=new WebContentsView({webPreferences:preferences});if(preferences.session===own){loadingViews.push(view.webContents);loadingLayers.push(view);}else views.push(view);return view;},
    createProxy:()=>({credentials:{username:'fixture',password:'fixture'},start:async()=>{},stop(){}}),
  });
  const capture=async name=>{
    const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:640,height:360}});
    const source=sources.find(source=>source.id===host.getMediaSourceId());
    if(!source||source.thumbnail.isEmpty())throw new Error('The native fixture window could not be captured');
    const image=source.thumbnail,bytes=image.toBitmap();let white=0,dark=0;
    for(let offset=0;offset<bytes.length;offset+=4){if(bytes[offset]>240&&bytes[offset+1]>240&&bytes[offset+2]>240)white++;if(bytes[offset]<80&&bytes[offset+1]<80&&bytes[offset+2]<80)dark++;}
    await fs.writeFile(directory+'/'+name+'.png',image.toPNG());
    return {white:white/(bytes.length/4),dark:dark/(bytes.length/4),size:image.getSize()};
  };
  try{
    await host.loadURL('http://127.0.0.1:9000/');host.showInactive();
    factory.registerHost(host,'http://127.0.0.1:9000','viewing');
    const event={sender:host.webContents,senderFrame:host.webContents.mainFrame};
    const capability=await factory.offer({target:{sessionId:randomUUID(),candidateId:'selected',gameId:'nba-123',generation:0},player:{url:'https://embed.st/embed/basketball/game/1',referer:'https://ppv.st/events/game'}});
    await factory.update(event,{capability,bounds:{x:0,y:0,width:640,height:360},visible:true,playing:true,audible:false,volume:0,focused:false});
    await factory.mount(event,{capability});
    const view=views[0],contents=view.webContents;
    const child=contents.mainFrame.framesInSubtree.find(frame=>frame.url==='https://media-fixture.example/player');
    if(!child)throw new Error('The uniquely selected nested iframe did not load');
    const sample=()=>child.executeJavaScript(`(()=>{const video=document.querySelector('video'),rect=video.getBoundingClientRect();return {hidden:document.hidden,visibility:document.visibilityState,width:innerWidth,height:innerHeight,selected:video.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}),rect:{width:rect.width,height:rect.height},time:video.currentTime,frames:video.getVideoPlaybackQuality().totalVideoFrames,callbacks:window.framesSeen};})()`);
    await wait(700);
    const before={visible:view.getVisible(),bounds:view.getBounds(),proofs:states.filter(state=>state.kind==='decoded').length,sample:await sample(),pixels:await capture('before'),loadingText:loadingViews.length?await loadingViews[0].executeJavaScript('document.body.innerText'):null};
    await child.executeJavaScript('window.startFixture()');gate.resolve();
    const deadline=Date.now()+10000;
    while(!states.some(state=>state.kind==='decoded')&&Date.now()<deadline)await wait(100);
    const decoded=await sample(),paintDeadline=Date.now()+3000;
    let painted=decoded;
    while((painted.callbacks<3||painted.time-decoded.time<0.5)&&Date.now()<paintDeadline){await wait(100);painted=await sample();}
    const after={visible:view.getVisible(),sample:await sample(),proof:states.find(state=>state.kind==='decoded')?.proof,pixels:await capture('after'),loadingClosed:loadingViews.every(contents=>contents.isDestroyed())};
    after.visibleAdvance=after.sample.time-decoded.time;
    await factory.update(event,{capability,visible:false});const occluded=view.getVisible();
    await factory.update(event,{capability,visible:true});const restored=view.getVisible();
    await factory.release(event,{capability});
    const allocations=views.length;
    holdNavigation=true;
    const next=await factory.offer({target:{sessionId:randomUUID(),candidateId:'next',gameId:'nba-123',generation:1},player:{url:'https://embed.st/embed/basketball/game/1',referer:'https://ppv.st/events/game'}});
    await factory.update(event,{capability:next,bounds:{x:0,y:0,width:640,height:360},visible:true,playing:true});
    const mounting=factory.mount(event,{capability:next}).then(()=>false,()=>true);
    await Promise.race([navigationStarted.promise,wait(3000)]);
    const nextContents=views[1].webContents,attached=host.contentView.children.length;
    const released=factory.release(event,{capability:next});navigationGate.resolve();await released;
    const cancelled={started,attached,rejected:await mounting,closed:nextContents.isDestroyed(),loadingClosed:loadingViews[1].isDestroyed(),lateProof:states.some(state=>state.capability===next&&state.kind==='decoded')};
    holdNavigation=false;
    const tiles=[];
    for(let index=0;index<2;index++){
      const capability=await factory.offer({target:{sessionId:randomUUID(),candidateId:'tile-'+index,gameId:'nba-123',generation:2},player:{url:'https://embed.st/embed/basketball/game/1',referer:'https://ppv.st/events/game'}});
      await factory.update(event,{capability,bounds:{x:index*320,y:0,width:320,height:360},visible:true,playing:true});
      await factory.mount(event,{capability});tiles.push(capability);
    }
    await wait(300);
    const multiple={bounds:loadingLayers.slice(2).map(view=>view.getBounds()),visible:loadingLayers.slice(2).map(view=>view.getVisible()),pixels:await capture('two-loading-tiles')};
    host.focus();loadingViews[2].focus();await wait(100);
    multiple.focused=states.some(state=>state.capability===tiles[0]&&state.kind==='action'&&state.action.kind==='focus-player');
    await factory.update(event,{capability:tiles[0],visible:false});
    multiple.leftHidden=!loadingLayers[2].getVisible()&&!views[2].getVisible();
    const right=views[3].webContents.mainFrame.framesInSubtree.find(frame=>frame.url==='https://media-fixture.example/player');
    if(!right)throw new Error('The second tile lost its selected iframe');
    await right.executeJavaScript('window.startFixture()');
    const rightDeadline=Date.now()+10000;
    while(!states.some(state=>state.capability===tiles[1]&&state.kind==='decoded')&&Date.now()<rightDeadline)await wait(100);
    multiple.rightProved=states.some(state=>state.capability===tiles[1]&&state.kind==='decoded');
    multiple.rightPanelClosed=loadingViews[3].isDestroyed();
    multiple.leftPanelOpen=!loadingViews[2].isDestroyed();
    for(const capability of tiles)await factory.release(event,{capability});
    multiple.allClosed=loadingViews.every(contents=>contents.isDestroyed());
    return {before,after,occluded,restored,allocations,loadingAllocations:loadingViews.length,cancelled,multiple,remaining:host.contentView.children.length,requests,failed:states.filter(state=>state.kind==='failed')};
  }finally{gate.resolve();navigationGate.resolve();await factory.stop();host.destroy();own.protocol.unhandle('http');for(const source of sessions)source.protocol.unhandle('https');}
}

const [target]=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const socket=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
try{
  const result=await new Promise((resolveResult,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Native startup verification timed out')),35000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));else resolveResult(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:'('+verify.toString()+')('+JSON.stringify(resolve('.'))+','+JSON.stringify(directory)+')',awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(directory+'/result.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  assert.deepEqual(result.before.bounds,{x:0,y:0,width:640,height:360});
  assert.equal(result.before.proofs,0);assert.equal(result.before.sample.selected,true);
  assert.ok(result.after.proof?.mediaAdvanceMs>=2000,'The selected nested video must prove advancing frames even while initially undrawn');
  assert.ok(result.after.sample.callbacks>=3);assert.ok(result.after.sample.frames>=48);
  assert.ok(result.after.visibleAdvance>=0.5,'Video must continue advancing after the loading panel is removed');
  assert.ok(result.before.pixels.dark>0.9,'The composed loading tile must retain the dark loading message');
  assert.match(result.before.loadingText,/Connecting to your feed/);
  assert.equal(result.loadingAllocations,4);assert.equal(result.after.loadingClosed,true);
  assert.equal(result.after.visible,true);assert.equal(result.occluded,false);assert.equal(result.restored,true);
  assert.equal(result.allocations,1);assert.equal(result.remaining,0);assert.deepEqual(result.failed,[]);
  assert.deepEqual(result.cancelled,{started:true,attached:2,rejected:true,closed:true,loadingClosed:true,lateProof:false});
  assert.deepEqual(result.multiple.bounds,[{x:0,y:0,width:320,height:360},{x:320,y:0,width:320,height:360}]);
  assert.deepEqual(result.multiple.visible,[true,true]);assert.ok(result.multiple.pixels.dark>0.9);
  for(const fact of ['focused','leftHidden','rightProved','rightPanelClosed','leftPanelOpen','allClosed'])assert.equal(result.multiple[fact],true,fact);
}finally{socket.close();}
