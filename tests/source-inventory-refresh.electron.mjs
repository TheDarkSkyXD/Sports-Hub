import assert from 'node:assert/strict';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {build} from 'vite';
import {createFixtureCollector,SOURCES} from '../lib/football/adapters/sources.ts';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import {detailIdentity} from '../lib/football/domain/source-policy.ts';
import {SourcesSnapshotSchema} from '../lib/football/shared.ts';

async function apiFeedSnapshot(){
  const at=Date.parse('2026-10-08T21:10:00Z');
  const source=SOURCES.find(source=>source.id==='sportsbite');
  assert.ok(source);
  const collector=createFixtureCollector();
  const body=await readFile(new URL('./fixtures/broad-sources/sportsbite.json',import.meta.url),'utf8');
  const listing=collector.parseListings(source,body,at);
  assert.equal(listing.outcome,'parsed');
  const leagues=new Map([
    ['Dallas Cowboys vs Tampa Bay Buccaneers','nfl'],['Buffalo Sabres vs Dallas Stars','nhl'],
  ]);
  const observations=listing.observations.filter(observation=>leagues.has(observation.title));
  assert.equal(observations.length,2);
  const games=[],candidates=new Map(),details=[];
  const team=name=>({name,short:name,abbreviation:name,color:'112233',score:null});
  for(const observation of observations){
    assert.ok(observation.teams&&observation.kickoff,'The captured matchup must have teams and a start time');
    const league=leagues.get(observation.title);
    assert.ok(league,'The captured matchup must have a known schedule league');
    const game={id:observation.id,league,name:observation.title,date:new Date(observation.kickoff).toISOString(),
      home:team(observation.teams[0]),away:team(observation.teams[1]),status:'pre',lifecycle:'scheduled',detail:'Scheduled',redzone:false};
    const detail=await collector.readHtml(observation.url,new AbortController().signal);
    const players=await collector.resolvePlayers(game.id,observation,detail,new AbortController().signal);
    assert.ok(players.length>=2,'The captured API must resolve multiple published feeds');
    games.push(game);
    candidates.set(game.id,players.map(player=>({...player,gameId:game.id,sourceIds:[source.id],observedAt:at})));
    details.push({outcome:'resolved',observationId:observation.id,identity:detailIdentity(observation),generation:'fixture',
      at,players,nextEligibleAt:at+300000,event:{gameId:game.id,date:game.date}});
  }
  const states=[{kind:'unknown'},{kind:'checking',progress:{kind:'queued',since:at}},
    {kind:'checking',progress:{kind:'deferred',since:at,retryAt:at+30000,reason:'capacity',phase:'decode'}},
    {kind:'unavailable',checkedAt:at,retryAt:at+300000,reason:'playback'}];
  const availability=new Map([...candidates.values()].flatMap(rows=>rows.map((candidate,index)=>[candidate.id,states[index%states.length]])));
  const snapshot=sourceInventory({at,revision:1,lastDiscoveryAt:at,browserCollectorsAvailable:false,sources:[source],
    observations,games,candidates,details,availability:candidate=>availability.get(candidate.id),
    attempts:{[source.id]:{at,outcome:'parsed',count:observations.length,nextEligibleAt:at+300000}},
    sportsurgeCatalog:{current:null,lastComplete:null,previous:null},streameastCatalog:{current:null,lastComplete:null,previous:null}});
  SourcesSnapshotSchema.parse(snapshot);
  assert.equal(snapshot.sources[0].workingChoiceCount,0);
  assert.equal(snapshot.sources[0].freeChoiceCount,[...candidates.values()].flat().length);
  assert.ok(snapshot.sources[0].links.every(link=>link.evidence.kind==='collected'&&link.evidence.candidateIds.length>=2));
  assert.deepEqual(collector.fixtureRequests(),[],'This API fixture must use captured data without network reads');
  return snapshot;
}
const apiSnapshot=await apiFeedSnapshot();

async function piratecatSharedUrlSnapshot(){
  const at=Date.parse('2026-10-25T17:00:00Z'),source=SOURCES.find(source=>source.id==='piratecat');assert.ok(source);
  const body=await readFile(new URL('./fixtures/piratecat-source.json',import.meta.url),'utf8');
  const collector=createFixtureCollector();
  const observations=collector.parseListings(source,body,at).observations.filter(event=>event.league==='nfl').slice(0,2);
  assert.equal(observations.length,2);
  const games=[],candidates=new Map(),details=[];
  const team=name=>({name,short:name,abbreviation:name,color:'112233',score:null});
  for(const [index,event] of observations.entries()){
    assert.ok(event.teams&&event.kickoff);
    const game={id:String(401+index),league:'nfl',name:event.title,date:new Date(event.kickoff).toISOString(),
      home:team(event.teams[0]),away:team(event.teams[1]),status:'in',lifecycle:'live',detail:'Live',redzone:false};
    const players=await collector.resolvePlayers(game.id,event,body,new AbortController().signal);
    assert.equal(players.length,12);
    games.push(game);candidates.set(game.id,players.map(player=>({...player,gameId:game.id,sourceIds:[source.id],observedAt:at})));
    details.push({outcome:'resolved',observationId:event.id,generation:'fixture',identity:detailIdentity(event),
      at,players,nextEligibleAt:at+300000,event:{gameId:game.id,date:game.date}});
  }
  const snapshot=sourceInventory({at,revision:1,lastDiscoveryAt:at,browserCollectorsAvailable:false,sources:[source],
    observations,games,candidates,details,attempts:{[source.id]:{at,outcome:'parsed',count:2,nextEligibleAt:at+300000}},
    sportsurgeCatalog:{current:null,lastComplete:null,previous:null},streameastCatalog:{current:null,lastComplete:null,previous:null}});
  const published=snapshot.sources[0];
  published.links=published.links.map(link=>({...link,gameId:null,
    observationId:observations[games.findIndex(game=>game.id===link.gameId)].id}));
  assert.ok(published.links.every(link=>link.evidence.kind==='collected'&&link.evidence.candidateIds.length===12));
  published.links.push(structuredClone(published.links[0]));
  published.matchedGameCount=0;published.summary.matchedGameCount=0;published.unmatchedListingCount=2;
  for(const scope of published.scopes)scope.summary.matchedGameCount=0;
  snapshot.games=[];
  assert.deepEqual(collector.fixtureRequests(),[]);
  return snapshot;
}
const piratecatSnapshot=await piratecatSharedUrlSnapshot();

const directory=resolve('.scratch/verification/source-inventory-refresh');
await mkdir(directory,{recursive:true});
const entry=resolve(directory,'probe.jsx');
await writeFile(entry,String.raw`
import React,{act} from 'react';
import {createRoot} from 'react-dom/client';
import {SourceInventory} from '/components/source-inventory.tsx';
import {sourcesSnapshot} from '/.storybook/fixtures.ts';
import {SourcesSnapshotSchema} from '/lib/football/shared.ts';

globalThis.IS_REACT_ACT_ENVIRONMENT=true;
const pause=()=>new Promise(resolve=>nativeTimeout(resolve,0));
const nativeTimeout=globalThis.setTimeout;
let timerId=0,reads=0,pending=null,lastSignal=null;
const timers=new Map();
globalThis.setTimeout=(callback,delay=0)=>{const id=++timerId;timers.set(id,{callback,delay});return id;};
globalThis.clearTimeout=id=>timers.delete(id);
const expect=(condition,message)=>{if(!condition)throw new Error(message);};
let snapshot=structuredClone(sourcesSnapshot);
const health=available=>({counts:{available,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:available?0:1},
  status:available?{kind:'available',count:available}:{kind:'unavailable',checkedAt:snapshot.at,retryAt:snapshot.at+300000},nextRetryAt:null});
snapshot.sources=[snapshot.sources[0],{...structuredClone(snapshot.sources[0]),id:'fixture-second',name:'Second source'}];
snapshot.games=Array.from({length:30},(_,index)=>({...structuredClone(snapshot.games[0]),gameId:'game-'+index,name:'Game '+index}));
function updateHealth(first,second){
  snapshot.sources.forEach((source,index)=>{
    source.summary.health=health(index===0?first:second);
    source.scopes.forEach(scope=>scope.summary.health=source.summary.health);
  });
  snapshot.games.forEach((game,index)=>{
    const available=index===0?first:second;
    game.health=health(available);
    game.candidates.forEach((candidate,position)=>candidate.availability=position<available?
      {kind:'playable',checkedAt:snapshot.at,proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}:
      {kind:'unavailable',checkedAt:snapshot.at,retryAt:snapshot.at+300000,reason:'playback'});
  });
  snapshot.at++;
}
updateHealth(2,1);
SourcesSnapshotSchema.parse(snapshot);
window.fetch=(_url,options)=>{
  reads++;lastSignal=options.signal;
  return new Promise(resolve=>{pending=resolve;});
};
async function respond(ok=true){
  const resolve=pending;pending=null;
  await act(async()=>resolve({ok,json:async()=>structuredClone(snapshot)}));
}
async function poll(){
  const timer=[...timers].find(([,timer])=>timer.delay<60000);
  expect(timer,'An inventory poll must be scheduled');
  timers.delete(timer[0]);
  await act(async()=>timer[1].callback());
}
async function click(element){
  expect(element,'The requested control must exist');
  await act(async()=>{element.click();await pause();});
}
window.runInventoryRefreshProbe=async (scenario,apiSnapshot,piratecatSnapshot)=>{
  if(scenario==='api-feeds')snapshot=SourcesSnapshotSchema.parse(apiSnapshot);
  if(scenario==='piratecat-shared-url')snapshot=SourcesSnapshotSchema.parse(piratecatSnapshot);
  const errors=[],originalError=console.error;
  console.error=(...args)=>{if(/same key|unique.*key/i.test(args.join(' ')))errors.push(args.join(' '));originalError(...args);};
  if(scenario==='evidence'){
    const noCurrent={counts:{available:0,waiting:0,queued:0,active:0,deferred:0,scheduled:0,unavailable:0},
      status:{kind:'no-current-feed'},nextRetryAt:null};
    snapshot.sources[0].links[0].health=noCurrent;
    snapshot.sources[0].links[0].evidence.candidateIds=[];
    snapshot.games[0].sourceLinks[0].health=noCurrent;
    snapshot.games[0].sourceLinks[0].evidence.candidateIds=[];
    SourcesSnapshotSchema.parse(snapshot);
  }
  const host=document.createElement('div');document.body.append(host);
  const root=createRoot(host);
  const reload=()=>[...host.querySelectorAll('button')].find(button=>button.textContent==='Reload status');
  const rows=()=>[...host.querySelectorAll(scenario==='games'?'.source-inventory-game-list > details':'.source-inventory-source-list > details')];
  try{
    await act(async()=>root.render(<SourceInventory gameIds={[]}/>));
    await poll();
    expect(host.textContent.includes('Loading source inventory'),'The initial read must show loading feedback');
    await respond();
    expect(!host.querySelector('[role="alert"]'),'The fixture must pass the production snapshot schema');
    if(scenario==='piratecat-shared-url'){
      await click(rows()[0].querySelector('summary'));
      const cards=()=>[...rows()[0].querySelectorAll('.source-inventory-game-card')];
      const before=cards();
      for(const card of before)await click(card.querySelector('summary'));
      expect(before.length===2,'Two unmatched native IDs sharing one endpoint must render two cards; found '+before.length+'; duplicate-key warnings '+errors.length);
      const source=snapshot.sources[0],unique=source.links.filter((link,index,links)=>links.findIndex(row=>row.observationId===link.observationId)===index);
      const copied=[];
      Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async value=>copied.push(value)}});
      for(const [index,card] of before.entries()){
        expect(card.querySelector('summary').textContent.includes(unique[index].title),'Each card must retain its own matchup label');
        expect(card.querySelector('summary').textContent.includes('12 feeds found'),'Each unmatched event must retain its twelve collected channels');
        expect(card.querySelectorAll('li').length===1,'Repeated native IDs must not render duplicate listing rows');
        await click(card.querySelector('li button[title="Copy source link"]'));
      }
      expect(copied.length===2&&copied.every(url=>url===unique[0].url),'Copying must retain the exact shared API URL');
      const first=before[0],summary=first.querySelector('summary'),list=first.parentElement;
      list.style.cssText='height:60px;overflow:auto';summary.focus();list.scrollTop=40;
      const scrollTop=list.scrollTop;expect(scrollTop>0,'The event card list must be scrollable');
      snapshot.at++;snapshot.revision++;
      await poll();await respond();
      expect(cards().every((card,index)=>card===before[index]),'Refresh must preserve the two card identities and their order');
      expect(before.every(card=>card.open),'Refresh must preserve expanded event cards');
      expect(document.activeElement===summary,'Refresh must preserve the focused event summary');
      expect(list.scrollTop===scrollTop,'Refresh must preserve event-list scroll');
      expect(errors.length===0,'Shared endpoints must not produce React duplicate-key warnings');
      await poll();
      return {scenario,cards:2,feedsPerCard:12,duplicateRows:0,duplicateKeyWarnings:0,stableOrder:true,focused:true,expanded:true,copiedUrl:copied[0]};
    }
    if(scenario==='api-feeds'){
      const source=snapshot.sources[0];
      const assertCounts=(row,found,working)=>{
        expect(row.querySelector('summary').textContent.includes(found+' feeds found'),
          'The header must lead with the native published feed count');
        expect(row.querySelector('summary').textContent.includes(working+' playable'),
          'The header must keep working feeds separate from published feeds');
      };
      for(const league of ['nfl','nhl','all']){
        const select=host.querySelector('select[aria-label="League"]');
        await act(async()=>{select.value=league;select.dispatchEvent(new Event('change',{bubbles:true}));await pause();});
        const scope=source.scopes.find(scope=>scope.league===league);
        const found=league==='all'?source.freeChoiceCount:scope.feeds.discovered;
        assertCounts(rows()[0],found,0);
      }
      await click(rows()[0].querySelector('summary'));
      expect(rows()[0].querySelector('.source-settings-badge-fetched')?.textContent==='Fetched',
        'The existing green fetch badge must remain unchanged');
      const cards=[...rows()[0].querySelectorAll('.source-inventory-game-card')];
      expect(cards.length===snapshot.games.length,'All captured API events must be listed');
      for(const card of cards){
        await click(card.querySelector('summary'));
        const game=snapshot.games.find(game=>card.querySelector('summary').textContent.includes(game.name));
        assertCounts(card,game.freeChoiceCount,0);
        const feeds=card.querySelector('.source-inventory-candidates');
        for(const candidate of game.candidates)expect(feeds.textContent.includes(candidate.label),
          'Every API-returned feed must be listed before playback proof');
        for(const summary of feeds.querySelectorAll('.source-inventory-feed-details > summary'))await click(summary);
        const evidence=card.querySelector('.source-inventory-evidence[data-state="found"]');
        expect(evidence?.textContent.startsWith(game.candidates.length+' feeds found'),
          'Collected API feed evidence must stay neutral until playback verification');
        expect(getComputedStyle(evidence).color!=='rgb(126, 221, 158)','Feeds that are not in the feed selector must not render green');
        expect(evidence.textContent.includes('Collected '),'Collection evidence must retain its collection timestamp');
        expect(!/available feeds|working feeds|Checking playback|Checks queued/.test(evidence.textContent),
          'Collection success must not claim playback proof or absorb playback progress');
        expect(feeds.textContent.includes('Waiting for first playback check'),'Unknown feeds must retain their playback status');
        expect(feeds.textContent.includes('Playback check scheduled'),'Queued feeds must retain their playback status');
        expect(!feeds.textContent.includes('Last success'),'API responses must not manufacture decoded-video proof');
        if(game.candidates.some(candidate=>candidate.availability.kind==='checking'&&candidate.availability.progress.kind==='deferred')){
          expect(feeds.textContent.includes('Check incomplete'),'Deferred playback checks must remain visible');
          expect(feeds.textContent.includes('checks incomplete'),'Playback progress must remain separate from green collection evidence');
        }
      }
      expect(snapshot.games.every(game=>game.feeds.kind==='feeds'&&game.feeds.decoded===0),
        'The native fixture must keep decoded proof at zero');
      await poll();
      return {scenario,publishedFeeds:source.freeChoiceCount,workingFeeds:0,neutralCollection:true,scopedCounts:true,allFeedsListed:true};
    }
    if(scenario==='evidence'){
      await click(rows()[0].querySelector('summary'));
      await click(rows()[0].querySelector('.source-inventory-game-card summary'));
      expect(rows()[0].querySelector('.source-inventory-evidence')?.textContent.includes('No feeds in the current collection'),
        'A collected link with no current candidates must describe the current collection');
      await click([...host.querySelectorAll('button')].find(button=>button.textContent==='Games'));
      const game=host.querySelector('.source-inventory-game-list > details');
      await click(game?.querySelector('summary'));
      expect(game.querySelector('.source-inventory-candidates')?.textContent.includes('Playable feeds'),
        'The fixture must retain a playable feed for the game');
      await click(game.querySelector('.source-status-row > summary'));
      expect(game.querySelector('.source-status-row .source-inventory-evidence')?.textContent.includes('No feeds in the current collection'),
        'The game link must not contradict its retained working feed');
      await poll();
      return {scenario,retainedWorkingFeed:true,currentCollectionLabel:true};
    }
    if(scenario==='controls'){
      reload().focus();
      await poll();
      expect(!reload().disabled,'Reload status must stay enabled during a background read');
      expect(document.activeElement===reload(),'A background read must preserve focused Reload');
      await click(reload());await click(reload());
      expect(reads===2,'Repeated Reload clicks must share the pending background read');
      await respond(false);
      expect(host.querySelector('[role="alert"]')?.textContent.includes('unavailable'),'A failed refresh must report real unavailability');
      expect(rows().length===2,'A failed refresh must preserve the last successful inventory');
      await click(reload());
      expect(host.querySelector('[role="alert"]'),'A pending retry must retain the error until a successful response');
      await respond();
      expect(!host.querySelector('[role="alert"]'),'A successful refresh must clear the error');
      await poll();
      return {scenario,reads,reloadEnabled:true,coalesced:true,failedRefreshVisible:true};
    }
    if(scenario==='games')await click([...host.querySelectorAll('button')].find(button=>button.textContent==='Games'));
    const before=rows(),first=before[0],summary=first.querySelector('summary');
    await click(summary);
    const list=first.parentElement;
    list.style.cssText='height:120px;overflow:auto';
    summary.focus();
    list.scrollTop=80;
    const scrollTop=list.scrollTop;
    expect(scrollTop>0,'The fixture list must be scrollable');
    updateHealth(0,4);
    await poll();await respond();
    expect(rows().every((row,index)=>row===before[index]),scenario+' rows must keep their order when availability changes');
    expect(first.open,'A background update must preserve expanded details');
    expect(document.activeElement===summary,'A background update must preserve focused details');
    expect(list.scrollTop===scrollTop,'A background update must preserve list scroll');
    expect(summary.textContent.includes('0 playable'),'The preserved row must show updated playable counts');
    await poll();
    return {scenario,reads,stableOrder:true,expanded:true,focused:true,scrollTop,updatedCounts:true};
  }finally{
    await act(async()=>root.unmount());
    console.error=originalError;
    expect(lastSignal?.aborted,'Unmount must abort the pending read');
    expect(timers.size===0,'Unmount must clear polling and clock timers');
    host.remove();
  }
};
`);
const result=await build({configFile:false,logLevel:'error',define:{'process.env.NODE_ENV':JSON.stringify('development'),'process.env':'{}'},
  resolve:{alias:{'@':process.cwd()}},build:{write:false,minify:false,lib:{entry,formats:['iife'],name:'InventoryRefreshProbe'}}});
const output=(Array.isArray(result)?result[0]:result).output.find(item=>item.type==='chunk');
assert.ok(output);
async function runPrivateFixture(code,scenario,apiSnapshot,piratecatSnapshot){
  const {BrowserWindow,session}=process.mainModule.require('electron');
  if(!BrowserWindow.getAllWindows().some(window=>!window.isDestroyed()&&/^http:\/\/127\.0\.0\.1:\d+\/$/.test(window.webContents.getURL())))
    throw new Error('The shared main room must be ready before attaching a private fixture');
  const {randomUUID}=process.mainModule.require('node:crypto');
  const own=session.fromPartition('source-refresh-'+randomUUID());
  await own.protocol.handle('https',()=>new Response('<!doctype html><html><body></body></html>',{headers:{'content-type':'text/html'}}));
  const fixture=new BrowserWindow({show:false,width:1000,height:800,webPreferences:{session:own,contextIsolation:true,sandbox:true}});
  try{
    await fixture.loadURL('https://source-refresh.invalid/');
    await fixture.webContents.executeJavaScript(code,true);
    return await fixture.webContents.executeJavaScript('window.runInventoryRefreshProbe('+JSON.stringify(scenario)+','+JSON.stringify(apiSnapshot)+','+JSON.stringify(piratecatSnapshot)+')',true);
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
  const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(new Error('Inventory refresh check timed out'));},20000);
  pending.set(id,{resolve,reject,timer});
  socket.send(JSON.stringify({id,method:'Runtime.evaluate',params:{expression,awaitPromise:true,returnByValue:true}}));
});
const results=[];
try{
  for(const scenario of process.argv.includes('--piratecat-only')?['piratecat-shared-url']:['api-feeds','controls','sources','games','evidence','piratecat-shared-url']){
    try{
      results.push(await evaluate('('+runPrivateFixture.toString()+')('+JSON.stringify(output.code)+','+JSON.stringify(scenario)+','+JSON.stringify(apiSnapshot)+','+JSON.stringify(piratecatSnapshot)+')'));
    }catch(error){results.push({scenario,error:String(error)});}
  }
  await writeFile(resolve(directory,'result.json'),JSON.stringify(results,null,2)+'\n');
  console.log(JSON.stringify(results));
  assert.ok(results.every(result=>!result.error),'Every inventory refresh scenario must pass');
}finally{socket.close();}
