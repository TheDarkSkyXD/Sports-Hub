import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {promisify} from 'node:util';

export function fixtureChannel(channel){
  if(!channel.startsWith('sunday-'))throw new Error(`Unexpected fixture IPC channel: ${channel}`);
  return `settings-fixture:${channel.slice('sunday-'.length)}`;
}

export function fixturePreload(source){
  return source.replace(/ipcRenderer\.invoke\((['"])sunday-/g,'ipcRenderer.invoke($1settings-fixture:');
}

export function fixtureIpc(ipcMain){
  const handlers=new Set();
  return {
    handlers,
    handle(channel,handler){const name=fixtureChannel(channel);ipcMain.handle(name,handler);handlers.add(name);},
    removeHandler(channel){const name=fixtureChannel(channel);if(handlers.delete(name))ipcMain.removeHandler(name);},
  };
}

async function prepare(root,directory){
  await mkdir(directory,{recursive:true});
  await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
    '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=640x360:rate=24','-t','120',
    '-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'fixture.mp4'),
  ],{windowsHide:true,timeout:60000});
  const {build}=await import('esbuild');
  await build({stdin:{contents:`
    import React,{useEffect,useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {ManagedPlayer} from './components/managed-player';
    import {SettingsHostEventSchema} from './lib/desktop-settings';
    const initial={tab:'general',spoilers:false,showGameDayHeader:false,volume:70,defaultQuality:'auto',retention:{minutes:1440,available:true},selected:[],games:[]};
    const fresh=()=>JSON.parse(JSON.stringify(initial));
    window.fixture={actions:[],acknowledged:[],errors:[],proofs:[],snapshot:fresh(),closed:true,dismissals:0};
    function Fixture(){
      const [playing,setPlaying]=useState(true),[mounted,setMounted]=useState(true),[generation,setGeneration]=useState(0),[focused,setFocused]=useState(false);
      useEffect(()=>window.sundaySettingsHost.subscribe(input=>{
        const parsed=SettingsHostEventSchema.safeParse(input);
        if(!parsed.success){window.fixture.errors.push('Invalid Settings host event');return;}
        const request=parsed.data;
        if('kind' in request){
          window.fixture.closed=true;
          if(request.kind==='closed')window.fixture.dismissals++;
          else window.fixture.errors.push('Settings became unavailable');
          return;
        }
        void (async()=>{
          const action=request.action;window.fixture.actions.push(action);
          if(action.kind==='set-spoilers')window.fixture.snapshot.spoilers=action.value;
          else if(action.kind==='set-tab')window.fixture.snapshot.tab=action.tab;
          else if(action.kind==='reset')window.fixture.snapshot=fresh();
          else if(action.kind!=='close')throw new Error('Unexpected Settings action '+action.kind);
          await window.sundaySettingsHost.reply({id:request.id,binding:request.binding,result:{kind:'applied'}});
          window.fixture.acknowledged.push(request.id);
          window.fixture.closed=action.kind==='close'||action.kind==='reset';
          await window.sundaySettingsHost.publish(window.fixture.closed?null:window.fixture.snapshot);
        })().catch(error=>window.fixture.errors.push(error.message));
      }),[]);
      return <>
        <button id="settings" onClick={()=>{window.fixture.closed=false;void window.sundaySettingsHost.publish(window.fixture.snapshot).catch(error=>window.fixture.errors.push(error.message));}}>Settings</button>
        <button id="pause" onClick={()=>setPlaying(value=>!value)}>Play/pause</button>
        <button id="focus" onClick={()=>setFocused(value=>!value)}>Focus player</button>
        <button id="remove" onClick={()=>setMounted(false)}>Remove player</button>
        <button id="mount" onClick={()=>{setGeneration(value=>value+1);setMounted(true);}}>Mount player</button>
        <div id="player">{mounted&&<ManagedPlayer feed={{url:'/api/stream/fixture/index.m3u8?candidate=fixture&generation='+generation,label:'Game'}}
          focused={focused} audible={false} volume={50} playing={playing} defaultQuality="auto" onPlayingChange={setPlaying}
          onAudibleChange={()=>{}} onVolumeChange={()=>{}} onDecoded={(_url,proof)=>window.fixture.proofs.push(proof)}
          onFatal={(_url,reason)=>window.fixture.errors.push('Player failed: '+reason)} onDeferred={(_url,reason)=>window.fixture.errors.push('Player deferred: '+reason)}/>}</div>
      </>;
    }
    createRoot(document.getElementById('root')).render(<Fixture/>);
  `,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',
    define:{'process.env.NODE_ENV':'"production"'},outfile:resolve(directory,'fixture.js'),logLevel:'silent'});
  for(const name of ['settings-preload.cjs','player-controls-preload.cjs']){
    await writeFile(resolve(directory,name),fixturePreload(await readFile(resolve(root,'desktop',name),'utf8')));
  }
  await writeFile(resolve(directory,'preload.cjs'),`const {contextBridge,ipcRenderer}=require('electron');
    const subscribe=channel=>listener=>{const wrapped=(_event,value)=>listener(value);ipcRenderer.on(channel,wrapped);return()=>ipcRenderer.removeListener(channel,wrapped);};
    contextBridge.exposeInMainWorld('sundaySettingsHost',Object.freeze({
      publish:value=>ipcRenderer.invoke('settings-fixture:settings:publish',value),reply:value=>ipcRenderer.invoke('settings-fixture:settings:reply',value),subscribe:subscribe('sunday-settings:action'),
    }));
    contextBridge.exposeInMainWorld('sundayPlayer',Object.freeze({
      mount:value=>ipcRenderer.invoke('settings-fixture:player:mount',value),update:value=>ipcRenderer.invoke('settings-fixture:player:update',value),
      control:value=>ipcRenderer.invoke('settings-fixture:player:control',value),release:value=>ipcRenderer.invoke('settings-fixture:player:release',value),subscribe:subscribe('sunday-player:state'),
    }));`);
}

export async function inspect(root,directory){
  const req=process.mainModule.require.bind(process.mainModule);
  const electron=req('electron'),{BrowserWindow,WebContentsView,session,net,desktopCapturer}=electron;
  const fs=req('node:fs/promises'),syncFs=req('node:fs'),path=req('node:path'),vm=req('node:vm');
  const {createRequire}=req('node:module'),{randomUUID}=req('node:crypto');
  const check=(condition,message)=>{if(!condition)throw new Error(message);};
  const main=BrowserWindow.getAllWindows().find(window=>/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL()));
  check(main,'Main app must be ready before the private fixture attaches');
  const mainState=async()=>({id:main.id,url:main.webContents.getURL(),bounds:main.getBounds(),
    children:main.contentView.children.map(view=>({id:view.webContents?.id,visible:view.getVisible()})),
    storage:await main.webContents.executeJavaScript('JSON.stringify(Object.entries(localStorage).sort())')});
  const mainBefore=await mainState(),origin=new URL(mainBefore.url).origin;
  const ipc=fixtureIpc(electron.ipcMain),modules=new Map(),intervals=new Set(),timeouts=new Set();
  const trackedSetInterval=(callback,delay,...args)=>{const timer=setInterval(callback,delay,...args);intervals.add(timer);return timer;};
  const trackedClearInterval=timer=>{intervals.delete(timer);clearInterval(timer);};
  const trackedSetTimeout=(callback,delay,...args)=>{const timer=setTimeout(()=>{timeouts.delete(timer);callback(...args);},delay);timeouts.add(timer);return timer;};
  const trackedClearTimeout=timer=>{timeouts.delete(timer);clearTimeout(timer);};
  // One fresh desktop module graph shares the production native ordering owner.
  function fresh(file){
    if(modules.has(file))return modules.get(file).exports;
    const loaded={exports:{}};modules.set(file,loaded);
    const local=createRequire(file);
    const require=value=>{
      if(value==='electron')return {...electron,ipcMain:ipc};
      const resolved=local.resolve(value);
      return resolved.startsWith(path.join(root,'desktop')+path.sep)&&resolved.endsWith('.cjs')?fresh(resolved):local(value);
    };
    vm.runInThisContext('(function(require,module,exports,__dirname,__filename,setInterval,clearInterval,setTimeout,clearTimeout){'+syncFs.readFileSync(file,'utf8')+'\n})',
      {filename:file})(require,loaded,loaded.exports,path.dirname(file),file,trackedSetInterval,trackedClearInterval,trackedSetTimeout,trackedClearTimeout);
    return loaded.exports;
  }
  const {createIsolatedPlayers}=fresh(path.join(root,'desktop/isolated-player.cjs'));
  const {createSettingsOverlay}=fresh(path.join(root,'desktop/settings-overlay.cjs'));
  const {registerTrustedUi}=fresh(path.join(root,'desktop/security.cjs'));
  const playerUrl='https://embed.st/embed/basketball/game/1',media=await fs.readFile(path.join(directory,'fixture.mp4'));
  const views=[],partitions=[],requests=[],rendererErrors=[],registrations=new Set(),configured=new Set();
  const own=session.fromPartition('settings-host-'+randomUUID());
  const host=new BrowserWindow({show:false,frame:false,width:1400,height:900,useContentSize:true,title:'Settings playback fixture',
    webPreferences:{session:own,preload:path.join(directory,'preload.cjs'),sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  function createView(preferences){
    const name=preferences.preload&&path.basename(preferences.preload);
    const view=new WebContentsView({webPreferences:{...preferences,...(name?{preload:path.join(directory,name)}:{})}});
    const entry={view,contents:view.webContents,kind:name==='settings-preload.cjs'?'settings':name==='player-controls-preload.cjs'?'chrome':preferences.session===own?'loading':'player'};
    views.push(entry);
    entry.contents.on('console-message',(_event,_level,message)=>{if(message?.includes('Uncaught'))rendererErrors.push({kind:entry.kind,message});});
    return view;
  }
  const factory=createIsolatedPlayers({authorizeTarget:async()=>true,createView,
    createSession:()=>{
      const source=session.fromPartition('settings-source-'+randomUUID());partitions.push(source);
      source.protocol.handle('https',request=>{
        if(request.url===playerUrl)return new Response('<!doctype html><style>body{margin:0}video{display:block;width:100vw;height:100vh}</style><video id="player" autoplay muted loop src="https://embed.st/fixture.mp4"></video>',{headers:{'content-type':'text/html'}});
        if(request.url==='https://embed.st/fixture.mp4')return new Response(media,{headers:{'content-type':'video/mp4'}});
        return new Response('',{status:404});
      });
      return source;
    },createProxy:()=>({credentials:{username:'fixture',password:'fixture'},start:async()=>{},stop(){}}),
  });
  own.protocol.handle('http',async request=>{
    const url=new URL(request.url);requests.push(url.pathname+url.search);
    if(url.origin!==origin)return new Response('',{status:403});
    if(url.pathname==='/fixture.js')return new Response(await fs.readFile(path.join(directory,'fixture.js')),{headers:{'content-type':'text/javascript'}});
    if(url.pathname==='/api/stream/fixture/presentation'){
      const capability=await factory.offer({target:{sessionId:randomUUID(),candidateId:'fixture',gameId:'fixture',generation:Number(url.searchParams.get('generation')??0)},
        player:{url:playerUrl,referer:'https://ppv.st/events/game'}});
      return Response.json({kind:'isolated-embed',capability});
    }
    if(url.pathname==='/room-settings'||url.pathname==='/player-controls'||url.pathname.startsWith('/_next/'))return net.fetch(origin+url.pathname+url.search,{bypassCustomProtocolHandlers:true});
    if(url.pathname==='/')return new Response('<!doctype html><style>body{margin:0;background:#15171c;color:white}button{margin:6px}#player{position:absolute;left:20px;top:100px;width:1000px;height:562px}.native-player,.isolated-player-slot{position:absolute;inset:0}</style><div id="root"></div><script src="/fixture.js"></script>',{headers:{'content-type':'text/html'}});
    return new Response('',{status:404});
  });
  const forbiddenNetwork=[];
  own.webRequest.onBeforeRequest((details,callback)=>{
    const allowed=details.url.startsWith(origin+'/')||details.url.startsWith('data:')||details.url==='about:blank';
    if(!allowed)forbiddenNetwork.push(details.url);
    callback({cancel:!allowed});
  });
  factory.registerHost(host,origin,'viewing');
  const overlay=createSettingsOverlay({window:host,origin,ipcMain:ipc,createView,configureContents:contents=>configured.add(contents.id),registerUi:(contents,url)=>{
    const unregister=registerTrustedUi(contents,url),id=contents.id;registrations.add(id);
    return()=>{unregister();registrations.delete(id);};
  }});
  let pendingReleases=0;
  for(const action of ['mount','update','control','release'])ipc.handle('sunday-player:'+action,async(event,value)=>{
    if(action==='release')pendingReleases++;
    try{return await factory[action](event,value)??{kind:'ready'};}finally{if(action==='release')pendingReleases--;}
  });
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(predicate,message)=>{const deadline=Date.now()+18000;while(Date.now()<deadline){if(await predicate())return;await wait(80);}throw new Error(message);};
  const active=kind=>views.filter(entry=>entry.kind===kind&&!entry.contents.isDestroyed());
  const settings=()=>active('settings')[0];
  const hostJs=code=>host.webContents.executeJavaScript(code,true);
  const settingsJs=code=>settings().contents.executeJavaScript(code,true);
  const clickHost=id=>hostJs(`document.getElementById(${JSON.stringify(id)}).click()`);
  const sample=async()=>{
    const entry=active('player')[0];check(entry,'The native player disappeared');
    return {id:entry.contents.id,visible:entry.view.getVisible(),video:await entry.contents.executeJavaScript('(()=>{const v=document.querySelector("video");return v?{time:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,paused:v.paused,width:v.videoWidth,height:v.videoHeight}:null})()')};
  };
  async function captureOnce(name){
    const bounds=host.getBounds();
    const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:bounds.width,height:bounds.height}});
    const source=sources.find(source=>source.id===host.getMediaSourceId());
    check(source&&!source.thumbnail.isEmpty(),'Composited private window capture was unavailable');
    const size=source.thumbnail.getSize();
    check(size.width===bounds.width&&size.height===bounds.height,'Screenshot dimensions must match the private window rectangle');
    const videoStrip={x:40,y:200,width:120,height:300},pixels=source.thumbnail.crop(videoStrip).getBitmap();
    let coloredPixels=0;
    for(let index=0;index<pixels.length;index+=4){
      const channels=[pixels[index],pixels[index+1],pixels[index+2]];
      if(Math.max(...channels)-Math.min(...channels)>30&&Math.max(...channels)>45)coloredPixels++;
    }
    await fs.writeFile(path.join(directory,name),source.thumbnail.toPNG());
    return {file:name,bounds,size,videoStrip,coloredPixels,stripPixels:pixels.length/4};
  }
  async function capture(name){
    const deadline=Date.now()+3000;let image,attempts=0;
    do{
      image=await captureOnce(name);attempts++;
      if(image.coloredPixels>image.stripPixels*0.1)break;
      await wait(100);
    }while(Date.now()<deadline);
    return {...image,attempts};
  }
  async function layer(){
    const entry=settings(),bounds=host.getContentBounds();
    return {visible:entry.view.getVisible(),top:host.contentView.children.at(-1)===entry.view,
      trusted:overlay.trusted({sender:entry.contents,senderFrame:entry.contents.mainFrame}),configured:configured.has(entry.contents.id),playerBounds:active('player')[0]?.view.getBounds(),
      bounds:entry.view.getBounds(),expected:{x:0,y:0,width:bounds.width,height:bounds.height},
      hostDialog:await hostJs('!!document.querySelector("[role=dialog]")'),
      dialog:await settingsJs('(()=>{const d=document.querySelector("[role=dialog]");if(!d)return null;const r=d.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,title:d.innerText.includes("Make it your room")}})()')};
  }
  async function clickSettings(selector,text){
    await until(()=>settingsJs(`Array.from(document.getAnimations()).every(animation=>animation.playState!=='running')`),'Settings animations did not settle before input');
    const point=await settingsJs(`(()=>{const e=Array.from(document.querySelectorAll(${JSON.stringify(selector)})).find(e=>!${JSON.stringify(text??'')}||e.textContent.includes(${JSON.stringify(text??'')}));if(!e)throw new Error('Settings control missing');e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;return{x:Math.round(x),y:Math.round(y),hit:e.contains(document.elementFromPoint(x,y))};})()`);
    check(point.hit,'Settings control was covered inside its native view');
    check(settings().view.getVisible()&&host.contentView.children.at(-1)===settings().view,'Settings must be the top visible native layer before clicking');
    const {x,y}=point;
    settings().contents.sendInputEvent({type:'mouseMove',x,y});
    settings().contents.sendInputEvent({type:'mouseDown',x,y,button:'left',clickCount:1});
    settings().contents.sendInputEvent({type:'mouseUp',x,y,button:'left',clickCount:1});
  }
  async function open(){
    await clickHost('settings');
    await until(async()=>settings()?.view.getVisible()&&await settingsJs(`!!document.querySelector('[aria-label="Spoiler-free mode"]')`),'Compiled Settings route did not become interactive');
    await until(()=>settingsJs(`Array.from(document.getAnimations()).every(animation=>animation.playState!=='running')`),'Settings did not finish opening');
  }
  async function close(){await clickSettings('[data-slot="dialog-close"]');await until(()=>!settings().view.getVisible(),'Closing Settings did not hide its native view');}
  const report={origin,stage:'loading',screenshots:[]};
  try{
    await host.loadURL(origin+'/');host.showInactive();
    await until(async()=>active('player').length===1&&(await sample()).video?.time>3&&await hostJs('window.fixture.proofs.length>0'),'Fixture did not decode advancing video');
    report.before=await sample();report.baseline={players:active('player').length,partitions:partitions.length,pollers:intervals.size};
    report.screenshots.push(await capture('native-before.png'));
    report.stage='opening';await open();report.opened=await sample();report.layer=await layer();
    report.screenshots.push(await capture('native-settings.png'));await wait(1200);report.during=await sample();
    await clickSettings('[aria-label="Spoiler-free mode"]');
    await until(()=>settingsJs(`document.querySelector('[aria-label="Spoiler-free mode"]')?.getAttribute('aria-checked')==='true'`),'Settings toggle did not receive an updated snapshot');
    report.toggled=await hostJs('({spoilers:window.fixture.snapshot.spoilers,actions:window.fixture.actions,acknowledged:window.fixture.acknowledged.length})');
    report.stage='resize';host.setContentSize(1280,820);
    await until(async()=>{const state=await layer();return JSON.stringify(state.bounds)===JSON.stringify(state.expected);},'Settings did not follow private window resize');
    report.resized=await layer();report.screenshots.push(await capture('native-settings-resized.png'));
    await close();report.closed=await sample();await open();
    report.reopened={layer:await layer(),spoilers:await settingsJs(`document.querySelector('[aria-label="Spoiler-free mode"]')?.getAttribute('aria-checked')`),settingsViews:active('settings').length};
    report.stage='pause';await close();await clickHost('pause');await until(async()=>(await sample()).video?.paused,'Explicit pause was not applied');
    await open();report.pausedOpened=await sample();await wait(1100);report.pausedDuring=await sample();
    await close();report.pausedClosed=await sample();await clickHost('pause');await until(async()=>!(await sample()).video?.paused,'Resume was not applied');
    report.stage='late-player';await clickHost('remove');
    await until(()=>active('player').length===0&&intervals.size===0&&pendingReleases===0,'Removed player retained its native view or source poller');
    report.removed={players:active('player').length,pollers:intervals.size};await open();await clickHost('mount');
    await until(async()=>active('player').length===1&&(await sample()).video?.time>3&&await hostJs('window.fixture.proofs.length===2'),'Late player did not decode behind Settings');
    report.latePlayer={layer:await layer(),player:await sample(),pollers:intervals.size};
    report.stage='late-chrome';await clickHost('focus');await until(()=>active('chrome').some(entry=>entry.view.getVisible()),'Late native controls did not become visible');
    report.lateChrome={layer:await layer(),visible:active('chrome').filter(entry=>entry.view.getVisible()).length};
    report.screenshots.push(await capture('native-settings-late-chrome.png'));
    report.stage='reset';await clickSettings('[role="tab"]','Privacy');
    await until(()=>settingsJs(`Array.from(document.querySelectorAll('button')).some(e=>e.textContent==='Reset room and remove saved feeds'&&e.getBoundingClientRect().height>0)`),'Privacy Settings did not open');
    await clickSettings('button','Reset room and remove saved feeds');await until(()=>!settings().view.getVisible(),'Fixture reset did not close Settings');
    await open();report.reset={layer:await layer(),spoilers:await settingsJs(`document.querySelector('[aria-label="Spoiler-free mode"]')?.getAttribute('aria-checked')`)};
    overlay.dismiss();await until(async()=>!settings().view.getVisible()&&await hostJs('window.fixture.dismissals===1'),'Native dismiss did not notify its private host');
    report.dismissed={visible:settings().view.getVisible(),trusted:overlay.trusted({sender:settings().contents,senderFrame:settings().contents.mainFrame})};
    await open();await close();report.final=await sample();report.fixture=await hostJs('window.fixture');
    report.resources={players:active('player').length,settingsViews:active('settings').length,partitions:partitions.length,pollers:intervals.size,
      presentationRequests:requests.filter(url=>url.startsWith('/api/stream/fixture/presentation?')).length,
      unexpectedApi:requests.filter(url=>url.startsWith('/api/')&&!url.startsWith('/api/stream/fixture/presentation?')),forbiddenNetwork,rendererErrors};
    report.stage='complete';
  }catch(error){
    report.failure={message:error.message,stack:error.stack};report.requests=requests;report.rendererErrors=rendererErrors;
    report.views=views.map(entry=>({kind:entry.kind,closed:entry.contents.isDestroyed(),url:entry.contents.isDestroyed()?null:entry.contents.getURL()}));
    if(!host.isDestroyed()){
      report.hostText=await hostJs('document.body.innerText').catch(()=>null);report.fixture=await hostJs('window.fixture').catch(()=>null);
      if(settings())report.settingsText=await settingsJs('document.body.innerText').catch(()=>null);
      try{report.screenshots.push(await capture('native-failure.png'));}catch{}
    }
  }finally{
    const cleanupErrors=[];
    const cleanup=async(label,work)=>{try{await work();}catch(error){cleanupErrors.push({label,message:error.message});}};
    await cleanup('settings',()=>overlay.destroy());await cleanup('players',()=>factory.stop());
    for(const action of ['mount','update','control','release'])ipc.removeHandler('sunday-player:'+action);
    report.cleanup={handlers:[...ipc.handlers],intervals:intervals.size,timeouts:timeouts.size,registrations:registrations.size,
      liveViews:views.filter(entry=>!entry.contents.isDestroyed()).map(entry=>entry.kind),children:host.isDestroyed()?0:host.contentView.children.length};
    await cleanup('private host',()=>{if(!host.isDestroyed())host.destroy();});await cleanup('host protocol',()=>own.protocol.unhandle('http'));
    for(const source of partitions){
      await cleanup('player protocol',()=>source.protocol.unhandle('https'));
      await cleanup('player storage',async()=>{await source.closeAllConnections();await source.clearStorageData();await source.clearCache();});
    }
    await cleanup('host storage',async()=>{await own.closeAllConnections();await own.clearStorageData();await own.clearCache();});
    report.cleanup.errors=cleanupErrors;report.mainAfter=main.isDestroyed()?null:await mainState();report.mainBefore=mainBefore;
    // Clear only fixture-owned resources if production cleanup fails its assertions.
    for(const timer of intervals)clearInterval(timer);
    for(const timer of timeouts)clearTimeout(timer);
    for(const channel of ipc.handlers)electron.ipcMain.removeHandler(channel);
  }
  return report;
}

export function verify(result){
  assert.equal(result.failure,undefined,JSON.stringify({stage:result.stage,failure:result.failure}));
  for(const sample of [result.before,result.opened,result.during,result.closed,result.final,result.latePlayer.player]){
    assert.equal(sample.visible,true,'Settings must retain the native player visibility');
    assert.ok(sample.video?.width>0&&sample.video?.height>0&&sample.video?.frames>0,'Playback evidence requires actual decoded video');
  }
  assert.ok(result.during.video.frames>result.opened.video.frames&&result.during.video.time>result.opened.video.time,'Video must advance behind Settings');
  for(const state of [result.layer,result.resized,result.reopened.layer,result.latePlayer.layer,result.lateChrome.layer,result.reset.layer]){
    assert.equal(state.visible,true);assert.equal(state.top,true,'Settings must stay above late native players and controls');assert.deepEqual(state.bounds,state.expected);
    assert.equal(state.trusted,true);assert.equal(state.configured,true);
    assert.equal(state.hostDialog,false,'Settings belongs to its own native renderer');assert.equal(state.dialog?.title,true);
    assert.deepEqual(state.playerBounds,{x:20,y:100,width:1000,height:562});
    assert.ok(state.dialog.x>state.playerBounds.x+120,'Video must remain exposed beside Settings in the composite capture');
    assert.ok(state.dialog.x<1020&&state.dialog.y<662&&state.dialog.y+state.dialog.height>100,'Settings must overlap the video rectangle');
  }
  assert.equal(result.toggled.spoilers,true);assert.ok(result.toggled.actions.some(action=>action.kind==='set-spoilers'&&action.value));
  assert.equal(result.reopened.spoilers,'true');assert.equal(result.reopened.settingsViews,1);assert.equal(result.reset.spoilers,'false');
  for(const sample of [result.pausedOpened,result.pausedDuring,result.pausedClosed]){assert.equal(sample.visible,true);assert.equal(sample.video.paused,true);}
  assert.ok(Math.abs(result.pausedDuring.video.time-result.pausedOpened.video.time)<0.1,'Settings must retain an explicit pause');
  assert.deepEqual(result.removed,{players:0,pollers:0});assert.equal(result.latePlayer.pollers,1);assert.equal(result.lateChrome.visible,1);
  assert.equal(result.resources.players,1);assert.equal(result.resources.settingsViews,1);assert.equal(result.resources.partitions,1);assert.equal(result.resources.pollers,1);assert.equal(result.resources.presentationRequests,2);
  assert.deepEqual(result.dismissed,{visible:false,trusted:false});assert.equal(result.fixture.dismissals,1);
  for(const screenshot of result.screenshots)assert.ok(screenshot.coloredPixels>screenshot.stripPixels*0.1,`Composite must show real fixture video outside Settings: ${screenshot.file}`);
  assert.deepEqual(result.resources.unexpectedApi,[],'General and Privacy Settings must not start source pollers');
  assert.deepEqual(result.resources.forbiddenNetwork,[]);assert.deepEqual(result.resources.rendererErrors,[]);assert.deepEqual(result.fixture.errors,[]);
  assert.equal(result.fixture.actions.length,result.fixture.acknowledged.length,'Every Settings action must be acknowledged');
  assert.ok(result.fixture.actions.some(action=>action.kind==='reset'));assert.equal(result.fixture.proofs.length,2);
  assert.deepEqual(result.cleanup,{handlers:[],intervals:0,timeouts:0,registrations:0,liveViews:[],children:0,errors:[]});
  for(const key of ['id','url','bounds','storage'])assert.deepEqual(result.mainAfter[key],result.mainBefore[key],
    `The private fixture must preserve the main window's ${key}`);
}

async function run(){
  const root=process.cwd(),directory=resolve('.desktop-runtime/settings-player');await prepare(root,directory);
  const targets=await(await fetch(process.env.SETTINGS_FIXTURE_INSPECTOR??'http://127.0.0.1:9331/json/list')).json();
  assert.equal(targets.length,1,'Expected one existing Electron main-process inspector target');
  const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
  try{
    await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
    const result=await new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error('Settings playback fixture timed out')),180000);
      socket.addEventListener('message',event=>{
        const value=JSON.parse(event.data);if(value.id!==1)return;clearTimeout(timer);
        if(value.error||value.result.exceptionDetails)reject(new Error(JSON.stringify(value.error??value.result.exceptionDetails)));else resolve(value.result.result.value);
      });
      const expression=`(async()=>{const fixtureChannel=${fixtureChannel.toString()};const fixtureIpc=${fixtureIpc.toString()};return (${inspect.toString()})(${JSON.stringify(root)},${JSON.stringify(directory)});})()`;
      socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
    });
    await writeFile(resolve(directory,'native-result.json'),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify(result));verify(result);
  }finally{socket.close();}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href)await run();
