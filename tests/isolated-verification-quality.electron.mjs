import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'vite';

const directory=await mkdtemp(resolve('.desktop-runtime/isolated-quality-'));
const entry=resolve(directory,'probe.jsx');
await writeFile(entry,String.raw`
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {ManagedPlayer} from '/components/managed-player.tsx';

globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const capability='00000000-0000-4000-8000-000000000001';
const presentation={playing:true,playback:'live',pip:{kind:'unsupported'},quality:{kind:'selectable',automatic:true,
  selection:{kind:'auto'},options:[
    {id:'quality-high',label:'1080p',height:1080,bitrate:4000000},
    {id:'quality-low',label:'240p',height:240,bitrate:350000},
  ]}};
const tick=()=>new Promise(resolve=>setTimeout(resolve,0));
const expect=(condition,message)=>{if(!condition)throw new Error(message);};

window.runIsolatedQualityProbe=async purpose=>{
  const controls=[];
  let fetches=0;
  let listener=null;
  window.fetch=async url=>{
    fetches++;
    expect(String(url).includes('/presentation?'),'The managed player must request presentation');
    return new Response(JSON.stringify({kind:'isolated-embed',capability}),
      {headers:{'Content-Type':'application/json'}});
  };
  window.sundayPlayer={
    mount:async()=>({kind:'ready'}),update:async()=>{},release:async()=>{},
    subscribe:callback=>{listener=callback;return()=>{listener=null;}},
    control:async command=>{controls.push(command);return {kind:'applied'}},
  };
  const host=document.createElement('div');document.body.append(host);
  const root=createRoot(host);
  try{
    await act(async()=>{root.render(<ManagedPlayer purpose={purpose} feed={{url:'http://127.0.0.1:3000/api/stream/game/index.m3u8?session='+capability+'&candidate=feed&generation=0',label:'Fixture'}}
      focused={false} audible={false} volume={0} defaultQuality="auto" playing={true}
      onPlayingChange={()=>{}} onAudibleChange={()=>{}} onVolumeChange={()=>{}}/>);await tick();});
    for(let turn=0;turn<10&&!listener;turn++)await act(async()=>{await tick();});
    expect(listener,'The isolated player must subscribe to native presentation; fetches='+fetches+' text='+host.textContent);
    await act(async()=>{listener({kind:'presentation',capability,presentation});await tick();});
    expect(controls.length===1,'The isolated player must choose one quality');
    const selection=controls[0].command.selection;
    const expected=purpose==='verification'?{kind:'level',id:'quality-low'}:{kind:'auto'};
    expect(JSON.stringify(selection)===JSON.stringify(expected),purpose+' selected '+JSON.stringify(selection));
    return {purpose,selection};
  }finally{
    await act(async()=>root.unmount());host.remove();delete window.sundayPlayer;
  }
};
`);

function privateFixture(code,purpose){
  const {BrowserWindow,session}=process.mainModule.require('electron');
  if(!BrowserWindow.getAllWindows().some(window=>!window.isDestroyed()&&/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL())))
    throw new Error('The shared room must be ready before a private fixture');
  const {randomUUID}=process.mainModule.require('node:crypto');
  const own=session.fromPartition('isolated-quality-'+randomUUID());
  const run=async()=>{
    await own.protocol.handle('https',()=>new Response('<!doctype html><html><body></body></html>',{headers:{'Content-Type':'text/html'}}));
    const fixture=new BrowserWindow({show:false,width:640,height:480,webPreferences:{session:own,contextIsolation:true,sandbox:true}});
    try{
      await fixture.loadURL('https://isolated-quality.invalid/');
      await fixture.webContents.executeJavaScript(code,true);
      return await fixture.webContents.executeJavaScript('window.runIsolatedQualityProbe('+JSON.stringify(purpose)+')',true);
    }finally{fixture.destroy();own.protocol.unhandle('https');}
  };
  return run();
}

try{
  const result=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':JSON.stringify('development'),'process.env':'{}'},
    resolve:{alias:{'@':process.cwd()}},build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'IsolatedQualityProbe'}}});
  const output=(Array.isArray(result)?result[0]:result).output.find(item=>item.type==='chunk');
  assert.ok(output);
  const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
  assert.ok(targets[0],'The existing Electron main inspector must be running');
  const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  let sequence=0;
  const pending=new Map();
  socket.addEventListener('message',event=>{
    const message=JSON.parse(event.data),entry=pending.get(message.id);if(!entry)return;
    pending.delete(message.id);clearTimeout(entry.timer);
    if(message.error||message.result.exceptionDetails)entry.reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
    else entry.resolve(message.result.result.value);
  });
  const evaluate=expression=>new Promise((resolve,reject)=>{
    const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('Isolated quality fixture timed out'));},20000);
    pending.set(id,{resolve,reject,timer});
    socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
  });
  try{
    const results=[];
    for(const purpose of ['verification','viewing'])results.push(await evaluate('('+privateFixture.toString()+')('+JSON.stringify(output.code)+','+JSON.stringify(purpose)+')'));
    assert.deepEqual(results.map(result=>result.selection),[{kind:'level',id:'quality-low'},{kind:'auto'}]);
    console.log(JSON.stringify(results));
  }finally{socket.close();}
}finally{await rm(directory,{recursive:true,force:true});}
