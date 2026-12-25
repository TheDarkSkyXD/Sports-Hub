import assert from 'node:assert/strict';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'vite';

const directory=resolve('.desktop-runtime/rust-feed-policy');
await mkdir(directory,{recursive:true});
const entry=resolve(directory,'ui-alias-probe.jsx');
await writeFile(entry,String.raw`
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {SourceInventory} from '/components/source-inventory.tsx';
import {sourcesSnapshot} from '/.storybook/fixtures.ts';
globalThis.IS_REACT_ACT_ENVIRONMENT=true;
window.runNativePolicyUiProbe=async(scenario)=>{
  const snapshot=structuredClone(sourcesSnapshot);
  const health={counts:{available:1,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0},status:{kind:'available',count:1},nextRetryAt:null};
  const game=snapshot.games[0],source=snapshot.sources.find(row=>row.id===game.candidates[0].sourceIds[0]);
  if(!source)throw new Error('Fixture source membership is missing');
  const aliases=Array.from({length:10},(_,index)=>({...game.candidates[0],id:'alias-'+index,sourceIds:[source.id]}));
  game.candidates=aliases;game.health=health;game.watchable=true;
  game.workingChoiceCount=10;
  game.sources=[{sourceId:source.id,health,groupedEvidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:aliases.map(row=>row.id),health}}];
  game.sourceLinks=game.sourceLinks.filter(row=>row.sourceId===source.id).map(row=>({...row,health,evidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:aliases.map(row=>row.id)}}));
  snapshot.games=[game];snapshot.sources=[source];
  source.links=game.sourceLinks.map(row=>({...row,gameId:game.gameId,league:game.league,classification:{kind:'league',league:game.league}}));
  source.summary={status:'parsed',attention:false,health,matchedGameCount:1,incomplete:false};
  source.scopes=source.scopes.map(row=>({...row,summary:source.summary}));
  source.workingChoiceCount=10;
  snapshot.overview=['all','nfl','ncaaf','nba','wnba','nhl','mlb','f1','nascar-cup','nascar-truck','motogp','motorsport','ufc','boxing','wwe','tna','aew','wrestling'].map(scope=>({scope,gameCount:1,unclassifiedGameCount:0,health,scheduleComplete:true}));
  if(scenario==='grouped'){
    const total={...health,counts:{...health.counts,available:2},status:{kind:'available',count:2}};
    game.candidates=[aliases[0],aliases[9]];game.health=total;game.workingChoiceCount=2;
    game.sources=[{sourceId:source.id,health:total,groupedEvidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:[aliases[9].id],health}}];
    const original=game.sourceLinks[0];
    game.sourceLinks=[original,{...original,url:original.url+'?second-page=1'}].map(link=>({...link,health,
      evidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:[aliases[9].id]}}));
    source.links=game.sourceLinks.map(link=>({...link,gameId:game.gameId,league:game.league,classification:{kind:'league',league:game.league}}));
    source.summary={...source.summary,health:total};source.scopes=source.scopes.map(row=>({...row,summary:source.summary}));
    snapshot.overview=snapshot.overview.map(row=>({...row,health:total}));
  }
  window.fetch=async()=>({ok:true,json:async()=>snapshot});
  const host=document.createElement('div');document.body.append(host);
  const root=createRoot(host);
  const watched=[];
  const expect=(condition,message)=>{if(!condition)throw new Error(message+'; UI: '+host.textContent);};
  try{
    await act(async()=>{root.render(<SourceInventory gameIds={[]} onWatch={(gameId,candidateId)=>watched.push({gameId,candidateId})}/>);await new Promise(resolve=>setTimeout(resolve,30));});
    await act(async()=>{await new Promise(resolve=>setTimeout(resolve,30));});
    expect(!host.querySelector('[role="alert"]'),'The native snapshot must pass the required schema');
    const sourceSummary=host.querySelector('.source-inventory-source-list details summary');
    if(scenario==='grouped'){
      expect(sourceSummary?.textContent.includes('2 playable'),'Source total must retain both working routes');
      await act(async()=>{sourceSummary.click();await new Promise(resolve=>setTimeout(resolve,30));});
      const listing=host.querySelector('.source-inventory-source-games summary');
      expect(listing,'Grouped source listing must be rendered');
      await act(async()=>{listing.click();await new Promise(resolve=>setTimeout(resolve,30));});
      const evidence=host.querySelector('.source-inventory-evidence[data-state="collected"]')?.textContent;
      expect(evidence?.startsWith('1 available feed · Collected'),'Grouped collection evidence must use its native reference subset');
      return {source:sourceSummary.textContent,evidence};
    }
    expect(sourceSummary?.textContent.includes('1 playable'),'Ten aliases of one physical route must display one available feed');
    const overview=host.querySelector('.source-inventory-overview strong');
    expect(overview?.textContent==='1','The overview must display the native physical-route total');
    const gamesButton=[...host.querySelectorAll('button')].find(button=>button.textContent==='Games');
    await act(async()=>gamesButton.click());
    expect(host.querySelector('.source-inventory-game-list summary')?.textContent.includes('10 playable feeds'),'The game must count every feed the selector lists');
    await act(async()=>{host.querySelector('.source-inventory-game-list summary').click();await new Promise(resolve=>setTimeout(resolve,30));});
    const watchButtons=[...host.querySelectorAll('button')].filter(button=>button.textContent==='Watch');
    const sourceLinks=[...host.querySelectorAll('.source-inventory-candidates a')].filter(link=>link.textContent==='Open source');
    expect(watchButtons.length===10&&sourceLinks.length===10,'A single physical-route count must retain all ten explicit Watch and Open source choices');
    await act(async()=>watchButtons[9].click());
    expect(watched[0]?.candidateId==='alias-9','Watch must preserve the exact explicit alias selection');
    const result={source:sourceSummary.textContent,overview:overview.textContent,game:host.querySelector('.source-inventory-game-list summary').textContent,aliases:aliases.length,watchChoices:watchButtons.length,watched};
    game.watchable=false;
    const reload=[...host.querySelectorAll('button')].find(button=>button.textContent==='Reload status');
    await act(async()=>{reload.click();await new Promise(resolve=>setTimeout(resolve,30));});
    expect(![...host.querySelectorAll('button')].some(button=>button.textContent==='Watch'),'Native watchable false must remove Watch even while candidate aliases remain playable');
    expect(host.querySelectorAll('.source-inventory-candidates a').length===10,'Native watchability must preserve separate Open source links');
    return {...result,nativeWatchableHonored:true};
  }finally{await act(async()=>root.unmount());host.remove();}
};
`);
const bundle=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':JSON.stringify('development')},
  resolve:{alias:{'@':process.cwd()}},plugins:[{name:'native-policy-ui-image',enforce:'pre',resolveId(id){if(id==='next/image')return '\0fixture-image';},load(id){if(id==='\0fixture-image')return 'import React from "react";export default function Image({unoptimized,...props}){return React.createElement("img",props)}';}}],
  build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'NativePolicyUiProbe'}}});
const output=(Array.isArray(bundle)?bundle[0]:bundle).output.find(row=>row.type==='chunk');
assert.ok(output);
async function runPrivateFixture(code,scenario){
  const {BrowserWindow,session}=process.mainModule.require('electron');
  if(!BrowserWindow.getAllWindows().some(window=>window.isVisible()&&/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL())))
    throw new Error('Wait for the shared Electron main window before attaching a fixture.');
  const own=session.fromPartition('native-policy-ui-'+crypto.randomUUID());
  own.protocol.handle('https',()=>new Response('<!doctype html><html><body></body></html>',{headers:{'content-type':'text/html'}}));
  const fixture=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{session:own,contextIsolation:true,sandbox:true}});
  try{await fixture.loadURL('https://native-policy-ui.invalid/');await fixture.webContents.executeJavaScript(code,true);return await fixture.webContents.executeJavaScript('window.runNativePolicyUiProbe('+JSON.stringify(scenario)+')',true);}
  finally{fixture.destroy();own.protocol.unhandle('https');}
}
const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
assert.ok(targets[0],'Parent must provide the existing Electron main inspector on 9331');
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Native policy UI fixture timed out')),45_000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:'('+runPrivateFixture.toString()+')('+JSON.stringify(output.code)+','+JSON.stringify(process.argv.includes('--grouped')?'grouped':'aliases')+')',awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(resolve(directory,(process.argv.includes('--grouped')?'ui-grouped-':'ui-alias-')+(process.argv[2]??'result')+'.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}finally{socket.close();}
