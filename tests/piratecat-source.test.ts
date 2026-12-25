import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mock,test} from 'node:test';
import {z} from 'zod';
import {createFixtureCollector,enrichObservation,missingPlayerReason,parseListings,resolvePlayers,SOURCES} from '../lib/football/adapters/sources.ts';
import {PartialListingReadError} from '../lib/football/domain/ports.ts';
import {CatalogStreamLocatorSchema,type Candidate,type DetailEvidence,type Game,type Observation} from '../lib/football/shared.ts';
import {FootballStore} from '../lib/football/adapters/store.ts';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import {detailIdentity} from '../lib/football/domain/source-policy.ts';
import {catalogStreamProvider,durableCatalogStream} from '../lib/playback/providers/catalog-stream.ts';
import {providerProbeIdentity} from '../lib/playback/provider-registry.ts';
import {validStreamTarget} from '../lib/playback/providers/catalog-stream-policy.ts';
import {expectedEvent} from '../lib/playback/identity.ts';
import {ProviderDeferredError,ProviderHttpError} from '../lib/playback/provider.ts';
import {pipelineDomain} from '../native/collector/bridge.cjs';

const Player=z.object({key:z.string(),label:z.string(),url:z.string()});
const Schedule=z.object({date:z.string(),games:z.array(z.object({id:z.string(),home_team:z.string(),away_team:z.string(),
  game_date:z.string(),sport_name:z.string(),status:z.string(),home_streams:z.array(Player),away_streams:z.array(Player)}))});
const capture=Schedule.parse(JSON.parse(readFileSync(new URL('./fixtures/piratecat-source.json',import.meta.url),'utf8')));
const at=Date.parse('2026-10-25T17:00:00Z');
const endpoint=(date:string)=>`https://piratecat.store/api_schedule.php?action=get_schedule&date=${date}`;
const listing='https://piratecat.store/api_schedule.php?action=get_schedule';
const source={id:'piratecat',url:listing,family:'piratecat',parserVersion:2,leagues:['nfl','nba','nhl','mlb'] as const};
const row=capture.games[0];
const observation:Observation={id:`piratecat:${capture.date}:${row.id}`,sourceId:'piratecat',url:endpoint(capture.date),
  title:`${row.away_team} at ${row.home_team}`,teams:[row.home_team,row.away_team],league:'nfl',
  kickoff:Date.parse('2026-10-25T13:30:00Z'),rawTime:row.game_date,observedAt:at,parserVersion:2};
function locator(){return CatalogStreamLocatorSchema.parse({provider:'catalog-stream',gameId:'401',source:'piratecat',
  eventUrl:observation.url,eventId:row.id,sourceName:'home',sourceId:new URL(row.home_streams[0].url,'https://piratecat.store').href,
  streamNo:1,kickoff:observation.kickoff,title:observation.title,teams:observation.teams});}
const signal=()=>new AbortController().signal;
const body=JSON.stringify(capture);
const catalogLocator=CatalogStreamLocatorSchema.parse({provider:'catalog-stream',gameId:'nhl-401892458',source:'livesportpro',
  eventUrl:'https://api.kultsport.com/api/matches/all#buffalo-sabres-vs-dallas-stars-2591545',eventId:'buffalo-sabres-vs-dallas-stars-2591545',
  sourceName:'golf',sourceId:'2123',streamNo:1,kickoff:Date.parse('2026-10-08T23:00:00Z'),
  title:'Buffalo Sabres vs Dallas Stars',teams:['Buffalo Sabres','Dallas Stars']});

test('catalog HTTP 503 HTML defers before MIME validation with bounded retry and one body cancellation',async()=>{
  for(const [retryAfter,expected] of [['90',90_000],['900',120_000]] as const){
    let cancelled=0;
    const provider=catalogStreamProvider(async()=>new Response(new ReadableStream<Uint8Array>({cancel(){cancelled++;}}),
      {status:503,headers:{'Content-Type':'text/html','Retry-After':retryAfter}}));
    await assert.rejects(provider.open(catalogLocator,signal()),error=>error instanceof ProviderDeferredError&&
      error.retryAfterMs===expected&&error.reason==='upstream'&&error.phase==='resolution');
    assert.equal(cancelled,1);
  }
});

test('catalog HTTP 403 and 404 remain conclusive and successful HTML remains invalid',async()=>{
  for(const status of [403,404]){
    let cancelled=0;
    const provider=catalogStreamProvider(async()=>new Response(new ReadableStream<Uint8Array>({cancel(){cancelled++;}}),
      {status,headers:{'Content-Type':'text/html'}}));
    await assert.rejects(provider.open(catalogLocator,signal()),error=>error instanceof ProviderHttpError&&error.status===status);
    assert.equal(cancelled,1);
  }
  const provider=catalogStreamProvider(async()=>new Response('<html>Changed</html>',{headers:{'Content-Type':'text/html'}}));
  await assert.rejects(provider.open(catalogLocator,signal()),/Catalog stream response changed/);
});

test('catalog cancellation preserves the caller abort cause',async()=>{
  const controller=new AbortController(),reason=new Error('caller cancelled catalog lookup');
  const provider=catalogStreamProvider(async(_url,active)=>new Promise<Response>((_resolve,reject)=>{
    active.addEventListener('abort',()=>reject(active.reason),{once:true});
  }));
  const pending=provider.open(catalogLocator,controller.signal);
  controller.abort(reason);
  await assert.rejects(pending,error=>error===reason);
});

test('Piratecat locators round trip through the production schema',()=>{
  const selected=locator();
  assert.deepEqual(CatalogStreamLocatorSchema.parse(JSON.parse(JSON.stringify(selected))),selected);
});

test('Piratecat accepts only its exact smartplayer origin, path, channel and published URL',()=>{
  const player=new URL(row.home_streams[0].url,'https://piratecat.store').href;
  assert.equal(validStreamTarget('piratecat','home',player,1,player),true);
  for(const url of [player.replace('https:','http:'),player.replace('piratecat.store','evil.example'),
    player.replace('/smartplayer.php','/sports/player.php'),player.replace('/smartplayer.php','/x/../smartplayer.php'),
    player+'&other=1',player+'#x',player.replace('=ch01','=ch02'),player.replace('piratecat.store','user@piratecat.store')])
    assert.equal(validStreamTarget('piratecat','home',player,1,url),false,url);
  assert.equal(validStreamTarget('piratecat','other',player,1,player),false);
  assert.equal(validStreamTarget('piratecat','home',player,0,player),false);
});

test('Piratecat registers one catalog and preserves every date-qualified game sharing a schedule URL',()=>{
  const registered=SOURCES.filter(item=>item.id==='piratecat');
  assert.equal(registered.length,1);
  assert.deepEqual(registered[0].leagues,source.leagues);
  const result=parseListings(source,body,at);
  assert.equal(result.outcome,'parsed');
  assert.equal(result.observations.length,capture.games.length);
  assert.equal(new Set(result.observations.map(event=>event.id)).size,capture.games.length);
  assert.ok(result.observations.every(event=>event.url===observation.url));
  assert.deepEqual(result.observations.find(event=>event.id===observation.id)?.teams,observation.teams);
  assert.equal(result.observations.find(event=>event.id===observation.id)?.kickoff,observation.kickoff);
});

test('Piratecat captured game resolves all twelve published side channels without extra reads',async()=>{
  const players=await resolvePlayers('401',observation,body,signal(),async()=>{throw new Error('unexpected per-channel read');});
  assert.equal(players.length,12);
  for(const player of players){
    const selected=CatalogStreamLocatorSchema.parse(player.locator);
    assert.equal(selected.source,'piratecat');
    assert.equal(selected.eventId,row.id);
    assert.equal(selected.eventUrl,observation.url);
    assert.equal(durableCatalogStream(selected),true);
  }
  assert.deepEqual(new Set(players.map(player=>player.locator.provider==='catalog-stream'?player.locator.sourceName:'')),new Set(['home','away']));
});

test('Piratecat provider IDs retain their literal bounded numeric identity as they grow',async()=>{
  for(const id of ['7',956190,'1628972','18446744073709551615']){
    const page={...capture,games:[{...row,id}]};
    const listed=parseListings(source,JSON.stringify(page),at);
    assert.equal(listed.observations.length,1);
    assert.equal(listed.observations[0].id,`piratecat:${capture.date}:${id}`);
    const players=await resolvePlayers('401',listed.observations[0],JSON.stringify(page),signal());
    assert.equal(players.length,12);
    for(const player of players){
      const selected=CatalogStreamLocatorSchema.parse(player.locator);
      assert.equal(selected.eventId,String(id));
      assert.equal(selected.gameId,'401');
      assert.equal(durableCatalogStream(selected),true);
    }
    const selected=CatalogStreamLocatorSchema.parse(players[0].locator);
    const provider=catalogStreamProvider(async()=>new Response(JSON.stringify(page),{headers:{'content-type':'application/json'}}),
      async destination=>({root:{kind:'playlist',identity:destination.href,async read(){throw new Error('unused');},
        resolve(){throw new Error('unused');}},close(){}}));
    assert.equal((await provider.open(selected,signal())).root.identity,selected.sourceId);
  }
});

test('Piratecat rejects ambiguous and lossy numeric event IDs',()=>{
  for(const games of [[row,{...row,id:Number(row.id)}],...[1.2,-1,Number.MAX_SAFE_INTEGER+1].map(id=>[{...row,id}])]){
    assert.equal(parseListings(source,JSON.stringify({...capture,games}),at).outcome,'parser-changed');
  }
});

test('Piratecat native listings keep provider IDs separate on different dates and convert Eastern time with DST',()=>{
  const cases=[['2026-01-10','09:30:00','2026-01-10T14:30:00Z'],
    ['2026-07-10','09:30:00','2026-07-10T13:30:00Z']] as const;
  const pages=cases.map(([date,time])=>({date,games:[{...row,game_date:`${date} ${time}`}]}));
  const parsed=parseListings(source,JSON.stringify(pages),at);
  assert.equal(parsed.observations.length,2);
  assert.notEqual(parsed.observations[0].id,parsed.observations[1].id);
  assert.deepEqual(parsed.observations.map(event=>event.kickoff),cases.map(([, ,utc])=>Date.parse(utc)));
  for(const [date,time] of [['2026-11-01','01:30:00'],['2026-03-08','02:30:00']])
    assert.equal(parseListings(source,JSON.stringify({date,games:[{...row,game_date:`${date} ${time}`}]}),at).outcome,'parser-changed');
});

for(const [name,changed,reason] of [
  ['duplicate provider IDs',{...capture,games:[row,row]},'parser-changed'],
  ['a changed opponent',{...capture,games:[{...row,away_team:'Dallas Cowboys'}]},'conflicting-game'],
  ['a changed date',{...capture,date:'2026-10-26'},'parser-changed'],
  ['a changed kickoff',{...capture,games:[{...row,game_date:'2026-10-25 10:30:00'}]},'conflicting-game'],
] as const)test(`Piratecat detail publishes no players for ${name}`,async()=>{
  const body=JSON.stringify(changed);
  assert.equal(missingPlayerReason(observation,body),reason);
  assert.deepEqual(await resolvePlayers('401',observation,body,signal()),[]);
});

test('Piratecat detail excludes one unsafe channel and retains eleven published siblings',async()=>{
  const changed={...capture,games:[{...row,away_streams:row.away_streams.map((stream,index)=>
    index===5?{...stream,url:'https://evil.example/player'}:stream)}]};
  const players=await resolvePlayers('401',observation,JSON.stringify(changed),signal());
  assert.equal(players.length,11);
  assert.ok(players.every(player=>player.locator.provider==='catalog-stream'&&
    !(player.locator.sourceName==='away'&&player.locator.streamNo===6)));
});

test('Piratecat detail ignores unused labels and rejects malformed stream records individually',async()=>{
  const unlabelled={key:row.away_streams[5].key,url:row.away_streams[5].url};
  for(const [replacement,count] of [
    [unlabelled,12],
    [{key:row.away_streams[5].key},11],
    [{key:row.away_streams[5].key,url:null},11],
    [{key:row.away_streams[5].key,url:{invalid:true}},11],
    ['not a stream',11],
  ] as const){
    const changed={...capture,games:[{...row,away_streams:row.away_streams.map((stream,index)=>index===5?replacement:stream)}]};
    const listed=parseListings(source,JSON.stringify(changed),at);
    assert.equal(listed.outcome,'parsed');
    assert.equal(listed.observations.length,1);
    const players=await resolvePlayers('401',observation,JSON.stringify(changed),signal());
    assert.equal(players.length,count);
    assert.ok(players.every(player=>player.locator.provider==='catalog-stream'&&
      (count===12||!(player.locator.sourceName==='away'&&player.locator.streamNo===6))));
  }
});

test('Piratecat detail excludes every ambiguous duplicate channel while retaining valid siblings',async()=>{
  for(const duplicate of [row.away_streams[0],{...row.away_streams[0],url:'https://evil.example/player'},
    {key:row.away_streams[0].key},{key:row.away_streams[0].key,url:null}]){
    const changed={...capture,games:[{...row,away_streams:[...row.away_streams,duplicate]}]};
    const players=await resolvePlayers('401',observation,JSON.stringify(changed),signal());
    assert.equal(players.length,11);
    assert.ok(players.every(player=>player.locator.provider==='catalog-stream'&&
      !(player.locator.sourceName==='away'&&player.locator.streamNo===1)));
  }
});

test('Piratecat playback observes only a currently published exact selected side and channel',async()=>{
  const selected=locator();
  const observed:string[]=[];
  const provider=catalogStreamProvider(async url=>{
    assert.equal(url.href,observation.url);
    return new Response(body,{headers:{'content-type':'application/json'}});
  },async destination=>{observed.push(destination.href);return {root:{kind:'playlist',identity:destination.href,
    async read(){throw new Error('unused');},resolve(){throw new Error('unused');}},close(){}};});
  assert.equal((await provider.open(selected,signal())).root.identity,selected.sourceId);
  assert.deepEqual(observed,[selected.sourceId]);
  assert.equal(await provider.link(selected,signal()).then(url=>url.href),selected.sourceId);
});

test('Piratecat playback ignores malformed channel keys outside the selected event or channel',async()=>{
  const selected=locator();
  for(const changed of [
    {...capture,games:capture.games.map((game,index)=>index===1?{...game,
      away_streams:game.away_streams.map((stream,index)=>index===5?{...stream,key:'other'}:stream)}:game)},
    {...capture,games:[{...row,home_streams:row.home_streams.map((stream,index)=>index===5?{...stream,key:'other'}:stream)}]},
    {...capture,games:[{...row,home_streams:row.home_streams.map((stream,index)=>index===5?{key:stream.key}:stream)}]},
    {...capture,games:[{...row,away_streams:row.away_streams.map((stream,index)=>index===5?null:stream)}]},
  ]){
    const provider=catalogStreamProvider(async()=>new Response(JSON.stringify(changed),{headers:{'content-type':'application/json'}}),
      async destination=>({root:{kind:'playlist',identity:destination.href,async read(){throw new Error('unused');},
        resolve(){throw new Error('unused');}},close(){}}));
    assert.equal((await provider.open(selected,signal())).root.identity,selected.sourceId);
  }
});

test('Piratecat playback checks the native expected game independently of the provider row ID',async()=>{
  const selected=locator();
  const team=(name:string)=>({name,short:name,abbreviation:name,color:'112233',score:null});
  const expected=expectedEvent({id:selected.gameId,league:'nfl',name:selected.title,date:new Date(selected.kickoff).toISOString(),
    home:team(row.home_team),away:team('Dallas Cowboys'),status:'in',lifecycle:'live',detail:'Live',redzone:false});
  const provider=catalogStreamProvider(async()=>new Response(body,{headers:{'content-type':'application/json'}}),
    async()=>{throw new Error('must reject conflicting native game');});
  await assert.rejects(provider.open({...selected,expectedEvent:expected},signal()),/event changed/);
});

test('Piratecat playback rejects duplicate rows, reassignment, removals and unsafe URLs before observation',async()=>{
  const selected=locator();
  for(const changed of [
    {...capture,games:[row,row]},
    {...capture,games:[{...row,away_team:'Dallas Cowboys'}]},
    {...capture,date:'2026-10-26'},
    {...capture,games:[{...row,game_date:'2026-10-25 10:30:00'}]},
    {...capture,games:[{...row,home_streams:[]}]},
    {...capture,games:[{...row,home_streams:[...row.home_streams,row.home_streams[0]]}]},
    {...capture,games:[{...row,home_streams:[...row.home_streams,{...row.home_streams[0],url:'https://evil.example/player'}]}]},
    {...capture,games:[{...row,home_streams:[{...row.home_streams[0],url:'https://evil.example/smartplayer.php?hd=x=ch01'}]}]},
    {...capture,games:[{...row,home_streams:[{...row.home_streams[0],url:row.home_streams[0].url+'&extra=1'}]}]},
  ]){
    const provider=catalogStreamProvider(async()=>new Response(JSON.stringify(changed),{headers:{'content-type':'application/json'}}),
      async()=>{throw new Error('must reject before observation');});
    await assert.rejects(provider.open(selected,signal()),/changed/);
  }
});

test('Piratecat probe cache shares date reads, playback refreshes, and expired proof rejects removals',async()=>{
  const selected=locator();let reads=0,clock=100_000;
  const timer=mock.method(Date,'now',()=>clock);
  const provider=catalogStreamProvider(async()=>{reads++;return new Response(reads===1?body:JSON.stringify({...capture,games:[]}),
    {headers:{'content-type':'application/json'}});},async destination=>({root:{kind:'playlist',identity:destination.href,
    async read(){throw new Error('unused');},resolve(){throw new Error('unused');}},close(){}}));
  try{
    await Promise.all([provider.open(selected,signal(),'probe'),provider.open({...selected,sourceId:new URL(row.home_streams[1].url,'https://piratecat.store').href,streamNo:2},signal(),'probe')]);
    await provider.open(selected,signal(),'probe');assert.equal(reads,1);
    await assert.rejects(provider.open(selected,signal()),/changed/);assert.equal(reads,2);
    clock+=15_001;
    await assert.rejects(provider.open(selected,signal(),'probe'),/changed/);assert.equal(reads,3);
  }finally{timer.mock.restore();}
});

test('Piratecat and validated NFLStreams aliases share checks only for the same game and exact player URL',()=>{
  const selected=locator();
  const alias={provider:'event-page' as const,gameId:selected.gameId,eventUrl:'https://nflstreams.org/teams/new-orleans-saints-live/',serverUrl:selected.sourceId};
  assert.equal(providerProbeIdentity(selected),providerProbeIdentity(alias));
  assert.notEqual(providerProbeIdentity(selected),providerProbeIdentity({...alias,gameId:'402'}));
  assert.notEqual(providerProbeIdentity(selected),providerProbeIdentity({...alias,serverUrl:alias.serverUrl.replace('ch01','ch02')}));
  assert.notEqual(providerProbeIdentity(selected),providerProbeIdentity({...alias,serverUrl:alias.serverUrl.replace('/smartplayer.php','/sports/player.php')}));
});

test('Piratecat source dates cover Chicago today and tomorrow through New York midnight and DST',()=>{
  for(const [now,days] of [
    ['2026-10-26T04:30:00Z',['2026-10-25','2026-10-26','2026-10-27']],
    ['2026-11-01T05:30:00Z',['2026-11-01','2026-11-02','2026-11-03']],
    ['2026-03-08T06:30:00Z',['2026-03-08','2026-03-09','2026-03-10']],
  ] as const)assert.deepEqual(JSON.parse(pipelineDomain('piratecatDates',JSON.stringify([Date.parse(now)]))),days);
});

test('Piratecat recovers a saved date after restart without accepting a different day', async () => {
  const [date, other] = z.array(z.string()).parse(JSON.parse(pipelineDomain('piratecatDates', JSON.stringify([Date.now()]))));
  const collector = createFixtureCollector();
  collector.enqueueFixture({url: endpoint(date), body: JSON.stringify({...capture, date, games: []})});
  for (let i = 0; i < 2; i++) {
    const detail = Schedule.parse(JSON.parse(await collector.readHtml(endpoint(date), signal())));
    assert.equal(detail.date, date);
  }
  collector.enqueueFixture({url: endpoint(other), body: JSON.stringify({...capture, date, games: []})});
  await assert.rejects(collector.readHtml(endpoint(other), signal()), /parser-changed/);
  assert.deepEqual(collector.fixtureRequests().map(request => request.url), [endpoint(date), endpoint(other)]);
});

test('Piratecat listing reads each bounded source date and serves cached detail without more requests',async()=>{
  const collector=createFixtureCollector();
  const dates=z.array(z.string()).parse(JSON.parse(pipelineDomain('piratecatDates',JSON.stringify([Date.now()]))));
  for(const date of dates)collector.enqueueFixture({url:endpoint(date),body:JSON.stringify({...capture,date,
    games:date===dates[0]?capture.games.map(game=>({...game,game_date:game.game_date.replace(capture.date,date)})):[]})});
  const listed=await collector.readHtml(listing,signal());
  const parsed=collector.parseListings(source,listed,Date.now());assert.equal(parsed.observations.length,capture.games.length);
  const detail=Schedule.parse(JSON.parse(await collector.readHtml(endpoint(dates[0]),signal())));
  assert.equal(detail.date,dates[0]);assert.equal(detail.games.length,capture.games.length);
  assert.deepEqual(collector.fixtureRequests().map(request=>request.url).sort(),dates.map(endpoint).sort());
});

test('Piratecat partial listing preserves each successful date snapshot',async()=>{
  const collector=createFixtureCollector();
  const dates=z.array(z.string()).parse(JSON.parse(pipelineDomain('piratecatDates',JSON.stringify([Date.now()]))));
  for(const date of dates)collector.enqueueFixture(date===dates[1]?{url:endpoint(date),failure:{message:'http-503'}}:
    {url:endpoint(date),body:JSON.stringify({...capture,date,games:[]})});
  await assert.rejects(collector.readHtml(listing,signal()),error=>{
    assert.ok(error instanceof PartialListingReadError);
    assert.equal(collector.parseListings(source,error.html,Date.now()).outcome,'empty');return true;
  });
  for(const date of [dates[0],dates[2]])assert.equal(Schedule.parse(JSON.parse(await collector.readHtml(endpoint(date),signal()))).date,date);
});

test('Piratecat refreshes a retained live previous date across Chicago midnight',async()=>{
  const collector=createFixtureCollector();
  const dates=z.array(z.string()).parse(JSON.parse(pipelineDomain('piratecatDates',JSON.stringify([Date.now()]))));
  const previous=new Date(Date.parse(dates[0]+'T12:00:00Z')-86_400_000).toISOString().slice(0,10);
  const live={...capture,date:previous,games:[{...row,status:'in',game_date:previous+' 23:30:00'}]};
  collector.parseListings(source,JSON.stringify(live),Date.now());
  for(const date of [...dates,previous])collector.enqueueFixture({url:endpoint(date),body:JSON.stringify(date===previous?live:{date,games:[]})});
  const result=collector.parseListings(source,await collector.readHtml(listing,signal()),Date.now());
  assert.equal(result.observations.length,1);
  assert.equal(result.observations[0].id,`piratecat:${previous}:${row.id}`);
  assert.equal(collector.fixtureRequests().length,4);
});

function capturedGames(){
  const observations=parseListings(source,body,at).observations;
  assert.equal(observations.length,capture.games.length);
  const team=(name:string)=>({name,short:name,abbreviation:name,color:'112233',score:null});
  const games=observations.map((event,index):Game=>{
    assert.ok(event.league&&event.teams&&event.kickoff!==null);
    return {id:`${event.league==='nfl'?'':event.league+'-'}${401+index}`,league:event.league,name:event.title,
      date:new Date(event.kickoff).toISOString(),home:team(event.teams[0]),away:team(event.teams[1]),
      status:'in',lifecycle:'live',detail:'Live',redzone:false};
  });
  return {observations,games};
}

test('Piratecat enrichment preserves authoritative structured identity from its cached date JSON',()=>{
  for(const event of capturedGames().observations)assert.deepEqual(enrichObservation(event,body),event);
});

test('Piratecat unmatched inventory preserves distinct native IDs for a shared date URL',()=>{
  const observations=capturedGames().observations.filter(event=>event.league==='nfl');
  const snapshot=sourceInventory({at,revision:1,lastDiscoveryAt:at,browserCollectorsAvailable:false,sources:[source],games:[],
    observations:[...observations,observations[0]],candidates:new Map(),attempts:{piratecat:{at,outcome:'parsed',count:observations.length}},
    sportsurgeCatalog:{current:null,lastComplete:null,previous:null},streameastCatalog:{current:null,lastComplete:null,previous:null}});
  assert.equal(snapshot.sources[0].links.length,2);
  assert.deepEqual(snapshot.sources[0].links.map(link=>link.observationId),observations.map(event=>event.id));
  assert.ok(snapshot.sources[0].links.every(link=>link.gameId===null&&link.url===endpoint(capture.date)));
});

test('Piratecat inventory keeps distinct captured events on one date URL and suppresses repeated event publications',async()=>{
  const {observations,games}=capturedGames();
  const candidates=new Map<string,Candidate[]>(),details:DetailEvidence[]=[];
  for(const [index,event] of observations.entries()){
    const players=await resolvePlayers(games[index].id,event,body,signal());
    assert.equal(players.length,12);
    candidates.set(games[index].id,players.map(player=>({...player,gameId:games[index].id,sourceIds:['piratecat'],observedAt:at})));
    details.push({outcome:'resolved',observationId:event.id,generation:'fixture',identity:detailIdentity(event),
      at,players,nextEligibleAt:at+1_800_000});
  }
  const snapshot=sourceInventory({at,revision:1,lastDiscoveryAt:at,browserCollectorsAvailable:false,sources:[source],games,
    observations:[...observations,observations[0],{...observations[0],id:`piratecat:2026-10-26:${row.id}`},
      {...observations[0],id:'piratecat:2026-10-25:invalid'}],
    candidates,details,attempts:{piratecat:{at,outcome:'parsed',count:observations.length}},
    freshGameIds:new Set(games.map(game=>game.id)),sportsurgeCatalog:{current:null,lastComplete:null,previous:null},
    streameastCatalog:{current:null,lastComplete:null,previous:null}});
  assert.equal(snapshot.sources[0].listingCount,observations.length);
  assert.deepEqual(snapshot.sources[0].links.map(link=>'observationId' in link?link.observationId:undefined),observations.map(event=>event.id));
  assert.equal(snapshot.sources[0].matchedGameCount,games.length);
  assert.equal(Object.values(snapshot.sources[0].summary.health.counts).reduce((total,count)=>total+count,0),games.length*12);
  assert.equal(snapshot.sources[0].compatibleFeedCount,0);
  assert.equal(snapshot.sources[0].workingChoiceCount,0);
  for(const game of snapshot.games){
    assert.equal(game.sourceLinks.length,1);
    const event=observations[games.findIndex(match=>match.id===game.gameId)];assert.ok(event);
    assert.equal('observationId' in game.sourceLinks[0]?game.sourceLinks[0].observationId:undefined,event.id);
    assert.equal(game.sourceLinks[0].url,endpoint(capture.date));
    assert.equal(game.candidates.length,12);
    const evidence=game.sourceLinks[0].evidence;assert.ok(evidence.kind==='collected');
    assert.equal(evidence.candidateIds.length,12);
    assert.deepEqual(new Set(evidence.candidateIds),new Set(game.candidates.map(candidate=>candidate.id)));
    assert.equal(game.workingChoiceCount,0);
  }
});

for(const restore of [false,true])test(restore?
  'Piratecat startup refreshes persisted v1 null-kickoff evidence before its cooldown expires':
  'Piratecat production coordinator publishes every captured game and its twelve unverified channels',async()=>{
  const registered=SOURCES.find(item=>item.id==='piratecat');assert.ok(registered);
  const {observations,games}=capturedGames();
  const directory=mkdtempSync(join(tmpdir(),'piratecat-pipeline-')),path=join(directory,'state.sqlite');
  const leagues=[...new Set(games.map(game=>game.league))];
  if(restore){
    const store=new FootballStore(path);
    try{
      for(const league of leagues)store.savePartition(league,{games:games.filter(game=>game.league===league),at:at-1000});
      const previous=observations.map(event=>({...event,kickoff:null,observedAt:at-1000,parserVersion:1}));
      store.saveListingAttempt('piratecat',{at:at-1000,outcome:'parsed',count:previous.length,parserVersion:1,nextEligibleAt:at+1_800_000},
        previous.map(observation=>({observation,result:{kind:'unmatched',reason:'unverified-kickoff',possibleGameIds:[]}})));
      for(const event of previous)store.saveDetailEvidence({outcome:'unresolved',observationId:event.id,generation:'previous',
        identity:detailIdentity(event),at:at-1000,reason:'no-compatible-media',failures:0,nextEligibleAt:at+1_800_000});
    }finally{store.close();}
  }
  const reads:string[]=[];
  const coordinator=createFootballCoordinator(path,{now:()=>at,sources:[registered],
    schedules:leagues.map(league=>({id:league,league,path:'',group:null})),
    readSchedule:async schedule=>({league:schedule.league,at,games:games.filter(game=>game.league===schedule.league)}),
    readHtml:async url=>{
      assert.ok(url===listing||url===endpoint(capture.date));reads.push(url);
      return url===listing?JSON.stringify([capture,{date:'2026-10-26',games:[]}]):body;
    },
    probeCandidate:async(_locator,active)=>new Promise<never>((_resolve,reject)=>{
      active.throwIfAborted();active.addEventListener('abort',()=>reject(active.reason),{once:true});
    }),
  });
  try{
    await coordinator.refresh();
    for(let turn=0;turn<60;turn++)await new Promise<void>(resolve=>setImmediate(resolve));
    const reply=await coordinator.command({kind:'sources'});assert.equal(reply.kind,'sources');
    assert.equal(reads.filter(url=>url===listing).length,1,'Startup must refresh the catalog without a forced request');
    if(reply.kind!=='sources')return;
    const published=reply.snapshot.sources.find(item=>item.id==='piratecat');assert.ok(published);
    assert.equal(published.listingCount,observations.length);
    assert.equal(published.matchedGameCount,games.length);
    assert.equal(Object.values(published.summary.health.counts).reduce((total,count)=>total+count,0),games.length*12);
    assert.equal(published.compatibleFeedCount,0);
    assert.equal(published.workingChoiceCount,0);
    for(const game of reply.snapshot.games){
      assert.equal(game.sourceLinks.length,1);
      assert.equal(game.sourceLinks[0].url,endpoint(capture.date));
      assert.equal(game.candidates.length,12);
      const evidence=game.sourceLinks[0].evidence;assert.ok(evidence.kind==='collected');
      assert.equal(evidence.candidateIds.length,12);
      assert.deepEqual(new Set(evidence.candidateIds),new Set(game.candidates.map(candidate=>candidate.id)));
      assert.equal(game.workingChoiceCount,0);
      assert.equal(game.watchable,false);
    }
    await coordinator.stop();
    const store=new FootballStore(path);
    try{
      assert.equal(store.observations().length,observations.length);
      assert.ok(store.observations().every(event=>event.kickoff!==null&&event.parserVersion===2));
      assert.equal(store.sourceAttempts().piratecat.parserVersion,2);
      assert.equal(store.detailEvidence().length,observations.length);
      assert.ok(store.detailEvidence().every(detail=>detail.outcome==='resolved'&&detail.players.length===12));
      assert.equal(store.workingFeeds().length,0);
    }finally{store.close();}
  }finally{await coordinator.stop();rmSync(directory,{recursive:true,force:true});}
});
