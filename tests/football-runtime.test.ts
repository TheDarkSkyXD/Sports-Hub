import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { FootballStore } from '../lib/football/adapters/store.ts';
import { createFootballCoordinator } from '../lib/football/runtime/composition.ts';
import { reconcileSession } from '../lib/football/domain/lifecycle.ts';
import { command as workerCommand } from '../lib/football/runtime/client.ts';
import { SOURCES, parseListings, compatiblePlayers } from '../lib/football/adapters/sources.ts';
import { matchObservation } from '../lib/football/domain/matching.ts';
import { parseScoreboard } from '../lib/football/adapters/schedule.ts';
import type { Game, Session } from '../lib/football/shared.ts';

const kickoff = Date.parse('2026-09-26T16:00:00Z');
const team = (name:string,id:string) => ({id,name,short:name,abbreviation:name.slice(0,3),color:'112233',score:'0'});
const live:Game = {
  id:'100',league:'nfl',name:'Away at Home',date:new Date(kickoff).toISOString(),
  home:team('Home','espn:nfl:1'),away:team('Away','espn:nfl:2'),status:'in',lifecycle:'live',
  detail:'Q1',redzone:false,partitions:['nfl'],
};
const final:Game = {...live,status:'post',lifecycle:'final',detail:'Final',finalObservedAt:kickoff,graceEndsAt:kickoff+300000};

test('North Dakota historical listing reaches detail but an empty embed creates no playback',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-north-dakota-'));
  const path = join(dir,'state.sqlite');
  const at = Date.parse('2026-09-26T17:00:00Z');
  const [scheduled] = parseScoreboard({events:[{
    id:'401867858',date:new Date(at).toISOString(),status:{type:{state:'pre',name:'STATUS_SCHEDULED'}},competitions:[{competitors:[
      {homeAway:'home',team:{id:'155',displayName:'North Dakota Fighting Hawks',shortDisplayName:'North Dakota',abbreviation:'UND'}},
      {homeAway:'away',team:{id:'282',displayName:'Indiana State Sycamores',shortDisplayName:'Indiana State',abbreviation:'INST'}},
    ]}],
  }]},'ncaaf');
  const detailUrl = 'https://isportsurge.ws/watch/cfb/indiana-state-north-dakota/401867858';
  const listing = `<a href="${detailUrl}"><span class="team-name-event-row"><img alt="Indiana State Sycamores"></span><span class="team-name-event-row"><img alt="North Dakota Fighting Sioux"></span></a>`;
  const visited: string[] = [];
  const coordinator = createFootballCoordinator(path,{
    now:() => at,
    sources:[SOURCES[0]],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,time) => ({games:partition.id==='fcs' ? [{...scheduled,partitions:['fcs']}] : [],at:time,league:partition.league}),
    readHtml:async url => {
      visited.push(url);
      return url===SOURCES[0].url ? listing : `<time datetime="${new Date(at).toISOString()}"></time><iframe src="https://gooz.aapmains.net/new-stream-embed/"></iframe>`;
    },
  });
  try {
    await coordinator.refresh(true);
    let detailPublished=false;
    for (let attempt=0;!detailPublished && attempt<100;attempt++) {
      const saved=new DatabaseSync(path);
      try {detailPublished=!!saved.prepare('SELECT payload FROM details').get();}
      finally {saved.close();}
      if(detailPublished)break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(detailPublished,true,'the completed detail is saved before inspecting its outcome');
    const board = await coordinator.command({kind:'board'});
    assert.equal(board.kind,'board');
    assert.equal(visited.includes(detailUrl),true);
    const db = new DatabaseSync(path);
    try {
      const row = db.prepare('SELECT result FROM observations').get();
      assert.ok(row && typeof row.result === 'string');
      assert.deepEqual(JSON.parse(row.result),{kind:'matched',gameId:'ncaaf-401867858'});
      const detail = db.prepare('SELECT payload FROM details').get();
      assert.ok(detail && typeof detail.payload === 'string');
      assert.equal(JSON.parse(detail.payload).outcome,'unresolved');
    } finally { db.close(); }
    if (board.kind==='board') assert.equal(board.board.games.find(game => game.id==='ncaaf-401867858')?.sourceUrl,undefined);
    assert.deepEqual(await coordinator.command({kind:'open',gameId:'ncaaf-401867858',manual:false,requestId:'11111111-1111-4111-8111-111111111111'}),
      {kind:'error',status:404,message:'No playable server has been verified yet.',disposition:{kind:'reject'}});
  } finally {
    await coordinator.stop();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('catalog event pages are checked while browser catalogs avoid generic detail work',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-catalog-'));
  const path = join(dir,'state.sqlite');
  const at = Date.parse('2026-09-26T19:30:00Z');
  const florida:Game = {...live,id:'ncaaf-1',league:'ncaaf',name:'Ole Miss at Florida',date:new Date(at).toISOString(),
    home:team('Florida','espn:ncaaf:57'),away:team('Ole Miss','espn:ncaaf:145'),partitions:['fbs']};
  const georgia:Game = {...live,id:'ncaaf-2',league:'ncaaf',name:'Oklahoma at Georgia',date:new Date(at).toISOString(),
    home:team('Georgia','espn:ncaaf:61'),away:team('Oklahoma','espn:ncaaf:201'),partitions:['fbs']};
  const oldKickoff = at-5*3600000;
  const late:Game = {...live,id:'ncaaf-3',league:'ncaaf',name:'Utah State at Troy',date:new Date(oldKickoff).toISOString(),
    home:team('Troy Trojans','espn:ncaaf:2653'),away:team('Utah State Aggies','espn:ncaaf:328'),partitions:['fbs']};
  const tvapp = SOURCES.find(source => source.id==='tvapp');
  const sportsurge = SOURCES[0];
  const browserCatalog = SOURCES.find(source => source.id==='sportsurge-v2');
  assert.ok(tvapp && browserCatalog);
  const browserEventUrl='https://v2.sportsurge.net/watch-cfb-streams/florida-ole-miss';
  const seed=new FootballStore(path);
  seed.observe({id:'browser-catalog-fixture',sourceId:browserCatalog.id,url:browserEventUrl,title:'Florida vs Ole Miss',
    league:'ncaaf',teams:['Florida','Ole Miss'],kickoff:at,rawTime:'',observedAt:at,parserVersion:1},
    {kind:'matched',gameId:florida.id});
  seed.close();
  const catalog = JSON.stringify([
    {id:'florida-vs-ole-miss-2498829',title:'Florida vs Ole Miss',category:'american-football',date:at,
      teams:{home:{name:'Florida'},away:{name:'Ole Miss'}},sources:[{source:'admin',id:'ppv-ole-miss-rebels-at-florida-gators'}]},
    {id:'georgia-vs-oklahoma-2498830',title:'Georgia vs Oklahoma',category:'american-football',date:at,
      teams:{home:{name:'Georgia'},away:{name:'Oklahoma'}},sources:[{source:'admin',id:'ppv-oklahoma-sooners-at-georgia-bulldogs'}]},
    {id:'utah-state-troy-1739',title:'Utah State Aggies vs Troy Trojans',category:'american-football',date:oldKickoff,
      teams:{home:{name:'Utah State'},away:{name:'Troy'}},sources:[{source:'admin',id:'utah-state-troy'}]},
  ]);
  const detailUrl = 'https://isportsurge.ws/watch/cfb/florida-ole-miss/123';
  const listing = `<a href="${detailUrl}" datetime="${new Date(at).toISOString()}"><span class="team-name-event-row"><img alt="Florida"></span><span class="team-name-event-row"><img alt="Ole Miss"></span></a>`;
  const visited: string[] = [];
  const coordinator = createFootballCoordinator(path,{
    now:() => at,
    sources:[tvapp,sportsurge,browserCatalog],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,time) => ({games:partition.id==='fbs' ? [florida,georgia,late] : [],at:time,league:partition.league}),
    readHtml:async url => { visited.push(url); return url===tvapp.url ? catalog : url===sportsurge.url ? listing :
      url.startsWith('https://tvapp1.pk/watch/') ? '<main>Stream will be available shortly</main>' :
      '<iframe src="https://gooz.aapmains.net/new-stream-embed/123"></iframe>'; },
  });
  try {
    await coordinator.refresh(true);
    let rows: {payload:string;result:string}[] = [];
    for (let attempt=0;attempt<100;attempt++) {
      const db = new DatabaseSync(path);
      try { rows=db.prepare('SELECT payload,result FROM observations').all().flatMap(row =>
        typeof row.payload === 'string' && typeof row.result === 'string' ? [{payload:row.payload,result:row.result}] : []); }
      finally { db.close(); }
      if (rows.length>=5 && visited.includes(detailUrl) &&
        visited.filter(url=>url.startsWith('https://tvapp1.pk/watch/')).length===3) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.equal(rows.length,5);
    assert.equal(visited.includes(detailUrl),true);
    assert.equal(visited.filter(url=>url.startsWith('https://tvapp1.pk/watch/')).length,3);
    assert.equal(visited.includes(browserEventUrl),false);
    assert.equal(visited.includes(browserCatalog.url),false);
    const catalogRows = rows.filter(row => JSON.parse(row.payload).sourceId==='tvapp');
    assert.equal(catalogRows.length,3);
    assert.ok(catalogRows.every(row => JSON.parse(row.result).kind==='matched'));
    const fetched=visited.length;
    await coordinator.command({kind:'check-sources',gameIds:['ncaaf-1'],retry:false});
    await new Promise<void>(resolve=>setImmediate(resolve));
    const inventory=await coordinator.command({kind:'sources'});
    assert.equal(inventory.kind,'sources');
    if (inventory.kind==='sources') {
      assert.equal(inventory.snapshot.sources.find(source=>source.id==='tvapp')?.listingCount,3);
      assert.equal(inventory.snapshot.sources.find(source=>source.id==='tvapp')?.collectionMode,'compatible-feed-discovery');
      assert.equal(inventory.snapshot.games.find(game=>game.gameId==='ncaaf-1')?.sourceCount,2);
      assert.equal(inventory.snapshot.games.find(game=>game.gameId==='ncaaf-1')?.uniqueFeedCount,1);
      assert.equal(inventory.snapshot.games.find(game=>game.gameId==='ncaaf-2')?.uniqueFeedCount,0);
      assert.equal(JSON.stringify(inventory.snapshot).includes('ppv-ole-miss-rebels-at-florida-gators'),false);
    }
    assert.equal(visited.length,fetched);
    const board = await coordinator.command({kind:'board'});
    assert.equal(board.kind,'board');
    if (board.kind==='board') {
      assert.equal(board.board.games.find(game => game.id==='ncaaf-1')?.sourceUrl,'/play/ncaaf-1');
      assert.equal(board.board.games.find(game => game.id==='ncaaf-2')?.sourceUrl,undefined);
      assert.equal(board.board.games.find(game => game.id==='ncaaf-3')?.sourceUrl,undefined);
    }
    const opened = await coordinator.command({kind:'open',gameId:'ncaaf-1',manual:false});
    assert.equal(opened.kind,'playback');
    if (opened.kind==='playback') assert.deepEqual(opened.playback.candidates.map(candidate => candidate.id),['gooz-123']);
    assert.deepEqual(await coordinator.command({kind:'open',gameId:'ncaaf-2',manual:false}),
      {kind:'error',status:404,message:'No playable server has been verified yet.',disposition:{kind:'reject'}});
  } finally { await coordinator.stop(); rmSync(dir,{recursive:true,force:true}); }
});

test('the first fresh final timestamp survives restart and never extends the grace period',() => {
  const dir = mkdtempSync(join(tmpdir(),'football-store-'));
  const path = join(dir,'state.sqlite');
  try {
    const first = new FootballStore(path);
    first.setFinishedGameRetentionMinutes(5);
    first.savePartition('nfl',{games:[final],at:kickoff});
    first.close();
    const second = new FootballStore(path);
    second.savePartition('nfl',{games:[{...final,home:{...final.home,score:'7'}}],at:kickoff+120000});
    assert.equal(second.finals()[0].finalObservedAt,kickoff);
    assert.equal(second.finals()[0].graceEndsAt,kickoff+300000);
    assert.equal(second.finals()[0].home.score,'7');
    second.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('partition reads follow committed writes and cannot change the stored schedule',() => {
  const dir=mkdtempSync(join(tmpdir(),'football-partition-cache-'));
  const path=join(dir,'state.sqlite');
  const first=new FootballStore(path);
  first.setFinishedGameRetentionMinutes(5);
  const raw=new DatabaseSync(path);
  let firstClosed=false;
  try {
    assert.equal(first.partition('nfl'),undefined);
    const input={games:[{...live,home:{...live.home}}],at:kickoff};
    first.savePartition('nfl',input);
    input.games[0].home.score='99';
    const saved=first.partition('nfl');
    assert.ok(saved);
    assert.equal(saved.games[0].home.score,'0');
    assert.throws(()=>{saved.at=kickoff+1;},TypeError);
    assert.throws(()=>{saved.games[0].home.score='42';},TypeError);
    raw.exec("CREATE TRIGGER reject_partition BEFORE UPDATE ON partitions BEGIN SELECT RAISE(ABORT, 'partition-write-blocked'); END");
    assert.throws(()=>first.savePartition('nfl',{games:[final],at:kickoff+60_000}),/partition-write-blocked/);
    assert.equal(first.partition('nfl')?.at,kickoff);
    raw.exec('DROP TRIGGER reject_partition');
    first.savePartition('nfl',{games:[final],at:kickoff+120_000});
    const accepted=first.partition('nfl');
    assert.equal(accepted?.at,kickoff+120_000);
    assert.equal(accepted?.games[0].finalObservedAt,kickoff+120_000);
    assert.equal(accepted?.games[0].graceEndsAt,kickoff+420_000);
    first.close();
    firstClosed=true;
    assert.throws(()=>first.partition('nfl'));
    const reopened=new FootballStore(path);
    try {assert.deepEqual(reopened.partition('nfl'),accepted);}
    finally {reopened.close();}
  } finally {
    raw.close();
    if(!firstClosed)first.close();
    rmSync(dir,{recursive:true,force:true});
  }
});

test('a delayed schedule response starts final grace when the coordinator accepts it',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-delayed-final-'));
  let now = kickoff;
  const coordinator = createFootballCoordinator(join(dir,'state.sqlite'),{
    now:() => now,
    sources:[],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,at) => {
      if (partition.id==='nfl') now += 90000;
      return {games:partition.id==='nfl' ? [final] : [],at,league:partition.league};
    },
  });
  try {
    await coordinator.command({kind:'set-retention',minutes:5});
    await coordinator.refresh(true);
    const board = await coordinator.command({kind:'board'});
    assert.equal(board.kind,'board');
    if (board.kind==='board') {
      assert.equal(board.board.games[0].finalObservedAt,kickoff+90000);
      assert.equal(board.board.games[0].graceEndsAt,kickoff+390000);
    }
    const stored=new DatabaseSync(join(dir,'state.sqlite'),{readOnly:true});
    try {assert.equal(stored.prepare("SELECT json_extract(payload,'$.at') AS at FROM partitions WHERE id='nfl'").get()?.at,kickoff);}
    finally {stored.close();}
  } finally { await coordinator.stop(); rmSync(dir,{recursive:true,force:true}); }
});

test('source aliases become unusable when two games claim the same old ID',() => {
  const dir = mkdtempSync(join(tmpdir(),'football-alias-'));
  try {
    const store = new FootballStore(join(dir,'state.sqlite'));
    store.alias('source-123','100');
    assert.equal(store.aliases()['source-123'],'100');
    store.alias('source-123','200');
    assert.equal(store.aliases()['source-123'],undefined);
    store.alias('source-123','100');
    assert.equal(store.aliases()['source-123'],undefined);
    store.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('a draining session closes at its own deadline even when the schedule row disappears',() => {
  const session = {id:'1',gameId:'100',candidateId:'gooz-123',generation:2,state:'draining',graceEndsAt:kickoff+300000} satisfies Session;
  assert.equal(reconcileSession(session,undefined,kickoff+299999).state,'draining');
  assert.equal(reconcileSession(session,undefined,kickoff+300000).state,'closed');
});

test('only one SQLite writer can own the pipeline database',() => {
  const dir = mkdtempSync(join(tmpdir(),'football-owner-'));
  const path = join(dir,'state.sqlite');
  try {
    const first = new FootballStore(path);
    assert.throws(() => new FootballStore(path),/football-writer-already-active/);
    const script = "import { FootballStore } from './lib/football/adapters/store.ts'; new FootballStore(process.argv[1]).close();";
    const rival = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',script,path],{cwd:process.cwd(),encoding:'utf8'});
    assert.notEqual(rival.status,0);
    assert.match(rival.stderr,/football-writer-already-active/);
    first.close();
    const second = new FootballStore(path);
    second.close();
    const released = spawnSync(process.execPath,['--experimental-strip-types','--input-type=module','-e',script,path],{cwd:process.cwd(),encoding:'utf8'});
    assert.equal(released.status,0,released.stderr);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('active playback rejects stale failures, drains at final, then closes on the fixed deadline',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-runtime-'));
  let now = kickoff;
  let status:Game = live;
  let includeGame = true;
  let serial = 0;
  const listUrl = SOURCES[0].url;
  const detailUrl = 'https://isportsurge.ws/watch/nfl/away-home/123';
  const listing = `<a href="${detailUrl}" datetime="${new Date(kickoff).toISOString()}"><span class="team-name-event-row"><img alt="Away"></span><span class="team-name-event-row"><img alt="Home"></span></a>`;
  const observation = parseListings(SOURCES[0],listing,now).observations[0];
  assert.equal(observation.kickoff,kickoff,JSON.stringify(observation));
  assert.deepEqual(matchObservation(observation,[live],now),{kind:'matched',gameId:'100'});
  assert.equal(compatiblePlayers('100',observation,'<iframe src="https://gooz.aapmains.net/new-stream-embed/123"></iframe>',now).length,1);
  const coordinator = createFootballCoordinator(join(dir,'state.sqlite'),{
    now:() => now,
    sources:[SOURCES[0]],
    id:() => `00000000-0000-4000-8000-${String(++serial).padStart(12,'0')}`,
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,at) => ({games:partition.id==='nfl' && includeGame ? [status] : [],at,league:partition.league}),
    readHtml:async url => url===listUrl
      ? listing
      : '<iframe src="https://gooz.aapmains.net/new-stream-embed/123"></iframe>',
  });
  try {
    await coordinator.command({kind:'set-retention',minutes:5});
    await coordinator.refresh(true);
    const requestId = '11111111-1111-4111-8111-111111111111';
    let opened = await coordinator.command({kind:'open',gameId:'100',manual:false,requestId});
    for (let attempt=0;opened.kind==='error' && attempt<30;attempt++) {
      await coordinator.command({kind:'check-sources',gameIds:['100'],retry:false});
      await new Promise(resolve => setTimeout(resolve,10));
      opened = await coordinator.command({kind:'open',gameId:'100',manual:false,requestId});
    }
    assert.equal(opened.kind,'playback',JSON.stringify(opened));
    if (opened.kind !== 'playback') return;
    const session = opened.playback.session;
    const duplicate = await coordinator.command({kind:'open',gameId:'100',manual:false,requestId});
    assert.equal(duplicate.kind,'playback');
    if (duplicate.kind === 'playback') assert.equal(duplicate.playback.session.id,session.id);
    const otherViewer = await coordinator.command({kind:'open',gameId:'100',manual:false,requestId:'22222222-2222-4222-8222-222222222222'});
    assert.equal(otherViewer.kind,'playback');
    if (otherViewer.kind === 'playback') {
      assert.notEqual(otherViewer.playback.session.id,session.id);
      await coordinator.command({kind:'close',sessionId:otherViewer.playback.session.id});
    }
    const first = await coordinator.command({kind:'session',sessionId:session.id,generation:0,failure:true,retry:false});
    assert.equal(first.kind,'session');
    if (first.kind !== 'session') return;
    assert.equal(first.session.generation,1);
    const stale = await coordinator.command({kind:'session',sessionId:session.id,generation:0,failure:true,retry:false});
    assert.equal(stale.kind,'error');
    const exhausted = await coordinator.command({kind:'session',sessionId:session.id,generation:1,failure:true,retry:false});
    assert.ok(exhausted.kind==='session');
    assert.deepEqual(exhausted.display,{kind:'checking',retryAt:now+30000});
    const retried = await coordinator.command({kind:'session',sessionId:session.id,generation:1,failure:false,retry:true});
    assert.equal(retried.kind,'session');
    if (retried.kind !== 'session') return;
    assert.equal(retried.session.generation,2);
    const beforeFinal = await coordinator.command({kind:'session',sessionId:session.id,generation:2,failure:true,retry:false});
    assert.equal(beforeFinal.kind,'session');
    if (beforeFinal.kind === 'session') assert.equal(beforeFinal.session.generation,3);
    for (let heartbeat=0;heartbeat<Math.ceil(25*3600000/70000);heartbeat++) {
      now += 70000;
      const authorized = await coordinator.command({kind:'authorize',sessionId:session.id,candidateId:'gooz-123',generation:3});
      assert.equal(authorized.kind,'authorized');
    }
    const staleBoard = await coordinator.command({kind:'board'});
    assert.equal(staleBoard.kind,'board');
    if (staleBoard.kind === 'board') {
      assert.equal(staleBoard.board.games[0].id,'100');
      assert.equal(staleBoard.board.games[0].sourceUrl,undefined);
    }
    assert.equal((await coordinator.command({kind:'open',gameId:'100',manual:false})).kind,'error');
    now += 60000;
    status = final;
    await coordinator.refresh(true);
    const board = await coordinator.command({kind:'board'});
    assert.equal(board.kind,'board');
    if (board.kind === 'board') {
      assert.equal(board.board.games[0].lifecycle,'final',JSON.stringify(board.board.games[0]));
      assert.equal(board.board.games[0].sourceUrl,undefined);
    }
    assert.equal((await coordinator.command({kind:'open',gameId:'100',manual:false})).kind,'error');
    const drain = await coordinator.command({kind:'session',sessionId:session.id,generation:3,failure:false,retry:false});
    assert.equal(drain.kind,'session');
    if (drain.kind !== 'session') return;
    assert.equal(drain.session.state,'draining');
    assert.equal(drain.session.graceEndsAt,now+300000);
    const refreshed = await coordinator.command({kind:'session',sessionId:session.id,generation:3,failure:true,retry:false});
    assert.equal(refreshed.kind,'session');
    if (refreshed.kind === 'session') assert.equal(refreshed.session.generation,4);
    includeGame=false;
    await coordinator.refresh(true);
    const missing = await coordinator.command({kind:'session',sessionId:session.id,generation:4,failure:false,retry:false});
    assert.equal(missing.kind,'session');
    if (missing.kind === 'session') assert.equal(missing.session.graceEndsAt,drain.session.graceEndsAt);
    now += 300001;
    assert.equal((await coordinator.command({kind:'authorize',sessionId:session.id,candidateId:'gooz-123',generation:4})).kind,'error');
  } finally { await coordinator.stop(); rmSync(dir,{recursive:true,force:true}); }
});

test('automatic failover reaches the fourth source without heartbeats postponing the retry deadline',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-failover-'));
  let now = kickoff;
  const coordinator = createFootballCoordinator(join(dir,'state.sqlite'),{
    now:() => now,
    sources:[SOURCES[0]],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,at) => ({games:partition.id==='nfl' ? [live] : [],at,league:partition.league}),
    readHtml:async url => url===SOURCES[0].url
      ? `<a href="https://isportsurge.ws/watch/nfl/away-home/123" datetime="${new Date(kickoff).toISOString()}"><span class="team-name-event-row"><img alt="Away"></span><span class="team-name-event-row"><img alt="Home"></span></a>`
      : '<iframe src="https://gooz.aapmains.net/new-stream-embed/123"></iframe><button onclick="changeStream(124)"></button><button onclick="changeStream(125)"></button><button onclick="changeStream(126)"></button>',
  });
  try {
    await coordinator.refresh(true);
    for(let attempt=0;attempt<50;attempt++){
      const reply=await coordinator.command({kind:'sources'});
      const candidates=reply.kind==='sources'?reply.snapshot.games.find(row=>row.gameId==='100')?.candidates:undefined;
      if(candidates?.length===4&&candidates.every(candidate=>candidate.availability.kind==='playable'))break;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    let opened = await coordinator.command({kind:'open',gameId:'100',manual:false});
    for (let attempt=0;opened.kind==='error' && attempt<30;attempt++) {
      await coordinator.command({kind:'check-sources',gameIds:['100'],retry:false});
      await new Promise(resolve => setTimeout(resolve,10));
      opened = await coordinator.command({kind:'open',gameId:'100',manual:false});
    }
    assert.equal(opened.kind,'playback',JSON.stringify(opened));
    if (opened.kind !== 'playback') return;
    assert.equal(opened.playback.candidates.length,4);
    const sessionId = opened.playback.session.id;
    let generation = 0;
    for (let failed=0;failed<3;failed++) {
      const refreshed = await coordinator.command({kind:'session',sessionId,generation,failure:true,retry:false});
      assert.equal(refreshed.kind,'session');
      generation++;
      const next = await coordinator.command({kind:'session',sessionId,generation,failure:true,retry:false});
      if (failed<2) { assert.equal(next.kind,'session'); generation++; }
      else {
        assert.ok(next.kind==='session');
        assert.deepEqual(next.display,{kind:'checking',retryAt:now+30000});
      }
    }
    now += 29999;
    const early = await coordinator.command({kind:'session',sessionId,generation,failure:false,retry:false});
    assert.ok(early.kind==='session');
    assert.deepEqual(early.display,{kind:'checking',retryAt:kickoff+30000});
    now += 1;
    const fourth = await coordinator.command({kind:'session',sessionId,generation,failure:false,retry:false});
    assert.equal(fourth.kind,'session');
    if (fourth.kind !== 'session') return;
    assert.equal(fourth.session.candidateId,'gooz-126');
    generation = fourth.session.generation;
    assert.equal((await coordinator.command({kind:'session',sessionId,generation,failure:true,retry:false})).kind,'session');
    generation++;
    const exhausted = await coordinator.command({kind:'session',sessionId,generation,failure:true,retry:false});
    assert.ok(exhausted.kind==='session');
    assert.deepEqual(exhausted.display,{kind:'checking',retryAt:now+30000});
  } finally { await coordinator.stop(); rmSync(dir,{recursive:true,force:true}); }
});

test('a candidate discovered after the working route fails accompanies the session reply that selects it',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-late-candidate-'));
  let now = kickoff;
  const detailUrl = 'https://isportsurge.ws/watch/nfl/away-home/123';
  const listing = `<a href="${detailUrl}" datetime="${new Date(kickoff).toISOString()}"><span class="team-name-event-row"><img alt="Away"></span><span class="team-name-event-row"><img alt="Home"></span></a>`;
  let detail = '<iframe src="https://gooz.aapmains.net/new-stream-embed/123"></iframe>';
  const coordinator = createFootballCoordinator(join(dir,'state.sqlite'),{
    now:() => now,
    sources:[SOURCES[0]],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,at) => ({games:partition.id==='nfl' ? [live] : [],at,league:partition.league}),
    readHtml:async url => url===SOURCES[0].url ? listing : detail,
  });
  try {
    await coordinator.refresh(true);
    let opened = await coordinator.command({kind:'open',gameId:'100',manual:false});
    for (let attempt=0;opened.kind==='error' && attempt<30;attempt++) {
      await coordinator.command({kind:'check-sources',gameIds:['100'],retry:false});
      await new Promise(resolve => setTimeout(resolve,10));
      opened = await coordinator.command({kind:'open',gameId:'100',manual:false});
    }
    assert.equal(opened.kind,'playback',JSON.stringify(opened));
    if (opened.kind!=='playback') return;
    assert.equal(opened.playback.session.candidateId,'gooz-123');
    const sessionId = opened.playback.session.id;
    detail += '<button onclick="changeStream(124)"></button>';
    now += 60000;
    assert.equal((await coordinator.command({kind:'session',sessionId,generation:0,failure:false,retry:false})).kind,'session');
    now += 60001;
    const first = await coordinator.command({kind:'session',sessionId,generation:0,failure:true,retry:false});
    assert.equal(first.kind,'session');
    for(let elapsed=0;elapsed<300000;elapsed+=60000){
      now+=60000;
      await coordinator.command({kind:'session',sessionId,generation:1,failure:false,retry:false});
    }
    await coordinator.refresh(true);
    await coordinator.command({kind:'check-sources',gameIds:['100'],retry:false});
    await new Promise<void>(resolve=>setImmediate(resolve));
    let discovered = await coordinator.command({kind:'session',sessionId,generation:1,failure:false,retry:false});
    for (let attempt=0;discovered.kind==='session' && !discovered.candidates.some(candidate=>candidate.id==='gooz-124'&&candidate.availability.kind==='playable') && attempt<30;attempt++) {
      await new Promise(resolve => setTimeout(resolve,10));
      discovered = await coordinator.command({kind:'session',sessionId,generation:1,failure:false,retry:false});
    }
    assert.equal(discovered.kind,'session');
    if (discovered.kind==='session') assert.equal(discovered.candidates.find(candidate=>candidate.id==='gooz-124')?.availability.kind,'playable');
    const switched = await coordinator.command({kind:'session',sessionId,generation:1,failure:true,retry:false});
    assert.equal(switched.kind,'session',JSON.stringify(switched));
    if (switched.kind==='session') {
      assert.equal(switched.session.candidateId,'gooz-124');
      assert.ok(switched.candidates.some(candidate=>candidate.id===switched.session.candidateId));
    }
  } finally { await coordinator.stop(); rmSync(dir,{recursive:true,force:true}); }
});

test('an exhausted session waits for its fixed deadline before automatically retrying a cooled source',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-exhausted-candidate-'));
  let now = kickoff;
  const detailUrl = 'https://isportsurge.ws/watch/nfl/away-home/123';
  const listing = `<a href="${detailUrl}" datetime="${new Date(kickoff).toISOString()}"><span class="team-name-event-row"><img alt="Away"></span><span class="team-name-event-row"><img alt="Home"></span></a>`;
  const detail = '<iframe src="https://gooz.aapmains.net/new-stream-embed/123"></iframe><button onclick="changeStream(124)"></button><button onclick="changeStream(125)"></button>';
  const coordinator = createFootballCoordinator(join(dir,'state.sqlite'),{
    now:() => now,
    sources:[SOURCES[0]],
    probeCandidate:async()=>({kind:'playable',proof:{kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4}}),
    readSchedule:async (partition,at) => ({games:partition.id==='nfl' ? [live] : [],at,league:partition.league}),
    readHtml:async url => url===SOURCES[0].url ? listing : detail,
  });
  try {
    await coordinator.refresh(true);
    for(let attempt=0;attempt<50;attempt++){
      const reply=await coordinator.command({kind:'sources'});
      const candidates=reply.kind==='sources'?reply.snapshot.games.find(row=>row.gameId==='100')?.candidates:undefined;
      if(candidates?.length===3&&candidates.every(candidate=>candidate.availability.kind==='playable'))break;
      await new Promise(resolve=>setTimeout(resolve,10));
    }
    let opened = await coordinator.command({kind:'open',gameId:'100',manual:false});
    for (let attempt=0;opened.kind==='error' && attempt<30;attempt++) {
      await coordinator.command({kind:'check-sources',gameIds:['100'],retry:false});
      await new Promise(resolve => setTimeout(resolve,10));
      opened = await coordinator.command({kind:'open',gameId:'100',manual:false});
    }
    assert.equal(opened.kind,'playback',JSON.stringify(opened));
    if (opened.kind!=='playback') return;
    assert.deepEqual(opened.playback.candidates.map(candidate=>candidate.id),['gooz-123','gooz-124','gooz-125']);
    const sessionId=opened.playback.session.id;
    let generation=0;
    for (const expected of ['gooz-123','gooz-124','gooz-125']) {
      const refreshed=await coordinator.command({kind:'session',sessionId,generation,failure:true,retry:false});
      assert.equal(refreshed.kind,'session');
      if (refreshed.kind!=='session') return;
      assert.equal(refreshed.session.candidateId,expected);
      generation=refreshed.session.generation;
      const failed=await coordinator.command({kind:'session',sessionId,generation,failure:true,retry:false});
      if (expected==='gooz-125') {
        assert.ok(failed.kind==='session');
        assert.deepEqual(failed.display,{kind:'checking',retryAt:now+30000});
        assert.equal(failed.session.generation,generation);
      }
      else {
        assert.equal(failed.kind,'session');
        if (failed.kind!=='session') return;
        generation=failed.session.generation;
      }
    }
    for (const elapsed of [0,5000,15000,29999]) {
      now=kickoff+elapsed;
      const waiting=await coordinator.command({kind:'session',sessionId,generation,failure:false,retry:false});
      assert.ok(waiting.kind==='session');
      assert.deepEqual(waiting.display,{kind:'checking',retryAt:kickoff+30000});
      assert.equal(waiting.session.generation,generation);
    }
    now=kickoff+30000;
    const cooling=await coordinator.command({kind:'session',sessionId,generation,failure:false,retry:false});
    assert.ok(cooling.kind==='session');
    assert.deepEqual(cooling.display,{kind:'checking',retryAt:kickoff+60000});
    for(const elapsed of [60000,120000,180000,240000,299999]){
      now=kickoff+elapsed;
      const waiting=await coordinator.command({kind:'session',sessionId,generation,failure:false,retry:false});
      assert.ok(waiting.kind==='session','known failed media must wait five minutes');
      assert.equal(waiting.display.kind,'checking');
      assert.equal(waiting.session.generation,generation);
    }
    now=kickoff+300000;
    const retried=await coordinator.command({kind:'session',sessionId,generation,failure:false,retry:false});
    assert.equal(retried.kind,'session');
    if (retried.kind==='session') assert.deepEqual({candidateId:retried.session.candidateId,generation:retried.session.generation},
      {candidateId:'gooz-123',generation:generation+1});
  } finally { await coordinator.stop(); rmSync(dir,{recursive:true,force:true}); }
});

test('the worker bridge validates a command and shuts down its SQLite writer',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-worker-'));
  process.env.SUNDAY_ROOM_DATA_DIR = dir;
  try {
    assert.equal((await workerCommand({kind:'sources'})).kind,'sources');
    const {snapshotResponse} = await import('../lib/football/runtime/client.ts');
    const {BoardSchema, RoomSourcesSnapshotSchema, SourcesSnapshotSchema} = await import('../lib/football/shared.ts');
    for (const kind of ['board', 'sources', 'room-sources', 'room-sources', 'sources'] as const) {
      const response = await snapshotResponse(kind);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('cache-control'), 'no-store');
      assert.equal(response.headers.get('content-type'), 'application/json');
      if (kind !== 'board') assert.match(response.headers.get('etag') ?? '', /^"[^"]+"$/);
      const body: unknown = await response.json();
      const schema = kind === 'board' ? BoardSchema : kind === 'sources' ? SourcesSnapshotSchema : RoomSourcesSnapshotSchema;
      assert.deepEqual(body, schema.parse(body));
    }
    const client = globalThis.footballWorkerClient;
    assert.ok(client);
    const worker = Reflect.get(client,'worker') as Worker;
    const exited = once(worker,'exit',{signal:AbortSignal.timeout(5000)});
    const [reply] = await Promise.all([workerCommand({kind:'stop'}),exited]);
    assert.deepEqual(reply,{kind:'ok'});
    assert.equal(globalThis.footballWorkerClient,undefined);
  } finally {
    const client = globalThis.footballWorkerClient;
    if (client) await (Reflect.get(client,'worker') as Worker).terminate();
    delete process.env.SUNDAY_ROOM_DATA_DIR;
    const target=resolve(dir);
    assert.equal(dirname(target),resolve(tmpdir()));
    assert.match(basename(target),/^football-worker-/);
    rmSync(target,{recursive:true,force:true,maxRetries:20,retryDelay:100});
  }
});

test('a replacement worker reclaims only the confirmed exited worker token',async () => {
  const dir = mkdtempSync(join(tmpdir(),'football-worker-crash-'));
  process.env.SUNDAY_ROOM_DATA_DIR = dir;
  try {
    assert.equal((await workerCommand({kind:'sources'})).kind,'sources');
    const client = globalThis.footballWorkerClient;
    assert.ok(client);
    const worker = Reflect.get(client,'worker');
    const reader = new DatabaseSync(join(dir,'football.sqlite'),{readOnly:true});
    let ownerToken: unknown;
    try { ownerToken = reader.prepare('SELECT token FROM owner WHERE slot=1').get()?.token; }
    finally { reader.close(); }
    assert.equal(typeof ownerToken,'string');
    await worker.terminate();
    assert.equal(globalThis.footballWorkerClient,undefined);
    assert.equal((await workerCommand({kind:'sources'})).kind,'sources');
    const replacementReader = new DatabaseSync(join(dir,'football.sqlite'),{readOnly:true});
    let replacementToken: unknown;
    try { replacementToken = replacementReader.prepare('SELECT token FROM owner WHERE slot=1').get()?.token; }
    finally { replacementReader.close(); }
    assert.equal(typeof replacementToken,'string');
    assert.notEqual(replacementToken,ownerToken);
    const replacement = globalThis.footballWorkerClient;
    assert.ok(replacement);
    const replacementWorker = Reflect.get(replacement,'worker') as Worker;
    const exited = once(replacementWorker,'exit',{signal:AbortSignal.timeout(5000)});
    const [reply] = await Promise.all([workerCommand({kind:'stop'}),exited]);
    assert.deepEqual(reply,{kind:'ok'});
    assert.equal(globalThis.footballWorkerClient,undefined);
  } finally {
    const client = globalThis.footballWorkerClient;
    if (client) await (Reflect.get(client,'worker') as Worker).terminate();
    delete process.env.SUNDAY_ROOM_DATA_DIR;
    const target=resolve(dir);
    assert.equal(dirname(target),resolve(tmpdir()));
    assert.match(basename(target),/^football-worker-crash-/);
    rmSync(target,{recursive:true,force:true,maxRetries:20,retryDelay:100});
  }
});
