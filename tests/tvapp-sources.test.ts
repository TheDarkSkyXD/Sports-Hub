import {test} from 'node:test';
import assert from 'node:assert/strict';
import {SOURCES,compatiblePlayers,enrichObservation,parseListings,tvappPlayers} from '../lib/football/adapters/sources.ts';
import {matchObservation} from '../lib/football/domain/matching.ts';
import type {Game} from '../lib/football/shared.ts';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import {tvappProvider} from '../lib/playback/providers/tvapp.ts';
import {tvappIdentity} from '../lib/playback/providers/tvapp-catalog.ts';
import {comparePublishedEvent,expectedEvent} from '../lib/playback/identity.ts';
import type {Requester} from '../lib/playback/providers/public-page.ts';

const source=SOURCES.find(source=>source.id==='tvapp');
assert.ok(source);
const kickoff=Date.parse('2026-10-03T19:30:00Z');
const listing={id:'illinois-vs-purdue-2498915',title:'Illinois vs Purdue',category:'american-football',date:kickoff,
  teams:{home:{name:'Illinois'},away:{name:'Purdue'}},sources:[{source:'ultra',id:'2498915'}]};
const parsed=parseListings(source,JSON.stringify([listing]),kickoff);
assert.equal(parsed.outcome,'parsed');
const observation=parsed.observations[0];
assert.ok(observation);
const url='https://tvapp1.pk/watch/2498915';
const playback={root:{kind:'playlist' as const,identity:'fixture',
  async read(){return {status:200 as const,body:null,contentType:'application/vnd.apple.mpegurl'};},
  resolve(){return null;}},close(){}};
const html=`<link rel="canonical" href="${url}"><meta property="og:url" content="${url}">
  <meta property="og:title" content="Illinois vs Purdue - Live Stream Free in HD | TheTVApp">
  <meta name="description" content="Watch Illinois vs Purdue live stream free in HD on TheTVApp. Multiple Premium stream sources available.">
  <div id="player-frame"></div><script type="module" src="/_astro/_slug_.astro_astro_type_script_index_0_lang._mnRBTCV.js"></script>`;

test('TVApp publishes its exact free watch page as a candidate before media probing',()=>{
  assert.equal(validEventPagePair(url,url),true);
  const rows=compatiblePlayers('ncaaf-401858472',enrichObservation(observation,html),html);
  assert.equal(rows.length,1);
  assert.deepEqual(rows[0].locator,{provider:'event-page',gameId:'ncaaf-401858472',eventUrl:url,serverUrl:url});
  assert.equal(enrichObservation(observation,html).kickoff,kickoff);
});

test('TVApp candidates require catalog timing, the same matchup and a free public player page',()=>{
  const variants=[html.replace('rel="canonical"','rel="other"'),html.replace('property="og:url"','property="og:other"'),
    html.replace('Illinois vs Purdue - Live Stream','Other vs Game - Live Stream'),
    html.replace('Watch Illinois vs Purdue live stream free in HD','Subscribe to watch Illinois vs Purdue'),
    html.replace('id="player-frame"','id="other"'),html.replaceAll(url,'https://tvapp1.pk/watch/9999999')];
  for(const page of variants)assert.deepEqual(compatiblePlayers('ncaaf-401858472',observation,page),[]);
  assert.deepEqual(compatiblePlayers('ncaaf-401858472',{...observation,kickoff:null},html),[]);
  assert.deepEqual(compatiblePlayers('ncaaf-401858472',{...observation,teams:null},html),[]);
  assert.deepEqual(compatiblePlayers('ncaaf-401858472',{...observation,sourceId:'methstreams'},html),[]);
  for(const value of [url.replace('2498915','9999999'),url.replace('tvapp1.pk','tvapp1.pk.attacker.test'),`${url}?channel=1`,`${url}#player`,url.replace('https:','http:')])
    assert.equal(validEventPagePair(url,value),false,value);
});

test('TVApp keeps a football matchup when the catalog also contains a standalone broadcast',()=>{
  const at=Date.parse('2026-10-05T19:00:00Z');
  const starts=Date.parse('2026-10-06T00:15:00Z');
  const broadcast={id:'live-event_manningcast-live-stream',title:'ManningCast',category:'american-football',
    date:starts,teams:null};
  const matchup={id:'new-orleans-saints-vs-atlanta-falcons-2475437',
    title:'New Orleans Saints vs Atlanta Falcons',category:'american-football',date:starts,
    teams:{home:{name:'New Orleans Saints'},away:{name:'Atlanta Falcons'}}};
  const result=parseListings(source,JSON.stringify([broadcast,matchup]),at);
  assert.equal(result.outcome,'parsed');
  assert.equal(result.observations.length,1);
  const event=result.observations[0];
  assert.equal(event.url,'https://tvapp1.pk/watch/2475437');
  assert.deepEqual(event.teams,['New Orleans Saints','Atlanta Falcons']);
  const team=(name:string,id:string)=>({name,id,short:name,abbreviation:name.slice(0,3),color:'112233',score:'0'});
  const game:Game={id:'401872979',league:'nfl',name:'Atlanta Falcons at New Orleans Saints',
    date:'2026-10-06T00:15:00Z',home:team('New Orleans Saints','espn:nfl:18'),
    away:team('Atlanta Falcons','espn:nfl:1'),status:'pre',lifecycle:'scheduled',detail:'Scheduled',redzone:false};
  assert.deepEqual(matchObservation(event,[game],at),{kind:'matched',gameId:'401872979'});
});

test('TVApp keeps tomorrow Southern Miss against Troy when the title uses Mississippi',()=>{
  const at=Date.parse('2026-10-05T23:00:00Z');
  const starts=Date.parse('2026-10-07T00:00:00Z');
  const match={id:'live_cfb_troy-southern-miss-live-streaming-663788736',
    title:'Troy Trojans vs Southern Mississippi Golden Eagles',category:'american-football',date:starts,
    teams:{home:{name:'Southern Miss Golden Eagles'},away:{name:'Troy Trojans'}},
    sources:[{source:'delta',id:'live_cfb_troy-southern-miss-live-streaming-663788736'}]};
  const result=parseListings(source,JSON.stringify([match]),at);
  assert.equal(result.outcome,'parsed');
  assert.equal(result.observations.length,1);
  const observation=result.observations[0];
  assert.deepEqual(observation.teams,['Southern Miss Golden Eagles','Troy Trojans']);
  assert.equal(observation.kickoff,starts);
  const team=(id:string,name:string)=>({id,name,short:name,abbreviation:name.slice(0,3),color:'112233',score:null});
  const game:Game={id:'ncaaf-401871090',league:'ncaaf',name:'Southern Miss Golden Eagles at Troy Trojans',
    date:new Date(starts).toISOString(),home:team('espn:ncaaf:2653','Troy Trojans'),
    away:team('espn:ncaaf:2572','Southern Miss Golden Eagles'),status:'pre',lifecycle:'scheduled',detail:'Scheduled',redzone:false};
  assert.deepEqual(matchObservation(observation,[game],at),{kind:'matched',gameId:game.id});
  assert.deepEqual(tvappIdentity(match),{
    watchUrl:'https://tvapp1.pk/watch/663788736',title:match.title,category:'american-football',
    teams:['Southern Miss Golden Eagles','Troy Trojans'],kickoff:starts,sources:match.sources,
  });
  const conflicting={...match,teams:{home:{name:'Georgia Bulldogs'},away:{name:'Troy Trojans'}}};
  const row=parseListings(source,JSON.stringify([conflicting]),at).observations[0];
  assert.deepEqual(row.teams,['Georgia Bulldogs','Troy Trojans']);
  assert.equal(matchObservation(row,[game],at).kind,'unmatched');
  const fresh=tvappIdentity(conflicting);assert.ok(fresh);
  assert.equal(comparePublishedEvent(expectedEvent(game),{title:fresh.title,teams:fresh.teams,kickoff:fresh.kickoff,category:fresh.category}),'conflicting');
});

test('TVApp rejects malformed matchup identifiers and dates despite standalone broadcasts',()=>{
  const at=Date.parse('2026-10-05T19:00:00Z');
  const broadcast={id:'live-event_manningcast-live-stream',title:'ManningCast',category:'american-football',
    date:Date.parse('2026-10-06T00:15:00Z'),teams:null};
  const matchup={id:'new-orleans-saints-vs-atlanta-falcons',title:'New Orleans Saints vs Atlanta Falcons',
    category:'american-football',date:broadcast.date,
    teams:{home:{name:'New Orleans Saints'},away:{name:'Atlanta Falcons'}}};
  assert.equal(parseListings(source,JSON.stringify([broadcast,matchup]),at).outcome,'parser-changed');
  assert.equal(parseListings(source,JSON.stringify([{...broadcast,date:0},matchup]),at).outcome,'parser-changed');
});

test('TVApp plays the ultra and nova players its shared catalog publishes for the event',async()=>{
  const at=Date.parse('2026-11-15T12:00:00Z');
  const darts={id:'32251',title:'Grand Slam of Darts | Day 2, Session 1',category:'darts',date:Date.parse('2026-11-15T13:00:00Z'),
    sources:[{source:'ultra',id:'32251'},{source:'nova',id:'32251',urls:['https://taifood-blog.asia/embed/grand-slam-of-darts--day-2-session-1-32251']}]};
  const match={id:'31954',title:'New England Patriots vs Detroit Lions',category:'american-football',date:Date.parse('2026-11-15T14:30:00Z'),
    sources:[{source:'ultra',id:'31954'},{source:'nova',id:'31954',urls:['https://taifood-blog.asia/embed/nfl/2026-11-15/ne-det']}]};
  const catalog=JSON.stringify([darts,match]);
  const event=parseListings(source,catalog,at).observations[0];
  assert.ok(event);
  const watch='https://tvapp1.pk/watch/31954';
  assert.equal(event.url,watch);
  const page=`<link rel="canonical" href="${watch}"><meta property="og:url" content="${watch}">
    <meta property="og:title" content="${match.title} - Live Stream Free in HD | TheTVApp">
    <meta name="description" content="Watch ${match.title} live stream free in HD on TheTVApp.">
    <div id="player-frame"></div>`;
  const requested:string[]=[];
  const read=async(address:string)=>{requested.push(address);return catalog;};
  const players=await tvappPlayers('401772950',event,page,new AbortController().signal,read);
  assert.deepEqual(requested,['https://tvapp1.pk/api/matches.json']);
  assert.deepEqual(players.map(row=>row.locator.provider==='tvapp'&&[row.label,row.locator.source,row.locator.sourceId,row.locator.streamNo]),
    [['TVApp · Premium 1 HD','ultra','31954',1],['TVApp · Premium 2 HD','nova','31954',1]]);
  const opened:string[]=[];
  const provider=tvappProvider(async address=>new Response(await read(address.href),{headers:{'content-type':'application/json'}}),
    async destination=>{opened.push(destination.href);return playback;});
  for(const row of players)if(row.locator.provider==='tvapp')await provider.open(row.locator,new AbortController().signal,'probe');
  assert.deepEqual(opened,['https://tvapp1.pk/watch/31954','https://taifood-blog.asia/embed/nfl/2026-11-15/ne-det']);
  opened.length=0;
  const primary=players[0].locator;
  assert.equal(primary.provider,'tvapp');
  const video=await provider.open(primary,new AbortController().signal,'verification');
  assert.deepEqual(video.player,{url:watch,referer:watch});
  assert.equal(video.root,null);
  assert.deepEqual(opened,[]);
  const nova=players[1].locator;
  assert.ok(nova.provider==='tvapp');
  const alternate=await provider.open(nova,new AbortController().signal,'verification');
  assert.deepEqual(alternate.player,{url:'https://taifood-blog.asia/embed/nfl/2026-11-15/ne-det',referer:watch});
  for (const [locator, verified] of [[primary, video], [nova, alternate]] as const) {
    const viewer = await provider.open(locator, new AbortController().signal, 'playback');
    assert.deepEqual(viewer.player, verified.player);
    viewer.close();
  }
  assert.deepEqual(opened,[]);
  assert.equal((await provider.link(nova,new AbortController().signal)).href,'https://taifood-blog.asia/embed/nfl/2026-11-15/ne-det');
  const moved=JSON.stringify([{...match,sources:[match.sources[0],{...match.sources[1],urls:['https://other.example/embed/nfl/2026-11-15/ne-det']}]}]);
  const movedProvider=tvappProvider(async()=>new Response(moved,{headers:{'content-type':'application/json'}}),
    async()=>{throw new Error('must not open an unpublished player');});
  await assert.rejects(movedProvider.open(nova,new AbortController().signal,'probe'),/TVApp selected stream changed/);
  await assert.rejects(movedProvider.open(nova,new AbortController().signal,'playback'),/TVApp selected stream changed/);
});

test('TVApp playback accepts the same normalized title-only matchup as discovery',async()=>{
  const match={...listing,title:'Illinois  vs Purdue',teams:null};
  const event=parseListings(source,JSON.stringify([match]),kickoff).observations[0];
  assert.ok(event);
  const read=async()=>JSON.stringify([match]);
  const rows=await tvappPlayers('ncaaf-401858472',event,html,new AbortController().signal,read);
  assert.equal(rows.length,1);
  assert.equal(rows[0].locator.provider,'tvapp');
  const requests:string[]=[];
  const requester:Requester=async address=>new Response(await read(address.href),
    {headers:{'content-type':'application/json'}});
  const provider=tvappProvider(requester,async destination=>{requests.push(destination.href);return playback;});
  await provider.open(rows[0].locator,new AbortController().signal,'probe');
  assert.deepEqual(requests,['https://tvapp1.pk/watch/2498915']);
});

test('TVApp checks share a short catalog snapshot and revalidate each player independently', async t => {
  let clock = kickoff;
  t.mock.method(Date, 'now', () => clock);
  const signal = new AbortController().signal;
  const [row] = await tvappPlayers('ncaaf-401858472', observation, html, signal, async () => JSON.stringify([listing]));
  assert.equal(row.locator.provider, 'tvapp');
  let calls = 0;
  const other = {...listing, id: '31954', title: 'New England Patriots vs Detroit Lions', teams: undefined,
    sources: [{source: 'ultra', id: '31954'}]};
  const provider = tvappProvider(async () => { calls++; return Response.json([listing, other]); });
  const current = provider.open(row.locator, signal, 'verification');
  const otherWatch = 'https://tvapp1.pk/watch/31954';
  const second = provider.open({...row.locator, gameId:'nfl-401772950', eventUrl:otherWatch, sourceId:'31954',
    title:other.title, teams:['New England Patriots','Detroit Lions'], expectedEvent:undefined}, signal, 'verification');
  const changed = provider.open({...row.locator, sourceId: '99999'}, signal, 'verification');
  await assert.rejects(changed, /changed/);
  assert.equal((await current).player?.url, url);
  assert.equal((await second).player?.url, otherWatch);
  assert.equal(calls, 1);
  clock += 14_999;
  const next = await provider.open(row.locator, signal, 'verification');
  assert.equal(next.player?.url, url);
  next.close();
  assert.equal(calls, 1, 'Successive checks can reuse the same provider catalog');
  await provider.link(row.locator, signal);
  assert.equal(calls, 2, 'Playback still revalidates its selection');
  clock++;
  const expired = await provider.open(row.locator, signal, 'verification');
  expired.close();
  assert.equal(calls, 3, 'Reading a snapshot does not extend its lifetime');
});

test('TVApp refuses a duplicate player reference on reopen just as it does during discovery', async () => {
  const signal = new AbortController().signal;
  const read = async () => JSON.stringify([listing]);
  const [player] = await tvappPlayers('ncaaf-401858472', observation, html, signal, read);
  assert.equal(player.locator.provider, 'tvapp');
  const duplicate = { ...listing, sources: [...listing.sources, ...listing.sources] };
  assert.deepEqual(await tvappPlayers('ncaaf-401858472', observation, html, signal, async () => JSON.stringify([duplicate])), []);
  const provider = tvappProvider(async () => Response.json([duplicate]));
  await assert.rejects(provider.link(player.locator, signal), /TVApp matchup changed/);
});

test('TVApp does not resolve players from a catalog read finished after cancellation',async()=>{
  const controller=new AbortController();
  let enterCatalog=()=>{};
  const entered=new Promise<void>(resolve=>{enterCatalog=resolve;});
  let release=(value:string)=>{void value;};
  const catalogResponse=new Promise<string>(resolve=>{release=resolve;});
  const read=async()=>{enterCatalog();return catalogResponse;};
  const pending=tvappPlayers('ncaaf-401858472',observation,html,controller.signal,read);
  await entered;
  controller.abort();
  release(JSON.stringify([listing]));
  await assert.rejects(pending,error=>error instanceof Error&&error.name==='AbortError');
});
