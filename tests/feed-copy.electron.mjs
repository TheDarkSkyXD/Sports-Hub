import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';

async function verify(){
  const {BrowserWindow,Menu,clipboard,shell}=process.mainModule.require('electron');
  const room=BrowserWindow.getAllWindows().find(window=>/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL()));
  if(!room)throw new Error('The local watch room must be running');
  const evaluate=expression=>room.webContents.executeJavaScript(expression,true);
  const wait=async(expression)=>{for(let i=0;i<100;i++){const value=await evaluate(expression);if(value)return value;await new Promise(resolve=>setTimeout(resolve,100));}throw new Error('Missing UI: '+expression);};
  await evaluate(`if(!document.querySelector('[role="dialog"]'))document.querySelector('[aria-label="Room settings"]').click()`);
  await wait(`!!document.querySelector('[role="dialog"]')`);
  await evaluate(`(()=>{const tab=[...document.querySelectorAll('[role="tab"]')].find(e=>e.textContent.trim()==='Sources');tab.dispatchEvent(new MouseEvent('mousedown',{button:0,bubbles:true}));tab.focus();tab.click();})()`);
  await wait(`!!document.querySelector('.source-inventory button[aria-pressed]')`);
  await evaluate(`[...document.querySelectorAll('.source-inventory button')].find(e=>e.textContent==='Games').click()`);
  await wait(`!!document.querySelector('.source-inventory-game-list > details')`);
  await evaluate(`(()=>{const detail=document.querySelector('.source-inventory-game-list > details');if(!detail.open)detail.querySelector('summary').click();})()`);
  await wait(`!!document.querySelector('.source-inventory-candidates a')`);
  const selected=await evaluate(`(()=>{const links=[...document.querySelectorAll('.source-inventory-candidates a')];const link=links.find(a=>a.textContent.trim()==='SportSupa · golf 3')??links[0];link.scrollIntoView({block:'center'});const r=link.getBoundingClientRect();return {label:link.textContent.trim(),href:link.href,x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};})()`);
  let menu,expected,contextLink,external=0;
  const writes=[];
  const context=(_event,params)=>{contextLink=params.linkURL;};
  room.webContents.on('context-menu',context);
  const popup=Menu.prototype.popup,build=Menu.buildFromTemplate,open=shell.openExternal,write=clipboard.writeText;
  clipboard.writeText=(value,...args)=>{const result=write(value,...args);writes.push(value);return result;};
  const request=globalThis.fetch;
  globalThis.fetch=async(...args)=>{const response=await request(...args);if(args[0]===selected.href)expected=response.headers.get('location');return response;};
  Menu.buildFromTemplate=(...args)=>{menu=build(...args);return menu;};
  Menu.prototype.popup=()=>{};
  shell.openExternal=async()=>{external++;throw new Error('Copy must not open a browser');};
  try{
    room.webContents.sendInputEvent({type:'mouseDown',button:'right',clickCount:1,x:selected.x,y:selected.y});
    room.webContents.sendInputEvent({type:'mouseUp',button:'right',clickCount:1,x:selected.x,y:selected.y});
    for(let i=0;i<30&&!menu;i++)await new Promise(resolve=>setTimeout(resolve,50));
    const copy=menu?.getMenuItemById('copy-feed-link');
    if(!copy)throw new Error('Right-clicking a feed must offer Copy feed link');
    if(contextLink!==selected.href)throw new Error('Right-click hit a different feed: '+contextLink);
    copy.click();
    for(let i=0;i<160&&(!expected||!writes.includes(expected));i++)await new Promise(resolve=>setTimeout(resolve,100));
    if(!expected||!writes.includes(expected))throw new Error('Copy must write the resolved feed address');
    if(external!==0)throw new Error('Copy unexpectedly opened the browser');
    return {label:selected.label,menu:copy.label,copied:expected,externalLaunches:external,roomUrl:room.webContents.getURL()};
  }finally{Menu.prototype.popup=popup;Menu.buildFromTemplate=build;shell.openExternal=open;clipboard.writeText=write;globalThis.fetch=request;room.webContents.removeListener('context-menu',context);}
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
assert.equal(targets.length,1);
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
try{
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Native copy verification timed out')),45000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})()`,returnByValue:true,awaitPromise:true}}));
  });
  assert.equal(execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
    '$expected=[Console]::In.ReadToEnd();[Console]::Write((Get-Clipboard -Raw)-ceq $expected)'],
  {input:result.copied,encoding:'utf8',windowsHide:true}).trim(),'True','The Windows clipboard must contain the actual feed address');
  await mkdir('.scratch/verification/feed-copy',{recursive:true});
  await writeFile('.scratch/verification/feed-copy/native-result.json',JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}finally{socket.close();}
