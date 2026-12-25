import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {createRequire} from 'node:module';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

async function verify(root){
  const require=process.mainModule.require.bind(process.mainModule);
  const electron=process.mainModule.require('electron');
  const {BrowserWindow,WebContentsView,session}=electron;
  const {join}=require('node:path');
  const {readFile}=require('node:fs/promises');
  const {createRequire}=require('node:module'),{runInThisContext}=require('node:vm');
  const shared=BrowserWindow.getAllWindows().filter(window=>!window.isDestroyed()&&
    /^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL()));
  if(!shared.length)throw new Error('The shared Electron app must already be ready');
  const token=require('node:crypto').randomUUID();
  const file=join(root,'desktop/sportsurge-observer.cjs');
  const localRequire=createRequire(file),source=await readFile(file,'utf8');
  const sessions=[],sessionSchemes=new Map(),privateWindows=[],views=[],states=[];
  const entry='https://embed.st/embed/basketball/game/1';
  const captureOrigin='https://media-fixture.example:8443';
  const captureEntry=`${captureOrigin}/player`,replayEntry=`${captureOrigin}/published`;
  const secret='diagnostic-fixture-private-value';
  const media=`${captureOrigin}/${secret}.m3u8?token=${secret}`;
  const responseHeaders={'access-control-allow-origin':'*'};
  const captureResponse=request=>{
    const url=new URL(request.url);
    if(url.href===captureEntry)return new Response(`<!doctype html><body style="margin:0"><div id="player"></div><script>
      (async()=>{await fetch('${captureOrigin}/redirect?token=${secret}').catch(()=>{});
      await fetch('${captureOrigin}/network?token=${secret}').catch(()=>{});
      const video=document.createElement('video');video.style='width:640px;height:360px';video.muted=true;
      document.querySelector('#player').append(video);video.src=${JSON.stringify(media)};video.play().catch(()=>{});})();</script>`,
    {headers:{...responseHeaders,'content-type':'text/html'}});
    if(url.href===replayEntry)return new Response(`<!doctype html><body style="margin:0"><div id="player"><video muted autoplay style="width:640px;height:360px" src="${captureOrigin}/good.m3u8?token=${secret}"></video></div>`,
      {headers:{...responseHeaders,'content-type':'text/html'}});
    if(url.pathname==='/good.m3u8')return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nsegment.ts\n',
      {headers:{...responseHeaders,'content-type':'application/vnd.apple.mpegurl'}});
    if(url.pathname==='/redirect')return new Response(null,{status:302,headers:{...responseHeaders,location:`${captureOrigin}/arrived?token=${secret}`}});
    if(url.pathname==='/arrived')return new Response('ok',{headers:responseHeaders});
    return new Response('Temporarily unavailable',{status:503,headers:{...responseHeaders,'content-type':'application/vnd.apple.mpegurl'}});
  };
  const certificate=await readFile(join(root,'.desktop-runtime/playback-network-diagnostics/cert.pem'));
  const fingerprint=new(require('node:crypto').X509Certificate)(certificate).fingerprint256;
  const fixtureServer=require('node:https').createServer({cert:certificate,
    key:await readFile(join(root,'.desktop-runtime/playback-network-diagnostics/key.pem'))},async(request,response)=>{
    if(new URL(request.url,captureOrigin).pathname==='/network'){request.socket.destroy();return;}
    try{
      const value=await captureResponse(new Request(new URL(request.url,captureOrigin)));
      response.writeHead(value.status,Object.fromEntries(value.headers));response.end(Buffer.from(await value.arrayBuffer()));
    }catch{response.destroy();}
  });
  class PrivateWindow extends BrowserWindow{
    constructor(options){super(options);privateWindows.push(this);}
  }
  const ownSessions={fromPartition(partition,options){
    const own=session.fromPartition(partition,options);sessions.push(own);
    own.setCertificateVerifyProc((details,callback)=>{
      let trusted=false;try{trusted=details.hostname==='media-fixture.example'&&
        new(require('node:crypto').X509Certificate)(details.certificate.data).fingerprint256===fingerprint;}catch{}
      callback(trusted?0:-3);
    });return own;
  }};
  const createObserver=runInThisContext(`(function(require,module){${source}\nreturn createSportsurgeObserver;})`,{filename:file})(
    name=>name==='electron'?{...electron,BrowserWindow:PrivateWindow,session:ownSessions}:
      name==='./observed-media.cjs'?{createObservedMedia:options=>localRequire(name).createObservedMedia({...options,sessions:ownSessions})}:
      localRequire(name),{exports:{}});
  const {createPlaybackDiagnostics}=require(join(root,'desktop/playback-diagnostics.cjs'));
  const diagnostics=createPlaybackDiagnostics();
  const pinAddress=async host=>{
    if(host!=='media-fixture.example')throw new Error('Unexpected fixture destination');
    return {address:'127.0.0.1',family:4};
  };
  const observer=createObserver({controlToken:token,diagnostics,resolveAddress:pinAddress});
  let players,host;
  try{
    await new Promise((accept,reject)=>{fixtureServer.once('error',reject);fixtureServer.listen(8443,'127.0.0.1',accept);});
    const origin=await observer.start();
    const post=(path,body={},authorized=true)=>fetch(`${origin}${path}`,{method:'POST',
      headers:{...(authorized?{'x-sunday-control-token':token}:{}),'Content-Type':'application/json'},body:JSON.stringify(body)});
    const response=await post('/diagnostics');
    if(!response.ok)return {status:response.status,body:null,sharedIntact:shared.every(window=>!window.isDestroyed())};
    const unauthorized=await post('/diagnostics',{},false);
    const {targetTraceId}=require(join(root,'lib/playback/trace-context.cjs'));
    const target={sessionId:require('node:crypto').randomUUID(),generation:0,gameId:'trace-fixture',candidateId:'selected'};
    const traceId=targetTraceId(target);
    const observed=await post('/observe',{url:captureEntry,purpose:'probe',traceId});
    const capture={status:observed.status,result:await observed.json()};
    const replayTraceId=targetTraceId({...target,generation:1});
    const captured=await post('/observe',{url:replayEntry,purpose:'probe',traceId:replayTraceId});
    const published=await captured.json();
    const replayed=await post('/media',{capability:published.capability,url:`${captureOrigin}/replay.m3u8?token=${secret}`});
    const replayStatus=replayed.status;await replayed.body?.cancel();
    await fetch(`${origin}/media/${published.capability}`,{method:'DELETE',headers:{'x-sunday-control-token':token}});
    const hostSession=session.fromPartition(`diagnostics-host-${token}`,{cache:false});sessions.push(hostSession);
    hostSession.protocol.handle('http',()=>new Response('<!doctype html><title>Private diagnostics fixture</title>',{headers:{'content-type':'text/html'}}));
    sessionSchemes.set(hostSession,'http');
    host=new PrivateWindow({show:false,width:800,height:600,webPreferences:{session:hostSession,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
    await host.loadURL('http://127.0.0.1:9000/');
    const {createIsolatedPlayers}=require(join(root,'desktop/isolated-player.cjs'));
    players=createIsolatedPlayers({authorizeTarget:async()=>true,diagnostics,pinAddress,
      createSession(){
        const own=session.fromPartition(`diagnostics-player-${require('node:crypto').randomUUID()}`,{cache:false});sessions.push(own);
        own.protocol.handle('https',async request=>new Response(request.url===entry?
          `<!doctype html><body style="margin:0"><div id="player"><video muted autoplay loop style="width:640px;height:360px" src="https://trace-fixture.example/${secret}.mp4?token=${secret}"></video></div>`:
          await readFile(join(root,'.desktop-runtime/playback-network-diagnostics/fixture.mp4')),
        {headers:{...responseHeaders,'content-type':request.url===entry?'text/html':'video/mp4'}}));
        sessionSchemes.set(own,'https');
        return own;
      },
      createView(webPreferences){const view=new WebContentsView({webPreferences});views.push(view);return view;},
    });
    const send=host.webContents.send.bind(host.webContents);
    host.webContents.send=(channel,value)=>{if(channel==='sunday-player:state')states.push(value);send(channel,value);};
    players.registerHost(host,'http://127.0.0.1:9000','viewing');
    const event={sender:host.webContents,senderFrame:host.webContents.mainFrame};
    const capability=await players.offer({target,player:{url:entry,referer:'https://ppv.st/events/game'}});
    await players.update(event,{capability,bounds:{x:0,y:0,width:640,height:360},visible:true,playing:true,audible:false,volume:0,focused:false});
    await players.mount(event,{capability});
    const deadline=Date.now()+12000;
    while(!states.some(state=>state.kind==='decoded')&&Date.now()<deadline)await new Promise(accept=>setTimeout(accept,100));
    const decoded=states.find(state=>state.kind==='decoded');
    await players.stop();players=null;
    const body=await(await post('/diagnostics')).json();
    return {status:response.status,unauthorized:unauthorized.status,capture,traceId,replayTraceId,capturedStatus:captured.status,replayStatus,body,decoded:decoded?.proof,
      secretLeaked:JSON.stringify(body).includes(secret),sharedIntact:shared.every(window=>!window.isDestroyed())};
  }finally{
    await players?.stop();await observer.stop();
    for(const window of privateWindows)if(!window.isDestroyed())window.destroy();
    for(const own of sessions){const scheme=sessionSchemes.get(own);if(scheme)own.protocol.unhandle(scheme);await own.closeAllConnections();await own.clearStorageData();}
    if(fixtureServer.listening){fixtureServer.closeAllConnections();await new Promise(accept=>fixtureServer.close(accept));}
  }
}

const directory=resolve('.desktop-runtime/playback-network-diagnostics');
await mkdir(directory,{recursive:true});
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24','-t','12',
  '-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'fixture.mp4')]);
await promisify(execFile)(process.env.OPENSSL_BIN??resolve(process.env.ProgramFiles??'C:/Program Files','Git/usr/bin/openssl.exe'),[
  'req','-x509','-newkey','rsa:2048','-nodes','-days','1','-subj','/CN=media-fixture.example',
  '-addext','subjectAltName=DNS:media-fixture.example','-keyout',resolve(directory,'key.pem'),'-out',resolve(directory,'cert.pem'),
],{windowsHide:true,timeout:20000});
const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
let result;
try{
  await new Promise((accept,reject)=>{socket.addEventListener('open',accept,{once:true});socket.addEventListener('error',reject,{once:true});});
  result=await new Promise((accept,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Playback diagnostics Electron fixture timed out')),60000);
    socket.addEventListener('message',event=>{
      const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else accept(message.result.result.value);
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{
      expression:`(${verify.toString()})(${JSON.stringify(resolve('.'))})`,awaitPromise:true,returnByValue:true}}));
  });
}finally{socket.close();}
await writeFile(resolve(directory,'electron-result.json'),JSON.stringify(result,null,2));
assert.equal(result.status,200,'Authenticated diagnostics must return the retained playback trace');
assert.ok(Array.isArray(result.body.traces));
assert.equal(result.sharedIntact,true);
assert.equal(result.unauthorized,401);
assert.equal(result.capture.status,503);
assert.equal(result.capture.result.reason,'upstream-http');
assert.equal(result.secretLeaked,false);
assert.equal(result.decoded?.kind,'advancing-video');
assert.equal(result.capturedStatus,200);
assert.equal(result.replayStatus,503);
const trace=result.body.traces.find(trace=>trace.traceId===result.traceId);
assert.ok(trace,'The explicit target must connect capture and isolated playback');
for(const event of ['redirect','error','selected','finish'])assert.ok(trace.events.some(item=>item.event===event),`Missing ${event} evidence`);
assert.ok(trace.events.some(item=>item.event==='response'&&item.status===503));
assert.ok(trace.events.some(item=>item.event==='finish'&&item.result==='decoded'));
const replayTrace=result.body.traces.find(trace=>trace.traceId===result.replayTraceId);
assert.ok(replayTrace.events.some(item=>item.phase==='replay'&&item.event==='response'&&item.status===503));
assert.ok(replayTrace.events.some(item=>item.event==='finish'&&item.result==='captured'));
assert.ok(!replayTrace.events.some(item=>item.result==='decoded'),'A captured playlist must not establish decoded video');
console.log('Playback diagnostics Electron fixture passed');
