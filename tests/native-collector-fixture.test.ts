import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import { createNativeCollector } from '../native/collector/bridge.cjs';
import { createFootballCoordinator } from '../lib/football/runtime/composition.ts';
import {Worker} from 'node:worker_threads';
import {z} from 'zod';
import {nativeDomain} from '../lib/football/domain/native.ts';
import {createFixtureSchedule, SCHEDULES} from '../lib/football/adapters/schedule.ts';
import {createFixtureCollector,SourceFetchError,SOURCES} from '../lib/football/adapters/sources.ts';

const sourceUrl=SOURCES.find(source=>source.id==='nflstreams')?.url;
assert.ok(sourceUrl);

async function waitForRequest(collector:ReturnType<typeof createFixtureCollector>,url:string) {
  for(let attempt=0;attempt<200;attempt++){
    if(collector.fixtureRequests().some(request=>request.url===url))return;
    await new Promise(resolve=>setTimeout(resolve,1));
  }
  assert.fail(`Native request did not start: ${url}`);
}

test('boxing schedules still load without polling the retired Streamed catalog', async () => {
  const fixture = createFixtureSchedule();
  const source = SOURCES.find(item => item.id === 'livesportpro');
  const boxing = SCHEDULES.find(item => item.id === 'boxing');
  assert.ok(source && boxing);
  fixture.enqueueFixture({url: source.url, body: '[]'});
  await fixture.readSchedule(boxing, Date.parse('2026-12-18T18:00Z'), new AbortController().signal);
  const requests = fixture.fixtureRequests().map(request => new URL(request.url).hostname);
  assert.ok(requests.includes(new URL(source.url).hostname));
  assert.equal(requests.includes('streamed.st'), false);
  assert.equal(SOURCES.some(item => item.id === 'streamed'), false);
});

test('retired catalog links cannot be reopened from saved game data', () => {
  const collector = createFixtureCollector();
  const eventId = 'buffalo-sabres-vs-dallas-stars-2591545';
  for (const [source, origin] of [['streamed', 'https://streamed.st'], ['sportsupa', 'https://streamed.pk']]) {
    const locator = {provider:'catalog-stream', gameId:'nhl-401892458', source, eventId,
      eventUrl:origin + '/watch/' + eventId, sourceName:'golf', sourceId:'2123', streamNo:1,
      kickoff:Date.parse('2026-10-08T23:00Z'), title:'Buffalo Sabres vs Dallas Stars', teams:null};
    assert.equal(nativeDomain('catalogPlaybackUrl', [locator], z.string().nullable()), null);
    assert.equal(collector.allowedDiscoveryUrl(locator.eventUrl), false);
    assert.equal(collector.allowedDiscoveryUrl(origin + '/api/stream/golf/2123'), false);
    assert.equal(collector.allowedDiscoveryUrl(origin + '/api/matches/all'), false);
  }
});

test('stopping the coordinator cancels and drains a pending native listing', async context => {
  const source = SOURCES.find(item => item.id === 'nflstreams');
  assert.ok(source);
  const collector = createNativeCollector(true);
  collector.enqueueFixture(JSON.stringify({ url: source.url, pending: true }));
  const coordinator = createFootballCoordinator(':memory:', {
    sources: [source], schedules: [], sourceCollector: collector,
  });
  try {
    coordinator.start();
    await context.waitFor(() => assert.equal(JSON.parse(collector.fixtureRequests()).length, 1));
  } finally {
    await coordinator.stop();
  }
  assert.deepEqual(JSON.parse(collector.fixtureCancels()), [source.url]);
});

test('native fixture reader follows same-host redirects and enforces the complete body limit',async()=>{
  const collector=createFixtureCollector();
  const start='https://ms.buffstream.io/cfb-streams-live-26';
  const target='https://ms.buffstream.io/cfb-streams/montana-state-live-stream';
  collector.enqueueFixture({url:start,status:302,headers:{location:'/cfb-streams/montana-state-live-stream'}});
  collector.enqueueFixture({url:target,chunks:[{body:'captured-'},{body:'page'}]});
  assert.equal(await collector.readHtml(start,new AbortController().signal),'captured-page');
  assert.deepEqual(collector.fixtureRequests().map(request=>request.url),[start,target]);

  collector.enqueueFixture({url:sourceUrl,body:'x'.repeat(2*1024*1024+1)});
  await assert.rejects(collector.readHtml(sourceUrl,new AbortController().signal),error=>
    error instanceof SourceFetchError&&error.message==='response-too-large');
  collector.enqueueFixture({url:sourceUrl,body:'healthy-after-cap'});
  assert.equal(await collector.readHtml(sourceUrl,new AbortController().signal),'healthy-after-cap');
});

test('native fixture reader cancels a response body and recovers on the next request',async()=>{
  const collector=createFixtureCollector();
  const controller=new AbortController();
  collector.enqueueFixture({url:sourceUrl,chunks:[{body:'prefix-'},{body:'tail',delayMs:30_000}]});
  const read=collector.readHtml(sourceUrl,controller.signal);
  await waitForRequest(collector,sourceUrl);
  await new Promise(resolve=>setTimeout(resolve,20));
  controller.abort(new DOMException('Canceled','AbortError'));
  await assert.rejects(read,error=>error instanceof DOMException&&error.name==='AbortError');
  assert.ok(collector.fixtureCancels().includes(sourceUrl));
  collector.enqueueFixture({url:sourceUrl,body:'fresh'});
  assert.equal(await collector.readHtml(sourceUrl,new AbortController().signal),'fresh');
});

test('native fixture reader preserves a timed-out read without poisoning later reads',async()=>{
  const collector=createFixtureCollector();
  collector.enqueueFixture({url:sourceUrl,failure:{message:'timed out'}});
  await assert.rejects(collector.readHtml(sourceUrl,new AbortController().signal),error=>
    error instanceof DOMException&&error.name==='TimeoutError');
  collector.enqueueFixture({url:sourceUrl,body:'recovered'});
  assert.equal(await collector.readHtml(sourceUrl,new AbortController().signal),'recovered');
});

test('native caller cancellation settles pending siblings after a stream failure',async()=>{
  const collector=createFixtureCollector();
  const source=SOURCES.find(item=>item.id==='livesportpro');
  assert.ok(source);
  const catalog=readFileSync(new URL('./fixtures/broad-sources/livesportpro.json',import.meta.url),'utf8');
  const row=collector.parseListings(source,catalog,Date.parse('2026-10-08T21:10:00Z')).observations
    .find(item=>item.title==='Buffalo Sabres vs Dallas Stars');
  assert.ok(row);
  const event=JSON.parse(catalog).find((item:{id:string})=>row.url.endsWith(item.id));
  event.sources=[1,2,3,4].map(id=>({source:'golf',id:String(id)}));
  const urls=event.sources.map((item:{id:string})=>`https://api.kultsport.com/api/stream/golf/${item.id}`);
  collector.enqueueFixture({url:urls[0],failure:{message:'stream read failed'},delayMs:10});
  for(const url of urls.slice(1))collector.enqueueFixture({url,pending:true});
  const controller=new AbortController();
  const resolution=collector.resolvePlayers('401892458',row,JSON.stringify(event),controller.signal);
  await Promise.all(urls.map(url=>waitForRequest(collector,url)));
  controller.abort(new DOMException('Canceled','AbortError'));
  await assert.rejects(resolution,error=>error instanceof DOMException&&error.name==='AbortError');
  assert.deepEqual(collector.fixtureRequests().map(request=>request.url).sort(),urls);
  for(const url of urls.slice(1))assert.ok(collector.fixtureCancels().includes(url),`unsettled sibling: ${url}`);
});

async function workerRead(index:number):Promise<string> {
  const worker=new Worker(new URL('./native-collector-worker.mjs',import.meta.url),
    {workerData:index,execArgv:['--experimental-strip-types']});
  try {
    return await new Promise<string>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(new Error(`Native collector worker ${index} did not finish`)),10_000);
      worker.once('message',value=>{clearTimeout(timer);resolve(String(value));});
      worker.once('error',error=>{clearTimeout(timer);reject(error);});
      worker.once('exit',code=>{if(code!==0){clearTimeout(timer);reject(new Error(`Native collector worker exited ${code}`));}});
    });
  } finally { await worker.terminate(); }
}

test('native collector survives ten worker unloads between main-thread fixture reads',async()=>{
  const collector=createFixtureCollector();
  collector.enqueueFixture({url:sourceUrl,body:'main-before'});
  assert.equal(await collector.readHtml(sourceUrl,new AbortController().signal),'main-before');
  for(let index=0;index<10;index++)assert.equal(await workerRead(index),`worker-${index}`);
  collector.enqueueFixture({url:sourceUrl,body:'main-after'});
  assert.equal(await collector.readHtml(sourceUrl,new AbortController().signal),'main-after');
});
