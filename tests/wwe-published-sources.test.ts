import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createFixtureCollector,SOURCES} from '../lib/football/adapters/sources.ts';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import {matchObservation} from '../lib/football/domain/matching.ts';
import {createFixtureSchedule,SCHEDULES} from '../lib/football/adapters/schedule.ts';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import fixture from './fixtures/wwe-published-20261026.json' with {type:'json'};
import weekly from './fixtures/wrestlinglive-weekly-20261026.json' with {type:'json'};

const now=Date.parse('2026-10-26T18:00Z');
const kickoff=Date.parse('2026-10-27T00:00Z');
const signal=()=>new AbortController().signal;
function source(id:string){const row=SOURCES.find(row=>row.id===id);assert.ok(row,`Missing WWE source ${id}`);return row;}

for(const capture of weekly)test(`WrestlingLive recognizes the captured ${capture.show} route without publishing archived parts`,async()=>{
  const registered=source('wrestlinglive');
  const clock=capture.kickoff-3600000;
  const collector=createFixtureCollector();
  collector.enqueueFixture({url:registered.url,body:capture.home,clockMs:clock});
  collector.enqueueFixture({url:capture.url,body:capture.detail});
  const listing=await collector.readHtml(registered.url,signal());
  assert.equal(collector.fixtureRequests().filter(row=>row.url===capture.url).length,1);
  assert.equal(collector.parseListings(registered,listing,clock).observations.length,0);
  const restarted=createFixtureCollector();
  restarted.enqueueFixture({url:capture.url,body:capture.detail,clockMs:clock});
  await restarted.readHtml(capture.url,signal());
  const stale=createFixtureCollector();
  stale.enqueueFixture({url:registered.url,body:capture.home,clockMs:now});
  assert.equal(stale.parseListings(registered,await stale.readHtml(registered.url,signal()),now).outcome,'empty');
  assert.equal(stale.fixtureRequests().length,1);
  const raw=fixture.posts.find(row=>row.id==='wrestlinglive');assert.ok(raw);
  for(const target of raw.detail.matchAll(/href="(https:\/\/educationtime[^\"]+)"/g)){
    assert.equal(validEventPagePair(capture.url,target[1].replaceAll('&amp;','&')),false);
  }
});

for(const capture of fixture.schedules)test(`${capture.id} joins real schedule players to teamless RAW`,async()=>{
  const collector=createFixtureCollector();
  const registered=source(capture.id);
  const body=JSON.stringify({kind:'schedule-api',listingHtml:capture.listing,schedule:capture.schedule});
  const listing=collector.parseListings(registered,body,now);
  assert.equal(listing.outcome,'parsed');
  const raw=listing.observations.find(row=>row.url===capture.url);
  assert.ok(raw);
  assert.equal(raw.title,'WWE Monday Night RAW');
  assert.equal(raw.league,'wwe');
  assert.equal(raw.teams,null);
  assert.equal(raw.kickoff,kickoff);
  assert.ok(listing.observations.every(row=>!/Network|PPV Events/.test(row.title)));
  collector.enqueueFixture({url:raw.url,body:capture.detail});
  const detail=await collector.readHtml(raw.url,signal());
  const players=collector.compatiblePlayers('raw',raw,detail);
  assert.equal(players.length,2);
  for(const player of players){assert.equal(player.locator.provider,'event-page');if(player.locator.provider==='event-page')assert.ok(validEventPagePair(raw.url,player.locator.serverUrl));}
  assert.deepEqual(collector.compatiblePlayers('raw',{...raw,kickoff:kickoff+86400000},detail),[]);
  assert.deepEqual(collector.compatiblePlayers('raw',raw,detail.replace('Monday Night RAW','WWE NXT')),[]);
});

test('an Eastern countdown may omit zero minutes but must agree with the post and use one location',async()=>{
  const capture=fixture.posts.find(row=>row.id==='watchwrestling-re');assert.ok(capture);
  const registered=source(capture.id);
  const read=async(clock:string,location:string,start='8 PM ET')=>{
    const collector=createFixtureCollector();
    const detail=capture.detail.replace('20261026T2000',clock).replace('p0=179','p0='+location).replace('8 PM ET',start);
    collector.enqueueFixture({url:registered.url,body:capture.home,clockMs:now});
    collector.enqueueFixture({url:capture.url,body:detail});
    return collector.parseListings(registered,await collector.readHtml(registered.url,signal()),now).observations;
  };
  assert.equal((await read('20261026T20','263'))[0]?.kickoff,kickoff);
  assert.equal((await read('20261026T2030','263','8:30 PM ET'))[0]?.kickoff,kickoff+1800000);
  assert.deepEqual(await read('20261026T20','263','8:30 PM ET'),[]);
  assert.deepEqual(await read('20261026T19','263'),[]);
  assert.deepEqual(await read('20261025T20','263'),[]);
  assert.deepEqual(await read('20261026T2000','179&amp;p0=999'),[]);
  assert.deepEqual(await read('20261026T20','999'),[]);
});

for(const capture of fixture.posts)test(`${capture.id} discovers a dated live post and preserves its published players`,async()=>{
  const collector=createFixtureCollector();const registered=source(capture.id);
  collector.enqueueFixture({url:registered.url,body:capture.home,clockMs:now});
  collector.enqueueFixture({url:capture.url,body:capture.detail});
  const body=await collector.readHtml(registered.url,signal());
  const result=collector.parseListings(registered,body,now);
  assert.equal(result.outcome,'parsed');assert.equal(result.observations.length,1);
  const raw=result.observations[0];
  assert.equal(raw.title,'WWE Monday Night RAW');assert.equal(raw.kickoff,kickoff);assert.equal(raw.teams,null);
  const detail=await collector.readHtml(raw.url,signal());
  const players=collector.compatiblePlayers('raw',raw,detail);
  assert.equal(players.length,capture.id==='watchwrestling-re'?12:8);
  if(capture.id==='watchwrestling-re'){
    const first=players[0].locator;assert.equal(first.provider,'event-page');
    if(first.provider==='event-page')assert.equal(first.serverUrl,'https://blog.djt2.com/ths5O3');
  }
  for(const player of players)if(player.locator.provider==='event-page')assert.ok(validEventPagePair(raw.url,player.locator.serverUrl));
  assert.equal(collector.fixtureRequests().filter(row=>row.url===capture.url).length,1);
  const restarted=createFixtureCollector();restarted.enqueueFixture({url:raw.url,body:capture.detail,clockMs:now});
  const refreshed=await restarted.readHtml(raw.url,signal());
  assert.equal(restarted.compatiblePlayers('raw',raw,refreshed).length,players.length);
  assert.deepEqual(collector.compatiblePlayers('raw',{...raw,url:raw.url.replace('10-26','10-19')},detail),[]);
  assert.deepEqual(collector.compatiblePlayers('raw',{...raw,kickoff:kickoff+86400000},detail),[]);
});

for(const capture of fixture.posts)for(const transportLagMs of [1,100])test(`${capture.id} publishes at the parse clock after ${transportLagMs}ms without refreshing cached detail evidence`,async()=>{
  const collector=createFixtureCollector();const registered=source(capture.id);
  const transportAt=now-transportLagMs;
  collector.enqueueFixture({url:registered.url,body:capture.home,clockMs:transportAt});
  collector.enqueueFixture({url:capture.url,body:capture.detail});
  const body=await collector.readHtml(registered.url,signal());
  const original=collector.parseListings(registered,body,transportAt).observations[0];assert.ok(original);
  const detail=await collector.readHtml(capture.url,signal());
  const published=collector.parseListings(registered,body,now).observations[0];assert.ok(published);
  assert.deepEqual(published,{...original,observedAt:now});
  assert.equal(original.observedAt,transportAt);
  assert.equal(published.kickoff,kickoff);
  assert.deepEqual(collector.compatiblePlayers('raw',published,detail),collector.compatiblePlayers('raw',original,detail));
  assert.deepEqual(collector.enrichObservation(published,detail),published);
  assert.equal(await collector.readHtml(capture.url,signal()),detail);
  assert.equal(collector.parseListings(registered,body,kickoff+86400001).outcome,'empty');
});

test('Buffstreams collects its declared WWE category beside root sports',async()=>{
  const collector=createFixtureCollector();const registered={...source('buffstreams'),url:'https://buffstreams.ch/'};
  collector.enqueueFixture({url:registered.url,body:fixture.buffstreams.root});
  collector.enqueueFixture({url:'https://buffstreams.ch/WWE',body:fixture.buffstreams.category});
  const body=await collector.readHtml(registered.url,signal());
  const result=collector.parseListings(registered,body,now);
  assert.ok(result.observations.some(row=>row.title==='WWE NXT'&&row.kickoff===1793145600000));
  assert.ok(result.observations.some(row=>row.title==='Dallas Cowboys vs Philadelphia Eagles'&&row.league==='nfl'));
});

test('StreamEastHD WWE context normalizes RAW and retains the published time',()=>{
  const collector=createFixtureCollector();
  const body='<a href="https://streameasthd.app/wwe-streams/monday-night-raw-live-stream" class="btn btn-default"><div class="media"><div class="media-body"><h4 class="media-heading">Monday Night RAW vs Live Broadcast</h4><p>2026-10-26, Monday - 07:00 pm ET</p></div></div></a>';
  const result=collector.parseListings(source('streameasthd-wwe'),body,now);
  assert.equal(result.observations[0]?.league,'wwe');assert.equal(result.observations[0]?.title,'WWE Monday Night RAW');assert.equal(result.observations[0]?.kickoff,1793055600000);
});

test('WWE event policies reject unrelated hosts, channels and extra query parameters',()=>{
  for(const capture of fixture.schedules){
    assert.equal(validEventPagePair(capture.url,capture.url+'/other'),false);
    assert.equal(validEventPagePair(capture.url,capture.url.replace('monday-night-raw','wwe-network')),false);
  }
  const post=fixture.posts[0];
  assert.equal(validEventPagePair(post.url,'https://blog.djt2.com/ths5O3?next=evil'),false);
  assert.equal(validEventPagePair(post.url,'https://evil.example/ths5O3'),false);
});

for(const transportLagMs of [1,100])test(`WWE schedule publishes all 24 feeds with ${transportLagMs}ms transport lag without changing event IDs or primary kickoff`,async()=>{
  const schedule=createFixtureSchedule();
  const registered=SCHEDULES.find(row=>row.league==='wwe');assert.ok(registered);
  const raw=fixture.schedules[0];
  for(const id of ['livesportpro','ppv'])schedule.enqueueFixture({url:source(id).url,status:503});
  for(const capture of fixture.schedules)schedule.enqueueFixture({url:source(capture.id).url,
    ...(capture.id==='vipbox-wwe'?{status:503}:{body:JSON.stringify({kind:'schedule-api',listingHtml:capture.listing,schedule:capture.schedule})})});
  for(const capture of fixture.posts){schedule.enqueueFixture({url:source(capture.id).url,body:capture.home,clockMs:now});schedule.enqueueFixture({url:capture.url,body:capture.detail});}
  const result=await schedule.readSchedule(registered,now,signal());
  assert.equal(result.games.filter(game=>game.id==='wwe-7918776731145').length,1);
  assert.ok(result.games.some(game=>game.id==='wwe-18235785783722'));
  assert.ok(result.games.some(game=>game.id==='wwe-36401236202319'));
  const collector=createFixtureCollector();
  const listing=collector.parseListings(source(raw.id),JSON.stringify({kind:'schedule-api',listingHtml:raw.listing,schedule:raw.schedule}),now);
  assert.deepEqual(matchObservation(listing.observations[0],result.games,now),{kind:'matched',gameId:'wwe-7918776731145'});
  schedule.close();
  const clock=kickoff+3600000;
  const acquisition=createFixtureCollector();
  for(const capture of fixture.schedules){
    acquisition.enqueueFixture({url:source(capture.id).url,body:JSON.stringify({kind:'schedule-api',listingHtml:capture.listing,schedule:capture.schedule})});
    acquisition.enqueueFixture({url:capture.url,body:capture.detail});
  }
  for(const capture of fixture.posts){acquisition.enqueueFixture({url:source(capture.id).url,body:capture.home,clockMs:clock-transportLagMs});acquisition.enqueueFixture({url:capture.url,body:capture.detail});}
  const directory=mkdtempSync(join(tmpdir(),'wwe-publication-'));
  const coordinator=createFootballCoordinator(join(directory,'state.sqlite'),{
    now:()=>clock,sources:[...fixture.schedules,...fixture.posts].map(capture=>source(capture.id)),schedules:[registered],
    readSchedule:async()=>({...result,at:clock}),readHtml:acquisition.readHtml,parseListings:acquisition.parseListings,
    enrichObservation:acquisition.enrichObservation,compatiblePlayers:acquisition.compatiblePlayers,
    resolvePlayers:acquisition.resolvePlayers,
    probeCandidate:async()=>({kind:'deferred',reason:'unverified',retryAfterMs:300000}),
  });
  try {
    await coordinator.refresh(true);
    const deadline=Date.now()+3000;
    let count=0;
    while(Date.now()<deadline){
      const reply=await coordinator.command({kind:'sources'});
      if(reply.kind==='sources')count=reply.snapshot.games.find(row=>row.gameId==='wwe-7918776731145')?.candidates.length??0;
      if(count===24)break;
      await new Promise(resolve=>setTimeout(resolve,5));
    }
    assert.equal(count,24);
  } finally {
    await coordinator.stop();
    rmSync(directory,{recursive:true,force:true});
  }
});

for(const capture of fixture.posts)test(`${capture.id} rejects stale posts, replay sections, missing broadcast time and unrelated targets`,async()=>{
  const registered=source(capture.id);
  const cases=[
    capture.detail.replace(/8\s*PM ET/gi,'').replace(/iso=20261026T2000/g,'iso=20261026')+
      '<meta property="article:published_time" content="2026-10-27T00:00:00Z"><time class="entry-date" datetime="2026-10-27T00:00:00Z">Published today</time>',
    capture.detail.replace(/Live Stream(?: Source [123]| HD)|If Dailymotion Live Links/g,'Replay'),
    capture.detail.replace(/10\/26\/(26|2026)/g,'10/19/$1'),
  ];
  for(const detail of cases){const collector=createFixtureCollector();collector.enqueueFixture({url:registered.url,body:capture.home,clockMs:now});collector.enqueueFixture({url:capture.url,body:detail});const body=await collector.readHtml(registered.url,signal());assert.equal(collector.parseListings(registered,body,now).observations.length,0);}
  const collector=createFixtureCollector();collector.enqueueFixture({url:registered.url,body:capture.home.replaceAll('10-26','10-19'),clockMs:now});
  const body=await collector.readHtml(registered.url,signal());assert.equal(collector.parseListings(registered,body,now).outcome,'empty');
  assert.equal(collector.fixtureRequests().length,1);
  for(const url of ['https://educationtime.co.in/category/alpha.php?live=ch85_HD','https://educationtime.co.in/busy/generic.php?tab=1_RAW&redirect=evil','https://blog.djt2.com/path/to/ths5O3'])assert.equal(validEventPagePair(capture.url,url),false);
});

test('FoxTrend follows only the captured home and Fight redirects',async()=>{
  for(const [from,to,body] of [['https://foxtrend.app/home','https://foxtrend.fyi/',fixture.fox.home],['https://foxtrend.app/Fight','https://foxtrend.fyi/UFC',fixture.fox.ufc]]){
    const collector=createFixtureCollector();collector.enqueueFixture({url:from,status:301,headers:{location:to}});collector.enqueueFixture({url:to,body});
    assert.equal(await collector.readHtml(from,signal()),body);
  }
  for(const to of ['https://foxtrend.fyi/other','https://evil.example/UFC']){
    const collector=createFixtureCollector();collector.enqueueFixture({url:'https://foxtrend.app/Fight',status:301,headers:{location:to}});
    await assert.rejects(collector.readHtml('https://foxtrend.app/Fight',signal()),/source-moved/);
  }
});

test('FoxTrend collects its redirected WWE publication and exact external player',async()=>{
  const collector=createFixtureCollector();const registered=source('foxtrend-sports');
  collector.enqueueFixture({url:registered.url,status:301,headers:{location:'https://foxtrend.fyi/'}});
  collector.enqueueFixture({url:'https://foxtrend.fyi/',body:fixture.fox.homeWithCategory});
  collector.enqueueFixture({url:'https://foxtrend.fyi/UFC',body:fixture.fox.ufc});
  const result=collector.parseListings(registered,await collector.readHtml(registered.url,signal()),now);
  const nxt=result.observations.find(row=>row.title==='WWE NXT');assert.ok(nxt);assert.equal(nxt.kickoff,1793145600000);
  collector.enqueueFixture({url:nxt.url,body:fixture.fox.detail});
  const detail=await collector.readHtml(nxt.url,signal());
  const players=collector.compatiblePlayers('nxt',nxt,detail);assert.equal(players.length,1);
  assert.ok(validEventPagePair(nxt.url,'https://foxiy.st/event/ppv-wwe-nxt'));
  assert.equal(validEventPagePair(nxt.url,'https://foxiy.st/event/ppv-wwe-raw'),false);
});

test('Dated-post source reads keep fresh empty, parser change and upstream block distinct',async()=>{
  const registered=source('watchwrestling-re');
  const empty=createFixtureCollector();empty.enqueueFixture({url:registered.url,clockMs:now,body:'<h2 class="entry-title"><a href="https://watchwrestling.re/wwe-nxt-10-20-26-20th-october-2026/">WWE NXT 10/20/26</a></h2>'});
  assert.equal(empty.parseListings(registered,await empty.readHtml(registered.url,signal()),now).outcome,'empty');
  const changed=createFixtureCollector();changed.enqueueFixture({url:registered.url,body:'<h1>New layout</h1>'});
  await assert.rejects(changed.readHtml(registered.url,signal()),/parser-changed/);
  const blocked=createFixtureCollector();blocked.enqueueFixture({url:registered.url,status:403});
  await assert.rejects(blocked.readHtml(registered.url,signal()),/http-403/);
});

test('Dated-post discovery uses the fixture clock to avoid reviving an expired broadcast',async()=>{
  const collector=createFixtureCollector();const capture=fixture.posts[0];const registered=source(capture.id);
  collector.enqueueFixture({url:registered.url,body:capture.home,clockMs:now+14*86400000});
  collector.enqueueFixture({url:capture.url,body:capture.detail});
  const body=await collector.readHtml(registered.url,signal());
  assert.equal(collector.parseListings(registered,body,now+14*86400000).outcome,'empty');
  assert.equal(collector.fixtureRequests().length,1);
});
