import assert from 'node:assert/strict';
import {build} from 'esbuild';
import {mkdir,writeFile} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';

const bundle=await build({stdin:{contents:`
  import {createTrackNode} from './node_modules/hls.js/src/utils/texttrack-utils';
  globalThis.runTrackFixture=async()=>{
    const violations=[];
    document.addEventListener('securitypolicyviolation',event=>violations.push({directive:event.effectiveDirective,blocked:event.blockedURI}));
    const video=document.createElement('video');document.body.append(video);
    const track=createTrackNode(video,'subtitles','English','en','hidden');
    for(let turn=0;turn<100&&track.readyState<2;turn++)await new Promise(resolve=>setTimeout(resolve,20));
    await new Promise(resolve=>setTimeout(resolve,50));
    return {src:track.src,state:track.readyState,violations};
  };
`,resolveDir:process.cwd(),loader:'js'},bundle:true,platform:'browser',format:'iife',write:false,logLevel:'silent'});

async function inspect(bundle){
  const {BrowserWindow,session}=process.mainModule.require('electron');
  const {randomUUID}=process.mainModule.require('node:crypto');
  const room=BrowserWindow.getAllWindows().find(window=>/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL()));
  if(!room)throw new Error('The local Electron app must be ready');
  const origin=room.webContents.getURL();
  const response=await fetch(origin,{cache:'no-store'});
  const policy=response.headers.get('content-security-policy');await response.body?.cancel();
  if(!policy)throw new Error('The running app must provide its production CSP');
  const results=[];
  for(const protectedPage of [false,true]){
    const own=session.fromPartition('hls-track-csp-'+randomUUID());
    own.protocol.handle('http',()=>new Response('<!doctype html><body></body>',{headers:{'content-type':'text/html',...(protectedPage?{'content-security-policy':policy}:{})}}));
    const window=new BrowserWindow({show:false,webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
    try{
      await window.loadURL(origin);
      await window.webContents.executeJavaScript(bundle);
      results.push({protectedPage,...await window.webContents.executeJavaScript('runTrackFixture()')});
    }finally{
      window.destroy();own.protocol.unhandle('http');
      await own.closeAllConnections();await own.clearStorageData();await own.clearCache();
    }
  }
  return {results,mediaPolicy:policy.split(';').find(value=>value.trim().startsWith('media-src'))?.trim()};
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Text track CSP fixture timed out')),15000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));else resolve(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${inspect.toString()})(${JSON.stringify(bundle.outputFiles[0].text)})`,awaitPromise:true,returnByValue:true}}));
  });
  const output=resolve(process.argv[2]??'.desktop-runtime/text-track-csp/result.json');
  await mkdir(dirname(output),{recursive:true});await writeFile(output,JSON.stringify(result,null,2));
  console.log(JSON.stringify(result));
  for(const item of result.results){
    assert.equal(item.src,'data:,WEBVTT','Exercise the installed HLS library track creation');
    assert.equal(item.state,2,`HLS text tracks must load under the app CSP: ${JSON.stringify(item)}`);
    assert.deepEqual(item.violations,[],'The HLS text track must not violate CSP');
  }
}finally{socket.close();}
