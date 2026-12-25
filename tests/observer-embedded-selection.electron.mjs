import assert from 'node:assert/strict';
import {resolve as pathResolve} from 'node:path';
import test from 'node:test';

async function verify(root){
  const require=process.mainModule.require.bind(process.mainModule);
  const electron=process.mainModule.require('electron');
  const {readFile}=require('node:fs/promises'),{join}=require('node:path');
  const {createRequire}=require('node:module'),{runInThisContext}=require('node:vm');
  const shared=electron.BrowserWindow.getAllWindows().filter(window=>
    !window.isDestroyed()&&/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL()));
  if(!shared.length)
    throw new Error('The shared Electron main window must already be ready');
  const eventUrl='https://nflstreams.org/teams/arizona-cardinals-live/';
  const selectedUrl='https://piratecat.store/smartplayer.php?fixture=selected';
  const otherUrl='https://piratecat.store/smartplayer.php?fixture=other';
  const cases=[
    {name:'published template and matching mounted player',templates:1,mounted:1,accepted:true},
    {name:'published template only',templates:1,mounted:0,accepted:true},
    {name:'already mounted player only',templates:0,mounted:1,accepted:true},
    {name:'wrong active event',templates:1,mounted:1,wrongEvent:true,accepted:false},
    {name:'duplicate actual mounted players',templates:1,mounted:2,accepted:false},
    {name:'multiple matching templates',templates:2,mounted:1,accepted:false},
  ];
  const modulePath=join(root,'desktop/sportsurge-observer.cjs');
  const localRequire=createRequire(modulePath),source=await readFile(modulePath,'utf8');
  const results=[],privateWindows=[];
  for(const fixture of cases){
    const sessions=[],windows=[],decision=Promise.withResolvers();
    const frame=value=>`<iframe src="${value}" width="800" height="450"></iframe>`;
    const template=value=>`<script type="text/template">${frame(value)}</script>`;
    const html=`<!doctype html><a class="home__team-fixture-matche fixture-active" href="${fixture.wrongEvent?
      'https://nflstreams.org/teams/buffalo-bills-live/':eventUrl}">Active event</a>
      <div class="theatre1">${template(otherUrl)}${template(selectedUrl).repeat(fixture.templates)}<div id="mounted"></div></div>
      <script>document.querySelector('#mounted').innerHTML=${JSON.stringify(frame(selectedUrl).repeat(fixture.mounted))};</script>`;
    class ObserverWindow extends electron.BrowserWindow{
      constructor(options){
        super(options);windows.push(this);privateWindows.push(this);
        const run=this.webContents.executeJavaScript.bind(this.webContents);
        this.webContents.executeJavaScript=(code,...args)=>{
          if(!code.includes('.home__team-fixture-matche.fixture-active'))return run(code,...args);
          return (async()=>{
            const before=await run(`({mounted:document.querySelectorAll('.theatre1 iframe[src]').length,ready:document.readyState!=='loading'})`);
            const accepted=await run(code,...args);
            const after=await run(`(()=>{const frames=[...document.querySelectorAll('iframe')];return {
              mounted:frames.length,selected:frames.length===1&&frames[0].getAttribute('src')===${JSON.stringify(selectedUrl)},
              direct:frames.length===1&&frames[0].parentElement===document.body};})()`);
            decision.resolve({before,accepted,after});
            return accepted;
          })().catch(error=>{decision.reject(error);throw error;});
        };
      }
    }
    const ownSessions={fromPartition(partition,options){
      const own=electron.session.fromPartition(partition,options);sessions.push(own);
      own.protocol.handle('https',request=>new Response(request.url===eventUrl?html:'<!doctype html><title>Private player fixture</title>',
        {headers:{'content-type':'text/html'}}));
      return own;
    }};
    const createSlot=runInThisContext(`(function(require,module){${source}\nreturn createObserverSlot;})`,{filename:modulePath})(
      name=>name==='electron'?{...electron,BrowserWindow:ObserverWindow,session:ownSessions}:localRequire(name),{exports:{}});
    const slot=createSlot('embedded-selection-fixture');
    let operation,timer;
    try{
      await slot.start();
      operation=slot.observe(selectedUrl,'probe',eventUrl);
      if(!operation)throw new Error('Private observer fixture was not admitted');
      operation.start();
      const outcome=await Promise.race([decision.promise,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('Private embedded selection decision timed out')),5000);
      })]);
      if(!outcome.accepted)outcome.result=await operation.promise;
      results.push({name:fixture.name,expected:fixture.accepted,mountedBefore:fixture.mounted,...outcome});
    }finally{
      clearTimeout(timer);operation?.cancel();await operation?.promise;slot.stop();
      for(const window of windows)if(!window.isDestroyed())window.destroy();
      for(const own of sessions){own.protocol.unhandle('https');await own.closeAllConnections();await own.clearStorageData();}
    }
  }
  const piratecatResults=[];
  const homepage='https://piratecat.store/';
  const channel='https://piratecat.store/smartplayer.php?hd=brooklyn-nets=ch01';
  const otherChannel='https://piratecat.store/smartplayer.php?hd=brooklyn-nets=ch02';
  const previewSource=await readFile(join(root,'.desktop-runtime/piratecat-source/root.html'),'utf8');
  const previewStart=previewSource.indexOf('  window.openPreview=function(url){');
  const previewEnd=previewSource.indexOf('  window.toggleTheme=function(){',previewStart);
  if(previewStart<0||previewEnd<0)throw new Error('Captured PirateCat preview functions are required');
  const previewScript=previewSource.slice(previewStart,previewEnd);
  const piratecatCases=[
    {name:'PirateCat opens its exact published channel through the homepage preview',accepted:true},
    {name:'PirateCat rejects a preview for a different channel',preview:'wrong',accepted:false},
    {name:'PirateCat rejects a missing preview iframe',preview:'missing',accepted:false},
    {name:'PirateCat rejects duplicate preview iframes',preview:'duplicate',accepted:false},
    {name:'PirateCat rejects a missing preview function',preview:'unavailable',accepted:false},
    {name:'PirateCat rejects an arbitrary parent path',parent:homepage+'schedule',status:400},
    {name:'PirateCat rejects an arbitrary parent query',parent:homepage+'?game=628972',status:400},
    {name:'PirateCat rejects another parent host',parent:'https://example.com/',status:400},
    {name:'PirateCat rejects a non-smartplayer child',player:homepage+'player.php?hd=brooklyn-nets=ch01',status:400},
    {name:'PirateCat rejects unsupported smartplayer parameters',player:channel+'&other=1',status:400},
    {name:'PirateCat rejects a noncanonical smartplayer path',player:homepage+'x/../smartplayer.php?hd=brooklyn-nets=ch01',status:400},
    {name:'PirateCat rejects an out-of-range channel',player:channel.replace('ch01','ch101'),status:400},
  ];
  for(const fixture of piratecatCases){
    const sessions=[],windows=[],decision=Promise.withResolvers(),requests=[];
    const html=`<!doctype html><script>
      function esc(s){var d=document.createElement('div');d.textContent=s;return d.innerHTML;}
      ${previewScript}
      window.previewCalls=[];
      const actualPreview=window.openPreview;
      window.openPreview=function(url){
        window.previewCalls.push(url);actualPreview(url);
        const frame=document.querySelector('#pcPrevOv .pcPrev-body iframe');
        if(${JSON.stringify(fixture.preview)}==='wrong')frame.src=${JSON.stringify(otherChannel)};
        if(${JSON.stringify(fixture.preview)}==='missing')frame.remove();
        if(${JSON.stringify(fixture.preview)}==='duplicate')frame.after(frame.cloneNode(false));
      };
      if(${JSON.stringify(fixture.preview)}==='unavailable')delete window.openPreview;
      </script><iframe id="unrelated" src="https://unrelated.example/ad"></iframe>`;
    class PiratecatWindow extends electron.BrowserWindow{
      constructor(options){
        super(options);windows.push(this);privateWindows.push(this);
        const run=this.webContents.executeJavaScript.bind(this.webContents);
        this.webContents.executeJavaScript=(code,...args)=>{
          if(!code.includes('.home__team-fixture-matche.fixture-active'))return run(code,...args);
          return (async()=>{
            const before=await run(`({ready:document.readyState!=='loading',url:location.href})`);
            const accepted=await run(code,...args);
            const after=await run(`(()=>{const frames=[...document.querySelectorAll('iframe')];return {
              calls:window.previewCalls,mounted:frames.length,
              selected:frames.length===1&&frames[0].getAttribute('src')===${JSON.stringify(channel)},
              inPreview:frames.length===1&&!!frames[0].closest('#pcPrevOv .pcPrev-body')};})()`);
            decision.resolve({before,accepted,after});return accepted;
          })().catch(error=>{decision.reject(error);throw error;});
        };
      }
    }
    const ownSessions={fromPartition(partition,options){
      const own=electron.session.fromPartition(partition,options);sessions.push(own);
      own.protocol.handle('https',request=>{
        requests.push(request.url);
        return new Response(request.url===(fixture.parent||homepage)?html:'<!doctype html><title>Private player fixture</title>',
          {headers:{'content-type':'text/html'}});
      });return own;
    }};
    const observerModule={exports:{}};
    runInThisContext(`(function(require,module){${source}\n})`,{filename:modulePath})(
      name=>name==='electron'?{...electron,BrowserWindow:PiratecatWindow,session:ownSessions}:localRequire(name),observerModule);
    const observer=observerModule.exports.createSportsurgeObserver({controlToken:'private-piratecat-fixture',
      resolveAddress:async()=>({address:'93.184.216.34',family:4})});
    const controller=new AbortController();
    let pending,timer;
    try{
      const origin=await observer.start();
      pending=fetch(origin+'/observe',{method:'POST',headers:{'content-type':'application/json',
        'x-sunday-control-token':'private-piratecat-fixture'},signal:controller.signal,
        body:JSON.stringify({url:fixture.player||channel,purpose:'probe',embeddedEventUrl:fixture.parent||homepage})})
        .then(async response=>({status:response.status,body:await response.text()}),error=>({aborted:error.name==='AbortError'}));
      const outcome=await Promise.race([decision.promise,pending,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('Private PirateCat observer decision timed out')),5000);
      })]);
      if(outcome.accepted===false)Object.assign(outcome,await pending);
      piratecatResults.push({name:fixture.name,expected:fixture.accepted,expectedStatus:fixture.status,windows:windows.length,
        requests,...outcome});
    }finally{
      clearTimeout(timer);controller.abort();await pending;await observer.stop();
      for(const window of windows)if(!window.isDestroyed())window.destroy();
      for(const own of sessions){own.protocol.unhandle('https');await own.closeAllConnections();await own.clearStorageData();}
    }
  }
  return {results,piratecatResults,sharedIntact:shared.every(window=>!window.isDestroyed()),
    privateWindowsRemaining:privateWindows.filter(window=>!window.isDestroyed()).length};
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
assert.equal(targets.length,1,'The shared Electron main inspector must be available');
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
let result;
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Embedded selection Electron fixture timed out')),90000);
    socket.addEventListener('message',event=>{
      const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{
      expression:`(${verify.toString()})(${JSON.stringify(pathResolve('.'))})`,awaitPromise:true,returnByValue:true}}));
  });
}finally{socket.close();}

test('private observer fixtures preserve the shared Electron windows',()=>{
  assert.equal(result.sharedIntact,true);assert.equal(result.privateWindowsRemaining,0);
});
for(const fixture of result.results)test(fixture.name,()=>{
  assert.equal(fixture.before.ready,true,'The fixture must reach dom-ready');
  assert.equal(fixture.before.mounted,fixture.mountedBefore,'Client mounting must precede the production selection decision');
  assert.equal(fixture.accepted,fixture.expected,JSON.stringify({accepted:fixture.accepted,result:fixture.result}));
  if(fixture.expected)assert.deepEqual(fixture.after,{mounted:1,selected:true,direct:true});
  else assert.deepEqual(fixture.result,{kind:'incomplete',phase:'ownership',reason:'selection-changed',retryAfterMs:30000});
});
for(const fixture of result.piratecatResults)test(fixture.name,()=>{
  if(fixture.expectedStatus){
    assert.equal(fixture.status,fixture.expectedStatus);
    assert.equal(fixture.windows,0,'Rejected request pairs must not allocate a player window');
    assert.deepEqual(fixture.requests,[]);return;
  }
  assert.equal(fixture.before?.ready,true,JSON.stringify(fixture));
  assert.equal(fixture.before.url,'https://piratecat.store/');
  assert.equal(fixture.accepted,fixture.expected,JSON.stringify(fixture));
  if(fixture.expected)assert.deepEqual(fixture.after,{calls:['https://piratecat.store/smartplayer.php?hd=brooklyn-nets=ch01'],
    mounted:1,selected:true,inPreview:true});
  else{
    assert.equal(fixture.status,503);
    assert.deepEqual(JSON.parse(fixture.body),{kind:'incomplete',phase:'ownership',reason:'selection-changed',retryAfterMs:30000});
  }
});
