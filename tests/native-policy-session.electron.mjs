import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'esbuild';

const directory=resolve('.desktop-runtime/rust-feed-policy/session-ui');
await mkdir(directory,{recursive:true});
await build({stdin:{contents:`import React from 'react';import {createRoot} from 'react-dom/client';
import {BrowserProviderPlayer} from './components/browser-provider-player';
createRoot(document.getElementById('root')).render(<BrowserProviderPlayer gameId="100" focused={false} audible={false}
volume={50} defaultQuality="auto" playing={true}/>);`,resolveDir:resolve('.'),loader:'tsx'},
bundle:true,platform:'browser',format:'iife',jsx:'automatic',define:{'process.env.NODE_ENV':'"production"'},
outfile:resolve(directory,'fixture.js'),logLevel:'silent',plugins:[{name:'player-boundary',setup(plugin){
  plugin.onResolve({filter:/^\.\/managed-player$/},args=>args.importer===resolve('components/browser-provider-player.tsx')?
    {path:'player-boundary',namespace:'fixture'}:undefined);
  plugin.onLoad({filter:/.*/,namespace:'fixture'},()=>({loader:'tsx',resolveDir:resolve('.'),contents:
    `import React from 'react';export function ManagedPlayer({feed,onEnded,onDeferred,onFatal,onRetry}){return <div data-feed={feed.url}>Player mounted<button id="media-ended" onClick={()=>onEnded(feed.url)}>End media</button><button id="media-deferred" onClick={()=>onDeferred(feed.url,'capacity',{retryAfterMs:2000})}>Defer media</button><button id="media-fatal" onClick={()=>onFatal(feed.url)}>Fail media</button><button id="media-retry" onClick={()=>onRetry(feed.url)}>Retry media</button></div>}`}));
}}]});
if(process.argv.includes('--bundle-only')){console.log('Session UI bundle valid.');process.exit(0);}

async function verify(directory,scenario){
  const require=process.mainModule.require.bind(process.mainModule);
  const {BrowserWindow,session}=process.mainModule.require('electron'),{randomUUID}=require('node:crypto');
  if(!BrowserWindow.getAllWindows().some(window=>window.isVisible()&&/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL())))
    throw new Error('Wait for the shared Electron main window before attaching a fixture.');
  const {readFile}=require('node:fs/promises'),{join}=require('node:path');
  const own=session.fromPartition('native-session-ui-'+randomUUID());
  const id=randomUUID(),at=Date.now(),commands=[];
  const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50};
  const candidates=['a','b','c'].map(value=>({id:value,gameId:'100',label:value,sourceIds:['fixture'],observedAt:at,
    availability:{kind:'playable',checkedAt:at,proof}}));
  let generation=0,candidateId='a',opens=0;
  const playback=()=>({session:{id,gameId:'100',candidateId,generation,state:'active',graceEndsAt:null},
    candidates:scenario==='retained'?candidates.slice(1):candidates,selected:candidates.find(row=>row.id===candidateId),
    display:{kind:'playing'},selectableCandidateIds:candidates.map(row=>row.id),canSwitch:true});
  own.protocol.handle('http',async request=>{
    const url=new URL(request.url);
    if(url.pathname==='/')return new Response('<div id="root"></div><script src="/fixture.js"></script>',{headers:{'content-type':'text/html'}});
    if(url.pathname==='/fixture.js')return new Response(await readFile(join(directory,'fixture.js')),{headers:{'content-type':'text/javascript'}});
    if(url.pathname==='/api/playback'&&request.method==='POST'){opens++;return Response.json(playback());}
    if(url.pathname==='/api/playback'&&request.method==='DELETE')return Response.json({kind:'ok'});
    if(url.pathname==='/api/playback'&&request.method==='PATCH'){
      const body=await request.json();commands.push(body);
      if(scenario==='rejected-media')return Response.json({error:'Ownership changed.',disposition:{kind:'reconcile'}},{status:410});
      if(scenario==='disposition')return Response.json({error:'Media ended.',disposition:{kind:'ended',reason:'media'}},{status:409});
      if(scenario==='deferred')return Response.json({error:'Waiting.',disposition:{kind:'wait',retryAt:at+2000},retryAfter:at+2000},{status:409});
      if(body.next){candidateId='c';generation++;}
      else if(body.candidateId){candidateId=body.candidateId;generation++;}
      else if(body.failure||body.retry)generation++;
      if(scenario.startsWith('lost-')&&commands.length===1)return Response.json({error:'Response lost.'},{status:503});
      if(scenario==='queued-next')await new Promise(resolve=>setTimeout(resolve,100));
      return Response.json(playback());
    }
    return new Response('Not found',{status:404});
  });
  const win=new BrowserWindow({show:false,width:900,height:600,webPreferences:{session:own,contextIsolation:true,nodeIntegration:false,sandbox:true}});
  try{
    await win.loadURL('http://127.0.0.1:9000/');
    for(let turn=0;turn<100;turn++){
      if(await win.webContents.executeJavaScript("!!document.querySelector('[data-feed]')"))break;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    if(scenario==='retained')return {feed:await win.webContents.executeJavaScript("document.querySelector('[data-feed]')?.getAttribute('data-feed')")};
    const selector=scenario==='ended-active'?'#media-ended':scenario==='deferred'?'#media-deferred':
      scenario==='lost-failure'||scenario==='rejected-media'?'#media-fatal':scenario==='lost-retry'?'#media-retry':'[title="Switch provider server"]';
    const clicked=await win.webContents.executeJavaScript(`(()=>{const button=document.querySelector(${JSON.stringify(selector)});
      if(!button||button.disabled)return false;button.click();return true;})()`);
    if(scenario==='queued-next')await win.webContents.executeJavaScript("document.querySelector('[title=\"Switch provider server\"]').click()");
    if(scenario!=='retained'&&!clicked)throw new Error('Fixture action unavailable');
    for(let turn=0;turn<100&&!commands.length;turn++)await new Promise(resolve=>setTimeout(resolve,30));
    await new Promise(resolve=>setTimeout(resolve,scenario.startsWith('lost-')||scenario==='rejected-media'?1500:scenario==='deferred'?1200:scenario==='queued-next'?300:100));
    return {commands,candidateId,generation,opens,text:await win.webContents.executeJavaScript('document.body.innerText'),feed:await win.webContents.executeJavaScript("document.querySelector('[data-feed]')?.getAttribute('data-feed')"),id};
  }finally{win.destroy();own.protocol.unhandle('http');}
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const scenario=process.argv.find(value=>value.startsWith('--case='))?.split('=')[1]??'next';
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Session UI verification timed out')),15000);
    socket.addEventListener('message',event=>{const value=JSON.parse(event.data);if(value.id!==1)return;clearTimeout(timer);
      if(value.error||value.result.exceptionDetails)reject(new Error(JSON.stringify(value.error??value.result.exceptionDetails)));
      else resolve(value.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(directory)},${JSON.stringify(scenario)})`,awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(resolve(directory,'result.json'),JSON.stringify(result,null,2)+'\n');
  if(scenario==='ended-active'){
    assert.equal(result.commands[0].ended,true,'Renderer reports ended as a media fact');
    assert.equal(result.commands[0].failure,false,'Renderer does not classify ended as failure');
  }else if(scenario==='disposition'){
    assert.ok(result.text.includes('Game ended'),'Typed disposition ends media independently of HTTP status');
    assert.equal(result.opens,1);
  }else if(scenario==='deferred'){
    assert.ok(result.text.includes('Reconnecting'),'Typed wait disposition controls recovery display');
    assert.equal(result.opens,1);
    assert.equal(result.commands.length,1,'No recovery command before the returned deadline');
  }else if(scenario==='retained'){
    assert.ok(result.feed?.includes('candidate=a'),'Actual native selected metadata remains playable without a listed candidate');
  }else if(scenario==='rejected-media'){
    assert.equal(result.commands.length,1,'Reconciliation does not repeatedly submit a rejected media observation');
    assert.equal(result.opens,2);
  }else if(scenario==='lost-failure'||scenario==='lost-retry'){
    assert.equal(result.commands.length,1,'A committed mutation with a lost response is never replayed after reconciliation');
    assert.equal(result.commands[0][scenario==='lost-failure'?'failure':'retry'],true);
    assert.equal(result.opens,2);
    assert.equal(result.generation,1);
    assert.ok(result.feed.includes('candidate=a')&&result.feed.includes('generation=1'));
  }else{
  assert.deepEqual(result.commands,[{kind:'session',sessionId:result.id,generation:0,next:true,failure:false,retry:false}]);
  assert.equal(result.candidateId,'c','The server chooses the next feed, independent of the renderer list');
  assert.equal(result.generation,1);
  assert.ok(result.feed.includes('candidate=c'));
  }
  console.log(`Session UI ${scenario} verified.`);
}finally{socket.close();}
