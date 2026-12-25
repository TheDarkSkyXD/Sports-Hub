import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFixtureCollector,SOURCES} from '../lib/football/adapters/sources.ts';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import {GameSchema,type Observation} from '../lib/football/shared.ts';
import {matchObservation} from '../lib/football/domain/matching.ts';

const at=Date.parse('2026-10-12T14:00:00Z');
const eventUrl='https://ms.buffstream.io/mma-streams/dana-whites-contender-series-season-10-week-10-live-stream';
const playerUrl='https://embedsports.me/boxing/dana-white-s-contender-series-season-10-week-10-stream-1';
const listing=`<a href="${eventUrl}"><h4>Dana Whites Contender Series Season 10 Week 10 vs Live Broadcast</h4><p>2026-10-13, Tuesday - 07:00 pm ET</p></a>`;
const detail=`<link rel="canonical" href="${eventUrl.replace('https:','http:')}"><h1>Dana Whites Contender Series Season 10 Week 10 Live Stream</h1><iframe src="${playerUrl}"></iframe>`;

for(const id of ['markkystreams-ufc','ecrackstreams-ufc','crackstreams-so-ufc','crackstreams-ws-ufc','streameasthd-ufc']) {
  test(`${id} resolves its captured UFC player through native and playback policies`,async()=>{
    const source=SOURCES.find(source=>source.id===id);
    assert.ok(source);
    const collector=createFixtureCollector();
    const parsed=collector.parseListings(source,listing,at);
    assert.equal(parsed.outcome,'parsed');
    const observation=parsed.observations[0];
    assert.equal(observation.league,'ufc');
    const players=await collector.resolvePlayers('ufc-contender-series',observation,detail,new AbortController().signal);
    assert.equal(players.length,1);
    assert.deepEqual(players[0].locator,{provider:'event-page',gameId:'ufc-contender-series',eventUrl,serverUrl:playerUrl});
    assert.equal(validEventPagePair(eventUrl,playerUrl),true);
    for(const invalid of [detail.replace('rel="canonical"','rel="alternate"'),
      detail.replace(playerUrl,playerUrl.replace('week-10','week-9')),
      detail.replace('embedsports.me/','embedsports.me.attacker.test/'),
      detail.replace('embedsports.me/boxing/','embedsports.me/baseball/')])
      assert.deepEqual(collector.compatiblePlayers('ufc-contender-series',observation,invalid),[]);
    assert.equal(validEventPagePair(eventUrl,playerUrl.replace('week-10','week-9')),false);
    assert.equal(validEventPagePair(eventUrl,`${playerUrl}?redirect=https://example.com`),false);
  });
}

test('the published SmackDown card survives its streaming suffix without admitting generic WWE links',async()=>{
  const collector=createFixtureCollector();
  const source=SOURCES.find(row=>row.id==='streameasthd-wwe');
  assert.ok(source);
  const url='https://streameasthd.app/wwe-streams/wwe-friday-night-smackdown-live-stream';
  const server='https://sportsframe.me/boxing/wwe-friday-night-smackdown-stream-1';
  const cards=`<h1>WWE Schedule</h1>
    <a href="https://streameasthd.app/wwe-streams/wwe-ppv-events-live-stream"><h4>WWE PPV Events vs Watch Live Stream</h4><p>2026-12-18, Friday - 12:00 am ET</p></a>
    <a href="${url}"><h4>WWE Friday Night Smackdown vs Stream Online</h4><p>2026-12-18, Friday - 08:00 pm ET</p></a>`;
  const {observations}=collector.parseListings(source,cards,Date.parse('2026-12-18T15:00Z'));
  assert.deepEqual(observations.map(row=>[row.title,row.league,row.kickoff]),
    [['WWE Friday Night SmackDown','wwe',Date.parse('2026-12-19T01:00Z')]]);
  const [feed]=await collector.resolvePlayers('wwe-1',observations[0],
    `<link rel="canonical" href="${url}"><iframe src="${server}"></iframe>`,new AbortController().signal);
  assert.deepEqual(feed?.locator,{provider:'event-page',gameId:'wwe-1',eventUrl:url,serverUrl:server});
});

test('short Collision listings match the full AEW show name only on the correct broadcast date',()=>{
  const collector=createFixtureCollector();
  const now=Date.parse('2026-12-18T15:00Z');
  const game=GameSchema.parse({id:'aew-63425285301383',league:'aew',name:'AEW Saturday Night Collision',
    date:'2026-12-20T01:00:00.000Z',wrestling:{eventId:'63425285301383'},status:'unknown',lifecycle:'unknown',detail:'Status unavailable'});
  const listing=`<a href="https://ms.buffstream.io/mma-streams/aew-collision-live-stream"><h4>AEW Collision vs Full Live Stream</h4><p>2026-12-18, Friday - 08:00 pm ET</p></a>`;
  for(const id of ['markkystreams-ufc','ecrackstreams-ufc','crackstreams-so-ufc','crackstreams-ws-ufc','streameasthd-ufc']){
    const source=SOURCES.find(row=>row.id===id);
    assert.ok(source);
    const [early]=collector.parseListings(source,listing,now).observations;
    assert.equal(early.title,'AEW Collision');
    assert.equal(matchObservation(early,[game],now).kind,'unmatched');
    const [onTime]=collector.parseListings(source,listing.replace('18, Friday','19, Saturday'),now).observations;
    assert.deepEqual(matchObservation(onTime,[game],now),{kind:'matched',gameId:game.id});
    assert.equal(matchObservation({...onTime,title:'AEW Dynamite'},[game],now).kind,'unmatched');
  }
});

const eventCases=[
  {ids:['markkystreams-boxing','ecrackstreams-boxing','crackstreams-so-boxing','crackstreams-ws-boxing','streameasthd-boxing'],
    league:'boxing',title:'Luis Castillo vs Jorge Zarate',path:'boxing-streams/luis-castillo',player:'boxing/luis-castillo-vs-jorge-zarate'},
  {ids:['streameasthd-wwe'],league:'wwe',title:'Monday Night RAW',path:'wwe-streams/monday-night-raw',player:'boxing/monday-night-raw'},
  {ids:['streameasthd-ufc'],league:'aew',title:'AEW Dynamite',path:'mma-streams/aew-dynamite',player:'boxing/aew-dynamite'},
  {ids:['streameasthd-f1'],league:'f1',title:'F1 Singapore Grand Prix',path:'motor-streams/f1-singapore-grand-prix',player:'motorsports/sky-sports-f1-sky-f1'},
  {ids:['buffstream-motogp'],league:'motogp',title:'MotoGP Indonesia GP Free Practice Nr 1',path:'motor-streams/motogp-indonesia-gp-free-practice-nr-1',player:'motorsports/motogp-qualifying-motogp-main-race'},
] satisfies Array<{ids:string[];league:Observation['league'];title:string;path:string;player:string}>;

for(const fixture of eventCases)for(const sourceId of fixture.ids) {
  test(`${sourceId} resolves its captured ${fixture.league} player without team fields`,async()=>{
    const collector=createFixtureCollector();
    const url=`https://${sourceId==='streameasthd-wwe'||fixture.league==='aew'?'streameasthd.app':'ms.buffstream.io'}/${fixture.path}-live-stream`;
    const serverUrl=`https://embedsports.me/${fixture.player}-stream-1`;
    const observation:Observation={id:`${sourceId}:event`,sourceId,url,title:fixture.title,
      league:fixture.league,teams:null,kickoff:at,rawTime:new Date(at).toISOString(),observedAt:at,parserVersion:3};
    const body=`<link rel="canonical" href="${url}"><h1>${fixture.title} Live Stream</h1><iframe src="${serverUrl}"></iframe>`;
    const players=await collector.resolvePlayers('event',observation,body,new AbortController().signal);
    assert.equal(players.length,1);
    assert.deepEqual(players[0].locator,{provider:'event-page',gameId:'event',eventUrl:url,serverUrl});
    assert.equal(validEventPagePair(url,serverUrl),true);
    assert.deepEqual(collector.compatiblePlayers('event',observation,body.replace('rel="canonical"','rel="alternate"')),[]);
    assert.equal(validEventPagePair(url,serverUrl.replace('embedsports.me/','embedsports.me.attacker.test/')),false);
    assert.deepEqual(collector.compatiblePlayers('event',observation,body.replace(serverUrl,'https://embedsports.me/baseball/unrelated-stream-1')),[]);
    if(fixture.league==='boxing') {
      assert.deepEqual(collector.compatiblePlayers('event',{...observation,title:'Luis Castillo vs Someone Else'},body),[]);
    }
  });
}
