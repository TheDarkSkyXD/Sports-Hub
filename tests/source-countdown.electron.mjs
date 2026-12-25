import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'vite';

const directory=resolve('.scratch/verification/source-countdown');
await mkdir(directory,{recursive:true});
const probe=String.raw`
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {SourceInventory} from '/components/source-inventory.tsx';
import {sourcesSnapshot} from '/.storybook/fixtures.ts';
import {FeedHealthSchema} from '/lib/football/shared.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const NativeDate=Date;
let now=NativeDate.now(),nextId=0,reads=0;
const timers=new Map();
globalThis.Date=class extends NativeDate{
  constructor(...args){super(...(args.length?args:[now]));}
  static now(){return now;}
};
globalThis.setTimeout=(callback,delay=0)=>{const id=++nextId;timers.set(id,{callback,at:now+Math.max(1,delay),interval:0});return id;};
globalThis.setInterval=(callback,delay)=>{const id=++nextId;timers.set(id,{callback,at:now+delay,interval:delay});return id;};
globalThis.clearTimeout=globalThis.clearInterval=id=>timers.delete(id);
async function advance(ms){
  const target=now+ms;
  while(true){
    const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
    if(!next||next[1].at>target)break;
    const [id,timer]=next;now=timer.at;
    if(timer.interval)timer.at+=timer.interval;else timers.delete(id);
    await act(async()=>timer.callback());
  }
  now=target;
}
const snapshot=structuredClone(sourcesSnapshot);
const candidate=snapshot.games[0].candidates[0];
const deferredHealth=FeedHealthSchema.parse({
  counts:{available:0,waiting:0,queued:0,active:0,deferred:1,scheduled:0,unavailable:0},
  status:{kind:'deferred',count:1},nextRetryAt:now+10100,
});
const queuedHealth=FeedHealthSchema.parse({
  counts:{available:0,waiting:0,queued:1,active:0,deferred:0,scheduled:0,unavailable:0},
  status:{kind:'queued',count:1},nextRetryAt:null,
});
function setNativeHealth(health,attention){
  snapshot.games[0].health=health;
  snapshot.games[0].sources[0].health=health;
  snapshot.games[0].sourceLinks[0].health=health;
  snapshot.sources[0].summary={...snapshot.sources[0].summary,health,attention};
  snapshot.sources[0].scopes[0].summary={...snapshot.sources[0].scopes[0].summary,health,attention};
  snapshot.sources[0].links[0].health=health;
  snapshot.overview=snapshot.overview.map(row=>row.scope==='all'||row.scope==='nfl'?{...row,health}:row);
}
candidate.availability={kind:'checking',progress:{kind:'deferred',since:now,retryAt:now+10100,phase:'capture'}};
setNativeHealth(deferredHealth,true);
window.fetch=async()=>{reads++;return {ok:true,json:async()=>snapshot};};
const expect=(condition,message)=>{if(!condition)throw new Error(message);};
const text=()=>document.querySelector('.source-inventory-check')?.textContent;
async function openSource(){
  await act(async()=>document.querySelector('.source-inventory-source-list > details > summary').click());
  await act(async()=>document.querySelector('.source-inventory-game-card > summary').click());
  expect(!document.querySelector('.source-inventory-check'),'Feed diagnostics must start collapsed');
  expect(timers.size===1,'Collapsed feed diagnostics must not start a countdown clock');
  await act(async()=>document.querySelector('.source-inventory-feed-details > summary').click());
}
window.runCountdownProbe=async()=>{
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  try{
    await act(async()=>root.render(<SourceInventory gameIds={[]}/>));await advance(100);
    await openSource();
    const link=document.querySelector('.source-inventory-candidates a');
    expect(link&&link.target==='_blank','Feed names must be browser-opening links');
    expect(new URL(link.href).pathname==='/api/feed-link'&&new URL(link.href).searchParams.get('candidateId')===candidate.id,'The feed link must identify the selected candidate');
    expect(text()==='Previous check was incomplete while finding the video · Retry eligible in 10s','Initial retry countdown: '+text());
    const initialReads=reads;
    await advance(1000);
    expect(text()==='Previous check was incomplete while finding the video · Retry eligible in 9s','Countdown must tick after one second: '+text());
    expect(reads===initialReads,'A clock tick must not fetch inventory');
    await advance(9000);
    expect(text()==='Waiting for a playback check · Eligible 0s ago · Previous check was incomplete while finding the video','Deadline must become a due retry: '+text());
    await advance(1000);
    expect(text()==='Waiting for a playback check · Eligible 1s ago · Previous check was incomplete while finding the video','Due retries must show time waiting: '+text());
    const due=text();
    await act(async()=>document.querySelector('.source-inventory-source-list > details > summary').click());
    expect(!document.querySelector('.source-inventory-check'),'Closed rows must remove their countdown');
    expect(timers.size===1,'Closed rows must retain only the inventory polling timer');
    await act(async()=>[...document.querySelectorAll('button')].find(button=>button.textContent==='Games').click());
    await act(async()=>document.querySelector('.source-inventory-game-list > details > summary').click());
    await act(async()=>document.querySelector('.source-status-row > summary').click());
    expect(document.querySelector('.source-inventory-candidates a')?.href===link.href,'Both inventory views must link to the same feed');
    expect(!document.querySelector('.source-inventory-check'),'Game view diagnostics must start collapsed');
    const gameIdleTimers=timers.size;
    expect(gameIdleTimers===2,'The game view must retain only polling and the calendar clock before diagnostics open');
    await act(async()=>document.querySelector('.source-inventory-feed-details > summary').click());
    const gameStatus=text();await advance(1000);
    expect(text()!==gameStatus&&text().includes('Waiting for a playback check · Eligible'),'The game view must also update every second');
    candidate.availability={kind:'checking',progress:{kind:'queued',since:now}};
    setNativeHealth(queuedHealth,false);
    await advance(3000);
    expect(text()==='Playback check scheduled','Queue admission must replace the retry status');
    expect(timers.size===gameIdleTimers,'Queued checks must not keep a countdown clock');
    return {due,gameCountdown:true,queued:text(),reads,remainingTimers:timers.size};
  }finally{
    await act(async()=>root.unmount());
    expect(timers.size===0,'Unmount must clear every timer');
  }
};
`;
const entry=resolve(directory,'probe.jsx');
await writeFile(entry,probe);
const result=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':JSON.stringify('development'),'process.env':'{}'},
  resolve:{alias:{'@':process.cwd()}},build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'CountdownProbe'}}});
const output=(Array.isArray(result)?result[0]:result).output.find(item=>item.type==='chunk');
assert.ok(output);
async function runPrivateFixture(code){
  const {BrowserWindow,session}=process.mainModule.require('electron');
  if(!BrowserWindow.getAllWindows().some(window=>!window.isDestroyed()&&/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL())))
    throw new Error('The compiled main room must be ready before attaching a private fixture');
  const {randomUUID}=process.mainModule.require('node:crypto');
  const own=session.fromPartition('source-countdown-'+randomUUID());
  await own.protocol.handle('https',()=>new Response('<!doctype html><html><body></body></html>',{headers:{'content-type':'text/html'}}));
  const fixture=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{session:own,contextIsolation:true,sandbox:true}});
  try{
    await fixture.loadURL('https://source-countdown.invalid/');
    await fixture.webContents.executeJavaScript(code,true);
    return await fixture.webContents.executeJavaScript('window.runCountdownProbe()',true);
  }finally{fixture.destroy();own.protocol.unhandle('https');}
}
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
  const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('Countdown check timed out'));},20000);
  pending.set(id,{resolve,reject,timer});
  socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
});
try{
  const result=await evaluate(`(${runPrivateFixture.toString()})(${JSON.stringify(output.code)})`);
  await writeFile(resolve(directory,'result.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}finally{socket.close();}
