import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'vite';
import {PlaybackSchema} from '../lib/football/shared.ts';

function fixturePlayback(gameId,candidates,candidateId,session={
  id:crypto.randomUUID(),gameId,candidateId,generation:1,state:'active',graceEndsAt:null,
}){
  const selected=candidates.find(candidate=>candidate.id===candidateId)??null;
  return PlaybackSchema.parse({session,candidates,canSwitch:true,selected,
    selectableCandidateIds:candidates.map(candidate=>candidate.id),display:{kind:'playing'}});
}

if(process.argv.includes('--schema-only')){
  const candidates=['primary-401','backup-401'].map(id=>({id,gameId:'401',label:id,sourceIds:['sportsurge'],observedAt:Date.now(),
    availability:{kind:'playable',checkedAt:Date.now(),proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}}));
  const opened=fixturePlayback('401',candidates,'backup-401');
  assert.match(opened.session.id,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(opened.session.candidateId,'backup-401');
  assert.equal(PlaybackSchema.parse({...opened,session:{...opened.session,candidateId:'primary-401',generation:2}}).session.candidateId,'primary-401');
  assert.deepEqual(PlaybackSchema.parse(opened).candidates.map(candidate=>candidate.id),['primary-401','backup-401']);
  console.log('Playback fixture POST, PATCH and GET payloads pass the real PlaybackSchema; session IDs are UUIDs.');
  process.exit(0);
}

const label=process.argv[2]??'watch';
assert.match(label,/^[a-z0-9-]+$/);
const directory=resolve('.desktop-runtime/feed-fixes/ui-watch');
await mkdir(directory,{recursive:true});
const probe=String.raw`
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import Home from '/app/page.tsx';
import {productBoard,sourcesSnapshot,candidates as sampleCandidates} from '/.storybook/fixtures.ts';
import {PlaybackSchema,SourcesSnapshotSchema} from '/lib/football/shared.ts';

${fixturePlayback.toString()}

globalThis.IS_REACT_ACT_ENVIRONMENT=true;
let clock=Date.now(),serial=0;
const timers=new Map(),storage=new Map(),sessions=new Map(),openRequests=[];
Object.defineProperty(window,'localStorage',{value:{getItem:key=>storage.get(key)??null,setItem:(key,value)=>storage.set(key,value)}});
storage.set('sunday-room:v1',JSON.stringify({slots:['401','402',null,null],layout:'quad',volume:70}));
const schedule=(callback,delay=0,interval=0)=>{
  const id=++serial;timers.set(id,{callback,at:clock+Math.max(1,delay),interval,
    createdAt:new Error().stack?.split('\n').slice(2,6).join('\n')});return id;
};
globalThis.setTimeout=(callback,delay)=>schedule(callback,delay);
globalThis.setInterval=(callback,delay)=>schedule(callback,delay,delay);
globalThis.clearTimeout=globalThis.clearInterval=id=>timers.delete(id);
async function advance(milliseconds){
  const target=clock+milliseconds;
  for(let count=0;count<2000;count++){
    const next=[...timers].sort((a,b)=>a[1].at-b[1].at)[0];
    if(!next||next[1].at>target){clock=target;return;}
    const [id,timer]=next;clock=timer.at;
    if(timer.interval)timer.at+=timer.interval;else timers.delete(id);
    await act(async()=>timer.callback());
  }
  throw new Error('Watch fixture timers did not settle');
}
const games=['401','402','403','404','405'].map(id=>({...productBoard.games[0],id,name:'Watch fixture '+id}));
const board={...productBoard,games};
const candidatesFor=gameId=>['primary','backup'].map(name=>({...sampleCandidates[0],gameId,id:name+'-'+gameId,label:name+' '+gameId}));
const twoAvailableHealth={counts:{available:2,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0},
  status:{kind:'available',count:2},nextRetryAt:null};
const tenAvailableHealth={counts:{available:10,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0},
  status:{kind:'available',count:10},nextRetryAt:null};
const snapshot=structuredClone(sourcesSnapshot);
snapshot.windowStartAt=snapshot.at-1800000;
snapshot.games=games.map(game=>({...snapshot.games[0],gameId:game.id,name:game.name,date:game.date,
  candidates:candidatesFor(game.id),workingChoiceCount:2,freeChoiceCount:2,
  health:twoAvailableHealth,watchable:true,sources:[{sourceId:'sportsurge',health:twoAvailableHealth,
    groupedEvidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:candidatesFor(game.id).map(candidate=>candidate.id),health:twoAvailableHealth}}],
  feeds:{kind:'feeds',discovered:2,mediaVerified:2,decoded:2,checking:0},
  sourceLinks:[{...snapshot.games[0].sourceLinks[0],title:game.name,url:'https://source.example/'+game.id,
    evidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:candidatesFor(game.id).map(candidate=>candidate.id)},
    health:twoAvailableHealth}],
}));
snapshot.sources[0].links=snapshot.games.map(game=>({...snapshot.sources[0].links[0],gameId:game.gameId,title:game.name,
  url:'https://source.example/'+game.gameId,evidence:{kind:'collected',checkedAt:snapshot.at,candidateIds:game.candidates.map(candidate=>candidate.id)},
  health:twoAvailableHealth}));
snapshot.sources[0].workingChoiceCount=10;
snapshot.sources[0].summary={...snapshot.sources[0].summary,health:tenAvailableHealth,matchedGameCount:5};
snapshot.sources[0].scopes[0].summary={...snapshot.sources[0].scopes[0].summary,health:tenAvailableHealth,matchedGameCount:5};
snapshot.overview=snapshot.overview.map(row=>row.scope==='all'||row.scope==='nfl'?{
  ...row,gameCount:5,health:tenAvailableHealth}:row);
SourcesSnapshotSchema.parse(snapshot);
window.fetch=async(path,options={})=>{
  const url=new URL(typeof path==='string'?path:path.url,location.origin);
  let payload;
  if(url.pathname==='/api/games')payload=board;
  else if(url.pathname==='/api/sources')payload=url.searchParams.get('view')==='room'?{
    revision:1,collecting:false,games:snapshot.games.map(game=>({gameId:game.gameId,candidates:game.candidates,pending:false,
      health:game.health,watchable:game.watchable})),
  }:snapshot;
  else if(url.pathname==='/api/playback'){
    const body=options.body?JSON.parse(options.body):null;
    if(options.method==='POST'){
      openRequests.push(body);
      const selected=body.initialCandidateId??'primary-'+body.gameId;
      payload=fixturePlayback(body.gameId,candidatesFor(body.gameId),selected);
      sessions.set(payload.session.id,payload.session);
    }else if(options.method==='PATCH'){
      const session=sessions.get(body.sessionId);
      if(!session)throw new Error('Unknown fixture playback session');
      if(body.candidateId){session.candidateId=body.candidateId;session.generation++;}
      payload=fixturePlayback(session.gameId,candidatesFor(session.gameId),session.candidateId,session);
    }else if(options.method==='DELETE'){sessions.delete(url.searchParams.get('session'));payload={};}
    else{
      const session=sessions.get(url.searchParams.get('session'));
      if(!session)throw new Error('Unknown fixture playback poll');
      payload=fixturePlayback(session.gameId,candidatesFor(session.gameId),session.candidateId,session);
    }
    if(options.method!=='DELETE')payload=PlaybackSchema.parse(payload);
  }else throw new Error('Unexpected fixture request '+url.pathname);
  return {ok:true,status:200,headers:new Headers({'content-type':'application/json'}),
    json:async()=>structuredClone(payload),body:{cancel:async()=>{}}};
};
const expect=(condition,message)=>{if(!condition)throw new Error(message);};
const click=async element=>{
  expect(element,'Expected an interactive control');
  await act(async()=>{element.dispatchEvent(new MouseEvent('mousedown',{button:0,bubbles:true}));element.click();});
  await advance(40);
};
const player=gameId=>document.querySelector('.game-tile[data-game-id="'+gameId+'"] [data-watch-player]');
const playerState=gameId=>{
  const element=player(gameId);expect(element,'The requested game must have a player: '+JSON.stringify({gameId,openRequests,ui:document.body.textContent.slice(-1800)}));
  return {candidate:element.dataset.candidate,session:element.dataset.session,playing:element.dataset.playing,
    audible:element.dataset.audible,volume:element.dataset.volume};
};
async function inventoryGame(gameId){
  if(!document.querySelector('[role="dialog"]'))await click(document.querySelector('[aria-label="Room settings"]'));
  await click([...document.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent.trim()==='Sources'));
  await click([...document.querySelectorAll('.source-inventory button')].find(button=>button.textContent.trim()==='Games'));
  const detail=[...document.querySelectorAll('.source-inventory-game-list > details')].find(detail=>detail.querySelector('summary strong')?.textContent==='Watch fixture '+gameId);
  expect(detail,'The inventory must display the requested fixture game');
  if(!detail.open)await click(detail.querySelector('summary'));
  return detail;
}
async function watchRow(gameId,candidateId){
  const game=await inventoryGame(gameId);
  const link=[...game.querySelectorAll('.source-inventory-candidates a')].find(link=>new URL(link.href).searchParams.get('candidateId')===candidateId);
  expect(link,'Each playable feed must retain its published source link');
  const row=link.closest('li'),watch=[...row.querySelectorAll('button')].find(button=>button.textContent.trim()==='Watch');
  expect(watch&&link.textContent.trim()==='Open source','Available feeds must expose separate Watch and Open source controls');
  expect(link.target==='_blank','Open source must remain an external source action');
  return {row,link,watch};
}
async function verifyLeagueSelector(){
  await click(document.querySelector('[aria-label="Room settings"]'));
  await click([...document.querySelectorAll('[role="tab"]')].find(tab=>tab.textContent.trim()==='Sources'));
  const select=document.querySelector('.source-inventory-leagues select[aria-label="League"]');
  expect(select&&select.value==='nfl','The league filter must use a native select with the selected room league');
  const height=select.closest('label').getBoundingClientRect().height;
  expect(height>0&&height<=56,'The league selector must fit in one compact row: '+height);
  const search=()=>document.querySelector('.source-inventory-filters input[type="search"]');
  const changeLeague=async value=>{await act(async()=>{select.value=value;select.dispatchEvent(new Event('change',{bubbles:true}));});};
  const changeSearch=async value=>{await act(async()=>{
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(search(),value);
    search().dispatchEvent(new Event('input',{bubbles:true}));
  });};
  await changeSearch('no-matching-source');
  expect(document.querySelectorAll('.source-inventory-source-list > details').length===0,'The source filter must narrow the NFL results');
  await changeLeague('all');
  expect(select.value==='all'&&search().value===''&&document.querySelectorAll('.source-inventory-source-list > details').length===1,
    'All leagues must use their own source filter and results');
  await changeSearch('Sportsurge');
  expect(select.value==='all','Changing filters must preserve the selected league');
  await changeLeague('nfl');
  expect(search().value==='no-matching-source'&&document.querySelectorAll('.source-inventory-source-list > details').length===0,
    'Returning to NFL must restore its source filter');
  await changeSearch('');
  expect(document.querySelectorAll('.source-inventory-source-list > details').length===1,'Clearing the NFL filter must restore its sources');
  expect(document.querySelectorAll('.source-inventory-overview').length===1,'The selected league must render one inventory overview');
  await click(document.querySelector('[data-slot="dialog-close"]'));
  return height;
}
window.runFeedWatchProbe=async()=>{
  const host=document.createElement('div');document.body.append(host);const root=createRoot(host);
  let primaryError;
  try{
    await act(async()=>root.render(<Home/>));await advance(250);
    expect(playerState('401').candidate==='primary-401','The existing tile must start on its initial feed');
    const leagueSelectorHeight=await verifyLeagueSelector();
    const sibling=playerState('402');
    await click(player('401').querySelector('[data-toggle-playing]'));
    await click(player('401').querySelector('[data-toggle-audible]'));
    await click(player('401').querySelector('[data-set-volume]'));
    const before=playerState('401');
    expect(before.playing==='false'&&before.audible==='true'&&before.volume==='33','The fixture must establish paused playback and chosen audio');
    const first=await watchRow('401','backup-401');
    let sourceClicks=0;
    const intercept=event=>{if(event.target.closest('a')===first.link){event.preventDefault();sourceClicks++;}};
    document.addEventListener('click',intercept,true);
    const requestsBeforeSource=openRequests.length;
    try{await click(first.link);}finally{document.removeEventListener('click',intercept,true);}
    expect(sourceClicks===1&&openRequests.length===requestsBeforeSource,'Open source must not replace playback');
    await click(first.watch);await advance(100);
    const switched=playerState('401');
    expect(switched.candidate==='backup-401','Watch must select the exact inventory candidate in an already-open tile');
    expect(switched.playing===before.playing&&switched.audible===before.audible&&switched.volume===before.volume,'Switching feeds must preserve playback, audio, and volume');
    expect(playerState('402').session===sibling.session,'Watching a feed must not remount another game');
    expect(openRequests.at(-1).initialCandidateId==='backup-401','The selected candidate must reach the real playback open request');
    const select=document.querySelector('.game-tile[data-game-id="401"] .provider-player select');
    await act(async()=>{select.value='primary-401';select.dispatchEvent(new Event('change',{bubbles:true}));});await advance(100);
    expect(playerState('401').candidate==='primary-401','The player must first switch away through its real server controls');
    await click((await watchRow('401','backup-401')).watch);await advance(100);
    expect(playerState('401').candidate==='backup-401','Repeating Watch must select the requested feed after an internal player switch');
    await click((await watchRow('403','backup-403')).watch);await advance(100);
    expect(playerState('403').candidate==='backup-403','Watch must add a new game on its requested candidate');
    await click((await watchRow('404','backup-404')).watch);await advance(100);
    expect(playerState('404').candidate==='backup-404','The fourth game must retain its requested candidate');
    const requestsAtCapacity=openRequests.length;
    await click((await watchRow('405','backup-405')).watch);await advance(100);
    expect(!player('405')&&document.querySelectorAll('.game-tile').length===4,'Watch must respect the four-game room limit');
    expect(openRequests.length===requestsAtCapacity,'A rejected fifth game must not open playback');
    expect(document.body.textContent.includes('Your room has four games'),'The full room must explain why Watch cannot add a game');
    return {leagueSelectorHeight,leagueFiltersPreserved:true,existingCandidate:switched.candidate,preservedPlayback:switched.playing,preservedAudio:switched.audible,
      preservedVolume:switched.volume,repeatedSelection:true,newCandidate:playerState('403').candidate,fourGameLimit:true,
      separateSourceClicks:sourceClicks,openRequests};
  }catch(error){primaryError=error;throw error;}
  finally{
    await act(async()=>root.unmount());await advance(2);host.remove();
    if(timers.size){
      const active=[...timers].map(([id,timer])=>({id,at:timer.at,remaining:timer.at-clock,interval:timer.interval,
        callback:timer.callback.name||timer.callback.toString().slice(0,240),createdAt:timer.createdAt}));
      const cleanupError=new Error('Unmount must clear fixture timers: '+JSON.stringify(active));
      if(primaryError)throw new AggregateError([primaryError,cleanupError],primaryError.message+'; cleanup also failed: '+cleanupError.message);
      throw cleanupError;
    }
  }
};
`;
const entry=resolve(directory,'probe.jsx');
await writeFile(entry,probe);
let mediaBoundaryResolved=false;
const bundle=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':JSON.stringify('development'),'process.env':'{}'},
  resolve:{alias:{'@':process.cwd()}},
  plugins:[{name:'feed-watch-boundaries',enforce:'pre',resolveId(id,importer){
    if(['next/image','next/link','next/dynamic'].includes(id))return '\0'+id;
    if(id==='./managed-player'&&importer?.replaceAll('\\','/').endsWith('/components/browser-provider-player.tsx')){
      mediaBoundaryResolved=true;return '\0feed-watch-managed';
    }
  },load(id){
    if(id==='\0next/image')return 'import React from "react";export default function Image({unoptimized,...props}){return React.createElement("img",props)}';
    if(id==='\0next/link')return 'import React from "react";export default function Link(props){return React.createElement("a",props)}';
    if(id==='\0next/dynamic')return 'import React,{lazy,Suspense} from "react";export default function dynamic(load,options={}){const Component=lazy(()=>load().then(defaultExport=>({default:defaultExport})));return props=>React.createElement(Suspense,{fallback:options.loading?React.createElement(options.loading):null},React.createElement(Component,props));}';
    if(id==='\0feed-watch-managed')return `import React from 'react';export function ManagedPlayer(props){
      const url=new URL(props.feed.url,location.origin);return React.createElement('div',{'data-watch-player':'',
        'data-candidate':url.searchParams.get('candidate'),'data-session':url.searchParams.get('session'),
        'data-playing':String(props.playing),'data-audible':String(props.audible),'data-volume':String(props.volume)},
        React.createElement('button',{'data-toggle-playing':'',onClick:()=>props.onPlayingChange(!props.playing)},'Toggle fixture playback'),
        React.createElement('button',{'data-toggle-audible':'',onClick:()=>props.onAudibleChange(!props.audible)},'Toggle fixture audio'),
        React.createElement('button',{'data-set-volume':'',onClick:()=>props.onVolumeChange(33)},'Set fixture volume'));}`;
  }}],build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'FeedWatchProbe'}},
});
const output=(Array.isArray(bundle)?bundle[0]:bundle).output.find(item=>item.type==='chunk');
assert.ok(output,'The real Home, inventory, and browser player must bundle');
assert.equal(mediaBoundaryResolved,true,'The Watch fixture must replace the final media renderer before attaching to Electron');
async function runPrivateFixture(code,styles){
  const {BrowserWindow,session}=process.mainModule.require('electron');
  const {randomUUID}=process.mainModule.require('node:crypto');
  const own=session.fromPartition('feed-watch-'+randomUUID());
  await own.protocol.handle('https',()=>new Response('<!doctype html><html><head><style>'+styles+'</style></head><body></body></html>',{headers:{'content-type':'text/html'}}));
  const fixture=new BrowserWindow({show:false,width:1200,height:900,webPreferences:{session:own,contextIsolation:true,sandbox:true}});
  try{
    await fixture.loadURL('https://feed-watch.invalid/');
    await fixture.webContents.executeJavaScript(code,true);
    return await fixture.webContents.executeJavaScript('window.runFeedWatchProbe()',true);
  }finally{fixture.destroy();own.protocol.unhandle('https');}
}
const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const styles=await readFile(resolve('app/globals.css'),'utf8');
assert.ok(targets[0],'The existing Electron main inspector must be running');
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Inventory Watch verification timed out')),45_000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${runPrivateFixture.toString()})(${JSON.stringify(output.code)},${JSON.stringify(styles)})`,awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(resolve(directory,label+'.json'),JSON.stringify(result,null,2)+'\n');
  console.log(JSON.stringify(result));
}catch(error){await writeFile(resolve(directory,label+'.json'),JSON.stringify({error:String(error)},null,2)+'\n');throw error;}
finally{socket.close();}
