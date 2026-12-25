import assert from 'node:assert/strict';
import test from 'node:test';
import {parseListings,allowedDiscoveryUrl,compatiblePlayers,createFixtureCollector,enrichObservation,missingPlayerReason} from '../lib/football/adapters/sources.ts';
import {SOURCE_REGISTRY} from '../lib/football/source-registry.ts';
import {matchObservation} from '../lib/football/domain/matching.ts';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import type {Game} from '../lib/football/shared.ts';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import {providerProbeIdentity} from '../lib/playback/provider-registry.ts';

const at=Date.parse('2026-10-12T14:00:00Z');
const capturedWnbaEventCard='<section class="lg" id="g-cat-nba-20261019"><a class="ev ev-plain" href="/event/m-atlanta-dream-vs-golden-state-valkyries-wnba-finals-game-2-1020" title="Atlanta Dream vs Golden State Valkyries (WNBA Finals Game 2)" data-start="1792454400"><span class="ev-t">Atlanta Dream vs Golden State Valkyries (WNBA Finals Game 2)</span><time datetime="2026-10-20T00:00:00Z">00:00 UTC</time></a></section>';

function source(id:string){
  const value=SOURCE_REGISTRY.find(source=>source.id===id);
  assert.ok(value,`Registered source ${id}`);
  return value;
}

test('PPV inventory exposes every published mirror in each supported category from one shared catalog',()=>{
  const ppv=source('ppv');
  const item=sourceInventory({at,revision:1,lastDiscoveryAt:at,browserCollectorsAvailable:true,sources:[ppv],
    observations:[],games:[],candidates:new Map(),attempts:{},sportsurgeCatalog:{current:null,lastComplete:null,previous:null},
    streameastCatalog:{current:null,lastComplete:null,previous:null}}).sources[0];
  assert.deepEqual(item.scopes.find(scope=>scope.league==='nba')?.publicUrls,
    ['https://ppv.st/#37','https://ppv.tj/#37','https://ppvs.pk/#37','https://ppv.rw/#37','https://ppv.ms/#37','https://ppv.bi/#37','https://ppv.ug/#37']);
  assert.deepEqual([...new Set(SOURCE_REGISTRY.filter(row=>row.family==='ppv').map(row=>row.url))],[ppv.url]);
});

test('Buffstreams collects dated NBA cards and preserves basketball coverage from its mirror',()=>{
  const html='<section class="hs" id="s-nba"><a class="hr hr-m" href="/event/m-washington-wizards-vs-brooklyn-nets-1012" title="Washington Wizards vs Brooklyn Nets" data-start="1791838800"><span class="hr-nm">Washington Wizards</span><span class="hr-nm">Brooklyn Nets</span><time datetime="2026-10-12T21:00:00Z"></time></a></section>';
  const result=parseListings(source('buffstreams'),html,at);
  assert.deepEqual(result.observations.map(row=>[row.league,row.teams,row.url,row.kickoff]),
    [['nba',['Washington Wizards','Brooklyn Nets'],'https://buffstreams.tips/event/m-washington-wizards-vs-brooklyn-nets-1012',1791838800000]]);
});

test('Trend48 inline schedule excludes soccer and permanent channels from supported dated events',()=>{
  const html='<script>var EVENTS={"byDate":{"2026-10-12":{"basketball":[{"t":"Washington Wizards vs Brooklyn Nets","pathPart":"m-washington-wizards-vs-brooklyn-nets-1012","start":1791838800000}],"football":[{"t":"Coventry City vs Newcastle United","pathPart":"soccer-123","start":1791838800000}],"american-football":[{"t":"NFL Network","pathPart":"ppv-nfl-network","start":0}]}},"dates":["2026-10-12"]};</script>';
  const result=parseListings(source('trend48'),html,at);
  assert.deepEqual(result.observations.map(row=>[row.league,row.title,row.kickoff]),[['nba','Washington Wizards vs Brooklyn Nets',1791838800000]]);
  assert.ok(allowedDiscoveryUrl(result.observations[0].url));
});

test('NBABitez collects published team cards and rejects navigation links',()=>{
  const html='<a class="match-card" href="/Washington-Wizards-vs-Brooklyn-Nets/74857"><span class="team-name">Washington Wizards</span><span class="team-name">Brooklyn Nets</span></a><a href="/teams/Atlanta-Hawks-live-stream/">Atlanta Hawks</a>';
  const result=parseListings(source('nbabitez'),html,at);
  assert.deepEqual(result.observations.map(row=>[row.league,row.teams,row.kickoff]),[['nba',['Washington Wizards','Brooklyn Nets'],null]]);
});

test('the shared Sportsurge board separates NCAA football, basketball and the scheduled pro leagues', () => {
  const collector = createFixtureCollector();
  const sources = ['sportsurgei-nhl', 'sportsurgei', 'sportsurgei-nba'].map(source);
  const card = (league: string, teams: string, id: number) =>
    `<div class="league-header"><span>${league}</span></div><a href="/${teams.replaceAll(' ', '-')}/${id}">
      ${teams.split(' vs ').map(team => `<span class="team-name">${team}</span>`).join('')}</a>`;
  const html = card('NCAAW', 'Oklahoma Sooners vs Southern U', 1) +
    card('NCAA', 'Florida Atlantic Owls vs UConn Huskies', 82719) +
    card('NCAAM', 'Texas A and M Aggies vs Holy Cross', 2) +
    card('NBA', 'Charlotte Hornets vs Oklahoma City Thunder', 76431) +
    card('NFL', 'Detroit Lions vs New England Patriots', 69871);
  const result = collector.parseListingBatch(sources, html, at);
  assert.deepEqual(result.map(r => [r.outcome, r.observations.map(o => [o.sourceId, o.league])]), [
    ['empty', []], ['parsed', [['sportsurgei', 'ncaaf'], ['sportsurgei', 'nfl']]], ['parsed', [['sportsurgei-nba', 'nba']]],
  ]);
  assert.deepEqual(result, sources.map(s => collector.parseListings(s, html, at)));
  assert.throws(() => collector.parseListingBatch([...sources, source('nbabitez')], html, at));
});

test('a shared JSON response retains independent validation and provider identities', () => {
  const collector = createFixtureCollector();
  const tv = ['tvapp-nba', 'tvapp', 'tvapp-nhl'].map(source);
  const html = JSON.stringify([
    { id: 'illinois-vs-purdue-2498915', title: 'Illinois vs Purdue', category: 'american-football', date: at },
    { id: 'wizards-vs-knicks-76430', title: 'Wizards vs Knicks', category: 'basketball', date: 0 },
  ]);
  const rows = collector.parseListingBatch(tv, html, at);
  assert.deepEqual(rows.map(r => r.outcome), ['parser-changed', 'parsed', 'empty']);
  assert.deepEqual(rows, tv.map(s => collector.parseListings(s, html, at)));
  const ppv = ['sportsupa', 'ppv'].map(source);
  const body = JSON.stringify({ success: true, streams: [{ category: 'Basketball', streams: [{
    id: 72, name: 'Wizards vs Knicks', tag: 'NBA', uri_name: 'nba/2026-10-12/wizards-knicks', starts_at: at / 1000,
  }] }] });
  const aliases = collector.parseListingBatch(ppv, body, at);
  assert.deepEqual(aliases.map(result => result.observations[0]?.id), ['sportsupa:72', 'ppv:72']);
  assert.deepEqual(aliases, ppv.map(s => collector.parseListings(s, body, at)));
});

test('linked college games reuse only validated feeds published for the same game', () => {
  const slug = 'Florida-Atlantic-Owls-vs-UConn-Huskies/82719';
  const html = `<div class="league-header">NCAA</div><a href="/${slug}"><span class="team-name">Florida Atlantic Owls</span>
    <span class="team-name">UConn Huskies</span></a>`;
  const [event] = parseListings(source('sportsurgei'), html, at).observations;
  assert.ok(event);
  const id = 'ncaaf-401874405';
  const feeds = [
    'https://live3.totalsportek10.com/Florida-Atlantic-Owls-vs-UConn-Huskies/82719',
    'https://ftrend.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1218t',
    'https://sportsguru.st/watch/espn-401874405',
    'https://hadcrak.cfd/?match=uconn-huskies-vs-florida-atlantic-owls',
    'https://aurasportshd.org/florida-atlantic-owls-vs-uconn-huskies/',
    'https://primenetwork.cyou/uconn-huskies-vs-florida-atlantic-owls-live-stream-2026-12-18/',
    'https://mackwatch.lol/2026/12/18/uconn-huskies-vs-florida-atlantic-owls/',
    'https://watchnova.lol/uconn-huskies-vs-florida-atlantic-owls-live-stream-2026-12-18/',
  ];
  const bad = [feeds[0].replace('82719','82720'), feeds[1].replace('owls','hawks'), feeds[2].replace('405','406'),
    feeds[3] + '&next=other', feeds[4].replace('.org/', '.org.example/'), feeds[5] + '#other'];
  const detail = [...feeds, ...bad].map((url,i) => `<input type="hidden" id="linkk${i}" value="${url}">`).join('');
  const players = compatiblePlayers(id, event, detail);
  assert.deepEqual(players.map(p => p.locator.provider === 'event-page' && p.locator.serverUrl), feeds);
  for (const { locator } of players) {
    assert.ok(locator.provider === 'event-page');
    const other = { ...locator, eventUrl: 'https://sportsfeed24.st/fixture/Florida%20Atlantic%20Owls-vs-UConn%20Huskies' };
    assert.equal(providerProbeIdentity(locator), providerProbeIdentity(other));
    assert.notEqual(providerProbeIdentity(locator), providerProbeIdentity({ ...other, gameId: 'ncaaf-401874406' }));
    assert.notEqual(providerProbeIdentity(locator), providerProbeIdentity({ ...other, eventUrl: 'https://sportsfeed24.st/' }));
  }
});

test('moved basketball catalogs preserve the selected event number through the published player',()=>{
  const slug='Charlotte-Hornets-vs-Oklahoma-City-Thunder/76431';
  const card=`<div class="league-header"><span>NBA</span></div><a class="modern-match-card" href="/${slug}">
    <div class="team-name">Charlotte Hornets</div><div class="team-name">Oklahoma City Thunder</div></a>`;
  const player=`https://live5.totalsportek10.com/${slug}`;
  for(const [id,catalog] of [['sportsurgei-nba','https://sportsurgez.st/'],['nbabitez','https://nbabite.vg/']]){
    const registered=source(id);
    assert.equal(registered.url,catalog);
    const [event]=parseListings(registered,card,at).observations;
    assert.equal(event.url,new URL('/'+slug,catalog).href);
    assert.ok(allowedDiscoveryUrl(event.url));
    assert.ok(validEventPagePair(event.url,player));
    const wrong=player.replace('76431','76430');
    const html=`<input type="hidden" id="linkk595019068" value="${player}"><input type="hidden" id="linkk2" value="${wrong}">`;
    assert.equal(compatiblePlayers('nba-1',event,html).length,1);
    for(const bad of [wrong,player+'?other=1',player.replace('live5.','other.'),player.replace('Hornets','Bulls')])
      assert.equal(validEventPagePair(event.url,bad),false);
  }
  assert.equal(parseListings(source('sportsurgei-nhl'),card,at).observations.length,0);
});

test('Sportsurge hockey pages use both team names when a player has no event number',()=>{
  const event='https://sportsurgez.st/Flyers-vs-Red-Wings/75887';
  for(const host of ['ripplestream.lol','sportylive.org']){
    const server=`https://${host}/flyers-vs-red-wings/`;
    assert.ok(validEventPagePair(event,server));
    assert.equal(validEventPagePair(event,server.replace('flyers','devils')),false);
    assert.equal(validEventPagePair(event,server+'?redirect=1'),false);
  }
});

test('IOHIT keeps the dated NHL fixture and its matching published embed',()=>{
  const title='Chicago Blackhawks vs Ottawa Senators';
  const slug='chicago-blackhawks-vs-ottawa-senators-2026-12-18';
  const catalog=`<li><a href="/${slug}/"><span class="w-when" data-ts="1797616800">18:00</span>
    <span class="w-txt">${title}<small>NHL</small></span></a></li>`;
  const [row]=parseListings(source('iohit'),catalog,1797594600000).observations;
  assert.equal(row?.kickoff,1797616800000);
  assert.deepEqual(row.teams,['Chicago Blackhawks','Ottawa Senators']);
  assert.ok(allowedDiscoveryUrl(row.url));
  const server=`https://iohit.st/embed/${slug}/`;
  const body=`<link rel="canonical" href="${row.url}"><h1>${title}</h1><span class="w-pill" data-ts="1797616800"></span>
    <textarea class="w-code">&lt;iframe src=&quot;${server}&quot;&gt;&lt;/iframe&gt;</textarea>`;
  assert.equal(compatiblePlayers('nhl-401891810',row,body).length,1);
  assert.equal(compatiblePlayers('nhl-401891810',row,body.replace('1797616800','1797703200')).length,0);
  assert.equal(validEventPagePair(row.url,server.replace('2026-12-18','2026-12-19')),false);
});

test('event times inside recommendations cannot replace the selected game clock',()=>{
  const title='UConn Huskies vs Florida Atlantic Owls';
  const game={id:'foxtrend-sports:game',sourceId:'foxtrend-sports',title,teams:['UConn Huskies','Florida Atlantic Owls'] as [string,string],
    league:'ncaaf' as const,url:'https://foxtrend.fyi/game/m-uconn-huskies-vs-florida-atlantic-owls-1218',
    kickoff:1797609600000,rawTime:'1797609600000',observedAt:1797594600000,parserVersion:3};
  const related='<a class="tf-ev" href="/game/m-cincinnati-bearcats-vs-alabama-crimson-tide-1218"><time datetime="2026-12-18T19:30:00Z"></time></a>';
  assert.deepEqual(enrichObservation(game,related),game);
  assert.deepEqual(enrichObservation(game,'<a href="/game/other">2026-12-18 2:30 PM ET</a>'),game);
  const own='<time datetime="2026-12-18T16:30:00Z"></time>';
  assert.equal(enrichObservation(game,related+own).kickoff,Date.parse('2026-12-18T16:30:00Z'));
});

test('NHLBite uses both teams and the published clock before selecting a dated hockey player',()=>{
  const slug='chicago-blackhawks-vs-ottawa-senators',title='Chicago Blackhawks vs Ottawa Senators';
  const page=`<a class="gc" href="/${slug}" title="${title}" data-ts="1797616800"><time datetime="2026-12-18T18:00:00Z"></time></a>`;
  const [game]=parseListings(source('methstreams-nhl'),page,1797594600000).observations;
  assert.equal(game?.url,'https://nhlbite.st/'+slug);
  assert.equal(game.kickoff,1797616800000);
  assert.ok(allowedDiscoveryUrl(game.url));
  const player=`https://ftrnd.st/event/m-${slug}-1218`;
  const detail=`<link rel="canonical" href="${game.url}"><h1 class="ev-title">${title} live stream</h1>
    <div class="ev-count" data-ts="1797616800"></div><a class="ev-watch" href="${player}">WATCH</a>`;
  const players=(html:string)=>compatiblePlayers('nhl-401891810',game,html);
  const otherGame='<a class="gc" href="/detroit-red-wings-vs-philadelphia-flyers"><time datetime="2026-12-19T00:00:00Z"></time></a>';
  assert.deepEqual(enrichObservation(game,detail+otherGame),game);
  assert.equal(players(detail).length,1);
  assert.equal(players(detail.replace('-1218','-1219')).length,0);
  assert.equal(players(detail.replace('1797616800','1797703200')).length,0);
  assert.equal(players(detail.replace('Ottawa Senators','Boston Bruins')).length,0);
  const graph = {
    '@type': 'SportsEvent', '@id': game.url + '#event', url: game.url, sport: 'Ice Hockey',
    name: title, startDate: '2026-12-18T13:00:00-05:00',
    homeTeam: {name: 'Ottawa Senators'}, awayTeam: {name: 'Chicago Blackhawks'},
  };
  const watch = detail.replace('class="ev-count" data-ts="1797616800"', 'class="ev-count is-live"');
  const live = watch + `<script type="application/ld+json">${JSON.stringify({'@graph': [{'@type':'WebSite'}, graph]})}</script>`;
  const feeds = [1, 2, 3, 2].map(n => `<a class="mbf-r" href="${player}/main/${n}">Main ${n}</a>`).join('');
  const html = live + `<section class="mbf">${feeds}<a class="mbf-r" href="${player}-extra/main/4">Other</a></section>`;
  assert.deepEqual(players(html).map(p => p.locator.provider === 'event-page' && p.locator.serverUrl),
    [1, 2, 3].map(n => `${player}/main/${n}`));
  assert.equal(players(live).length, 1);
  for (const bad of [watch, live.replace('13:00:00', '14:00:00'), live.replace('Ice Hockey', 'Basketball'),
    live.replace('senators#event', 'flyers#event'), live.replace('"name":"Ottawa Senators"', '"name":"Detroit Red Wings"'),
    live.replace('ev-count is-live', 'ev-count is-live" data-ts="1797703200')]) {
    assert.deepEqual(players(bad), []);
  }
  for (const suffix of ['/main/01', '/main/1?x=1', '/other/1', '/main/0', '/main/3/1']) {
    assert.equal(validEventPagePair(game.url, player + suffix), false);
  }
});

test('Footy Streams keeps millisecond kickoffs and distinguishes an unpublished future feed',()=>{
  const url='https://www.footystreams.pk/events/philadelphia-eagles-vs-seattle-seahawks';
  const countdown='<div class="data-countdown" data-start="2026-12-19T22:00:00.000Z"></div>';
  const listing=`<a href="${url}">${countdown}<div class="flex-col justify-center">
    <div>Philadelphia Eagles</div><div>Seattle Seahawks</div></div></a>`;
  const [game]=parseListings(source('crichd'),listing,1797594600000).observations;
  assert.equal(game?.url,url);
  assert.equal(game.kickoff,Date.parse('2026-12-19T22:00Z'));
  assert.ok(allowedDiscoveryUrl(url));
  const detail=`<h1>Philadelphia Eagles vs Seattle Seahawks Live Streaming Online - Footy Streams</h1>
    <section><div class="flex-col items-center"><div>Philadelphia Eagles</div></div>${countdown}
    <div class="flex-col items-center"><div>Seattle Seahawks</div></div></section>`;
  assert.equal(missingPlayerReason(game,detail),'not-yet-published');
  assert.equal(missingPlayerReason(game,detail.replaceAll('Seattle Seahawks','Dallas Cowboys')),'conflicting-game');
  const darts='https://www.footystreams.pk/events/world-darts-championship';
  const player='https://playeraio.top/alpha/world-darts-championship/4490';
  assert.ok(validEventPagePair(darts,player));
  assert.equal(validEventPagePair(url,player),false);
});

test('Trend8 follows the exact event in the current API and skips unrelated frames',()=>{
  const id='m-utah-jazz-vs-boston-celtics-1219',title='Utah Jazz vs Boston Celtics';
  const catalog=[{id,title,category:'basketball',date:1797640200000,sources:[{source:'manual',id}],watch_url:'https://rigiy.st/event/'+id}];
  const [game]=parseListings(source('trend48'),JSON.stringify(catalog),1797594600000).observations;
  assert.equal(game?.url,catalog[0].watch_url);
  assert.ok(allowedDiscoveryUrl(game.url));
  const body=`<title>${title} - Live Stream</title><iframe id="streamIframe" src="https://trengdft.st/top/nba-celtics"></iframe>`;
  assert.equal(compatiblePlayers('nba-1',game,body).length,1);
  assert.equal(compatiblePlayers('nba-1',game,body.replace('Boston Celtics','Charlotte Hornets')).length,0);
  assert.equal(validEventPagePair(game.url,'https://trengdft.st/top/nba-hornets'),false);
  const hockey='https://rigiy.st/event/m-chicago-blackhawks-vs-ottawa-senators-1218';
  const player='https://trengdft.st/tai/nhl/2026-12-18/chi-ott';
  assert.ok(validEventPagePair(hockey,player));
  assert.equal(validEventPagePair(hockey,player.replace('chi','bos')),false);
  assert.equal(validEventPagePair(hockey,player.replace('12-18','12-19')),false);
  assert.equal(validEventPagePair(game.url,player),false);
  assert.equal(parseListings(source('trend48'),JSON.stringify(catalog).replace('event/m-utah','event/m-other'),at).outcome,'parser-changed');
});

test('new discovery policies admit published catalogs and reject unrelated paths',()=>{
  for(const url of ['https://buffstreams.ch/','https://buffstreams.ch/NBA','https://trend8.st/',
    'https://trend8.st/event/m-washington-wizards-vs-brooklyn-nets-1012','https://nbabitez.com/Washington-Wizards-vs-Brooklyn-Nets/74857'])
    assert.equal(allowedDiscoveryUrl(url),true,url);
  for(const url of ['https://buffstreams.ch/login','https://trend8.st/login','https://nbabitez.com/teams/Atlanta-Hawks-live-stream/'])
    assert.equal(allowedDiscoveryUrl(url),false,url);
});

test('IHD microdata and Dude articles preserve published match times rather than post dates',()=>{
  const ihd='<article class="game-card"><a href="watch/oklahoma-city-thunder-at-atlanta-hawks"><meta itemprop="name" content="Oklahoma City Thunder at Atlanta Hawks"></a><div data-event-time="1791846000"></div></article>';
  const dude='<article class="category-nba category-schedule"><a class="link-div" href="https://dudestream1.com/nba1/"></a><h4 class="entry-title"><a href="https://dudestream1.com/nba1/">Oklahoma City Thunder vs Atlanta Hawks</a></h4><span class="mg-blog-date">October 12, 2026</span></article>';
  assert.deepEqual(parseListings(source('ihdstreams-nba'),ihd,at).observations.map(row=>[row.league,row.teams,row.kickoff]),
    [['nba',['Oklahoma City Thunder','Atlanta Hawks'],1791846000000]]);
  assert.deepEqual(parseListings(source('dudestream-nba'),dude,at).observations.map(row=>[row.league,row.teams,row.kickoff]),
    [['nba',['Oklahoma City Thunder','Atlanta Hawks'],null]]);
});

test('mirror catalogs reuse Buffstream events and expose the existing vetted player',()=>{
  const listing='<a href="https://ms.buffstream.io/nba-streams/washington-wizards-live-stream"><h4>Washington Wizards vs Brooklyn Nets</h4><p>2026-10-12, Monday - 07:00 pm ET</p></a>';
  const result=parseListings(source('markkystreams-nba'),listing,at);
  assert.deepEqual(result.observations.map(row=>[row.league,row.kickoff]),[['nba',1791846000000]]);
  const detail='<link rel="canonical" href="https://ms.buffstream.io/nba-streams/washington-wizards-live-stream"><iframe src="https://embedsports.me/basketball/washington-wizards-vs-brooklyn-nets-stream-1"></iframe>';
  assert.equal(compatiblePlayers('nba-game',result.observations[0],detail)[0]?.locator.provider,'event-page');
});

test('SportSupa mirrors the PPV catalog and publishes the same PPV players',async()=>{
  const collector=createFixtureCollector();
  const event={id:32183,name:'Indiana Pacers vs. Philadelphia 76ers',tag:'NBA',source_tag:'HD | Home',uri_name:'nba/2026-11-15/ind-phi',
    starts_at:1794765600,ends_at:1794776400,always_live:0,locale:'en',category_name:'Basketball',
    iframe:'https://taifood-blog.asia/embed/nba/2026-11-15/ind-phi',substreams:[]};
  const catalog=JSON.stringify({success:true,streams:[{category:'Basketball',streams:[event]}]});
  const at=Date.parse('2026-11-15T12:00:00Z');
  const [sportsupa,ppv]=[source('sportsupa'),source('ppv')];
  assert.equal(sportsupa.url,ppv.url);
  const observation=collector.parseListings(sportsupa,catalog,at).observations[0];
  assert.equal(observation?.url,'https://ppv.st/live/nba/2026-11-15/ind-phi');
  collector.enqueueFixture({url:ppv.url,body:catalog});
  const detail=await collector.readHtml(observation.url,new AbortController().signal);
  const players=(row:typeof observation)=>collector.compatiblePlayers('nba-game',row,detail).map(player=>player.locator);
  assert.deepEqual(players(observation),[{provider:'event-page',gameId:'nba-game',eventUrl:observation.url,
    serverUrl:'https://taifood-blog.asia/embed/nba/2026-11-15/ind-phi'}]);
  assert.deepEqual(players(observation),players(collector.parseListings(ppv,catalog,at).observations[0]));
});

test('Sportsurgei retains the published date and separates mixed fight and racing listings',()=>{
  const card=(path:string,left:string,right:string,date:string)=>`<a href="/${path}/74857"><div class="col-4 text-right"><span>${left}</span></div><div class="col-3 text-center">${date} 11:00 PM</div><div class="col-5 text-left"><span>${right}</span></div></a>`;
  const result=parseListings(source('sportsurgei-nba'),card('Wizards-vs-Nets','Washington Wizards','Brooklyn Nets','2026-10-12')+
    card('Wizards-vs-Nets-future','Washington Wizards','Brooklyn Nets','2026-12-12'),at);
  assert.deepEqual(result.observations.map(row=>[row.league,row.kickoff]),[['nba',1791846000000]]);
  const modern=(path:string,left:string,right:string)=>`<a target="_blank" href="/${path}/80761" class="modern-match-card"><div class="match-row"><div class="team-name team-left">${left}</div><div class="match-center"><div class="match-time">Match Started</div><span class="btn-live">Live Streams</span></div><div class="team-name team-right">${right}</div></div></a>`;
  const fights=parseListings(source('sportsurgei-boxing'),modern('UFC-Fight-Night','UFC Fight Night Buckley','Mike Malott')+
    modern('Daniel-Dubois-vs-Fabio-Wardley','Daniel Dubois','Fabio Wardley'),at);
  assert.deepEqual(fights.observations.map(row=>row.league),['ufc','boxing']);
});

test('IOHIT exposes its published hotel and numeric provider feeds',()=>{
  const row=parseListings(source('iohit'),'<a class="event-card" data-href="https://iohit.st/event/washington-wizards-vs-brooklyn-nets-2601641"><div><span>Basketball</span></div><h3>Washington Wizards vs Brooklyn Nets</h3></a>',at).observations[0];
  assert.ok(row);
  const hotel='https://embed.st/embed-noads/hotel/brooklyn-nets-vs-washington-wizards-nba-1791846000/1#player=clappr';
  const html=`<iframe src="https://embed.st/embed-noads/golf/2193/1#player=clappr"></iframe><button class="feed-btn" data-url="${hotel}">Server 2</button>`;
  assert.deepEqual(compatiblePlayers('nba-game',row,html).map(player=>player.locator.provider),['event-page','event-page']);
  assert.equal(validEventPagePair(row.url,hotel),true);
  assert.equal(validEventPagePair(row.url,'https://embed.st/embed-noads/golf/2193/1#player=clappr'),true);
});

function archivedMlbbite(category: 'nfl' | 'nba' | 'f1') {
  return {
    ...source(category === 'f1' ? 'mlbbite-motor-sports' : 'mlbbite-' + category),
    family: 'published-events', url: 'https://methstreams.ch/update/' + category,
  };
}

test('MLBBite reports its motorsport channel-only board as an empty event catalog',()=>{
  const html='<section class="mq-sched" aria-label="F1 schedule"><div class="mq-games"><a class="mq-game" href="/game/rally-tv-m" title="Rally TV Live Channel"><span class="mq-dim">24/7</span></a></div></section>';
  const result=parseListings(archivedMlbbite('f1'),html,at);
  assert.deepEqual(result,{observations:[],outcome:'empty'});
});

test('MLBBite games pair only with the exact foxiy main feeds their MethStreams page links',()=>{
  const html='<section class="mq-sched" aria-label="NFL schedule"><a class="mq-game" href="/game/m-buffalo-bills-vs-new-york-jets-1115" title="Buffalo Bills vs New York Jets"><time datetime="2026-11-15T18:00:00Z" data-at="1794765600">1:00 PM ET</time></a></section>';
  const row=parseListings(archivedMlbbite('nfl'),html,Date.parse('2026-11-15T12:00:00Z')).observations[0];
  assert.equal(row?.url,'https://methstreams.ch/game/m-buffalo-bills-vs-new-york-jets-1115');
  const feeds=[1,2,3].map(number=>`https://foxiy.st/event/m-buffalo-bills-vs-new-york-jets-1115/main/${number}`);
  const page=feeds.map(feed=>`<a class="mq-feed" href="${feed}" target="_blank" rel="noopener nofollow">Feed</a>`).join('');
  assert.deepEqual(compatiblePlayers('nfl-game',row,page).map(player=>player.locator.provider==='event-page'&&player.locator.serverUrl),feeds);
  for(const server of [feeds[0].replace('/main/','/hotel/'),feeds[0].replace('buffalo-bills','miami-dolphins'),feeds[0].replace('foxiy.st','fxtrend.st')])
    assert.equal(validEventPagePair(row.url,server),false,server);
});

test('published NBA catalogs classify an explicit WNBA Finals card without changing NBA cards',()=>{
  const now=Date.parse('2026-10-18T14:00:00Z');
  const wnbaTitle='Atlanta Dream vs Golden State Valkyries (WNBA Finals Game 2)';
  const mlbbite=`<section class="mq-sched" aria-label="NBA schedule">
    <a class="mq-game" href="/game/m-atlanta-dream-vs-golden-state-valkyries-wnba-finals-game-2-1020" title="${wnbaTitle}">
      <time datetime="2026-10-20T00:00:00Z" data-at="1792454400">8:00 PM ET</time></a>
    <a class="mq-game" href="/game/m-boston-celtics-vs-detroit-pistons-1020" title="Boston Celtics vs Detroit Pistons">
      <time datetime="2026-10-20T01:00:00Z" data-at="1792458000">9:00 PM ET</time></a></section>`;
  const rows=parseListings(archivedMlbbite('nba'),mlbbite,now).observations;
  assert.deepEqual(rows.map(row=>[row.league,row.teams,row.kickoff]),[
    ['wnba',['Atlanta Dream','Golden State Valkyries'],1792454400000],
    ['nba',['Boston Celtics','Detroit Pistons'],1792458000000],
  ]);

  const team=(id:string,name:string):Game['home']=>({id,name,short:name,abbreviation:name.slice(0,3),color:'112233',score:null});
  const game:Game={id:'wnba-401918306',league:'wnba',name:'Atlanta Dream at Golden State Valkyries',
    date:'2026-10-20T00:00Z',away:team('espn:wnba:20','Atlanta Dream'),home:team('espn:wnba:21','Golden State Valkyries'),
    status:'pre',lifecycle:'scheduled',detail:'Scheduled',redzone:false,partitions:['wnba']};
  assert.deepEqual(matchObservation(rows[0], [game], now),{kind:'matched',gameId:game.id});
});

test('event-family NBA catalogs use an explicit WNBA title and remove its competition suffix from team identity',()=>{
  const now=Date.parse('2026-10-18T14:00:00Z');
  const rows=parseListings(source('methstreams-nba'),capturedWnbaEventCard,now).observations;
  assert.deepEqual(rows.map(row=>[row.league,row.teams,row.kickoff]),
    [['wnba',['Atlanta Dream','Golden State Valkyries'],1792454400000]]);
});

test('an NFL event catalog cannot emit an explicit WNBA card',()=>{
  const rows=parseListings(source('methstreams'),capturedWnbaEventCard,Date.parse('2026-10-18T14:00:00Z')).observations;
  assert.deepEqual(rows,[]);
});

test('NBABite accepts its current linked relay only for the same numbered game', () => {
  const slug = 'Charlotte-Hornets-vs-Portland-Trail-Blazers/76615';
  const [row] = parseListings(source('nbabitez'), `<div class="league-header"><span>NBA</span></div>
    <a class="modern-match-card" href="/${slug}"><div class="team-name">Charlotte Hornets</div>
    <div class="team-name">Portland Trail Blazers</div></a>`, at).observations;
  const server = 'https://live6.totalsportek10.com/' + slug;
  const input = (url: string) => `<input type="hidden" value="${url}" id="linkk595019250">`;
  const players = compatiblePlayers('nba-1', row, input(server));
  assert.equal(players.length, 1);
  for (const wrong of [server.replace('76615','76616'), server.replace('Hornets','Hawks'),
    server.replace('live6.', 'live600.'), server + '?other=1']) {
    assert.equal(validEventPagePair(row.url, wrong), false);
    assert.deepEqual(compatiblePlayers('nba-1', row, input(wrong)), []);
  }
});
