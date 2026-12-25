import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createFixtureCollector,missingPlayerReason,parseListings,resolvePlayers,SOURCES} from '../lib/football/adapters/sources.ts';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import {eventPageProvider} from '../lib/playback/providers/event-page.ts';

const source=SOURCES.find(item=>item.id==='sportsfeed24')!;
const at=Date.parse('2026-10-12T14:00:00Z');
const trendy='https://trend8.st/event/ppv-florida-panthers-vs-buffalo-sabres';
const game={teamA:'Sabres',teamB:'Panthers',matchDate:'Mon, 12 Oct 2026 17:02:20 GMT',
  sourceLink:'https://links.totalsportek1.is/sabres-vs-panthers/73180/',trendy,
  player2:'https://goomdstea.click/stream.php?ch=11',websiteLink:'https://domainx.rest/file/?7',
  streamerLinks:[{websiteLink:'https://sportsfeed24.pk/fixture/Sabres-vs-Panthers'},
    {websiteLink:'https://sportsfeed24.cx/fixture/Sabres-vs-Panthers'},
    {websiteLink:trendy,streamer:'Trendy'},
    {websiteLink:'https://alphastreams.mom/2026/10/12/sabres-vs-panthers/',streamer:'NFL PASS'},
    {websiteLink:'https://bizzstreamz.online/2026/10/12/panthers-vs-sabres/',streamer:'NHL Gamecenter'}]};
const listing=JSON.stringify([{categoryName:'NHL',subCategories:[{subCategoryName:'NHL',games:[game]}]}]);
const observation=parseListings(source,listing,at).observations[0];
const resolve=(detail:unknown)=>resolvePlayers('401892486',observation,JSON.stringify({game:detail}),new AbortController().signal);

test('SportsFeed24 restores exact team names from a saved fixture without relying on a listing cache', async () => {
  const collector = createFixtureCollector();
  const url = 'https://bestfreestreaming.app/api/xrhs';
  const fixture = 'https://sportsfeed24.st/fixture/Montr%C3%A9al%20Canadiens-vs-Buffalo%20Sabres';
  const signal = new AbortController().signal;
  collector.enqueueFixture({url, method: 'POST', requestBody: JSON.stringify({teamA: 'Montréal Canadiens', teamB: 'Buffalo Sabres'}),
    body: JSON.stringify({game})});
  assert.equal(await collector.readHtml(fixture, signal), JSON.stringify({game}));
  for (const bad of ['%2520', '%2F', '%00', '-vs-']) {
    await assert.rejects(collector.readHtml(fixture.replace('%20', bad), signal));
  }
  assert.deepEqual(collector.fixtureRequests().map(request => request.url), [url]);
});

test('SportsFeed24 keeps simultaneous games distinct across its daily and league catalogs', async () => {
  const now = Date.parse('2026-12-18T13:30:00Z');
  const matchDate = 'Sat, 19 Dec 2026 00:00:00 GMT';
  const wizards = { teamA: 'Washington Wizards', teamB: 'New York Knicks', matchDate,
    sourceLink: 'https://totalsporteki.skin/washington-wizards-vs-new-york-knicks-12190000' };
  const hornets = { teamA: 'Charlotte Hornets', teamB: 'Oklahoma City Thunder', matchDate,
    sourceLink: 'https://totalsporteki.skin/charlotte-hornets-vs-oklahoma-city-thunder-12190000' };
  const owls = { teamA: 'Florida Atlantic Owls', teamB: 'UConn Huskies', matchDate: 'Fri, 18 Dec 2026 16:00:00 GMT',
    sourceLink: 'https://totalsporteki.skin/florida-atlantic-owls-vs-uconn-huskies-12181600' };
  const nba = { subCategoryName: 'NBA', games: [wizards, hornets] };
  const listing = JSON.stringify([
    { categoryName: 'Streams today', subCategories: [nba, { subCategoryName: 'NCAA Division 1 Football', games: [owls] }] },
    { categoryName: 'NBA', subCategories: [nba] },
  ]);
  const { observations } = parseListings(source, listing, now);
  assert.deepEqual(observations.map(row => [row.league, row.teams?.[0]]), [
    ['nba', wizards.teamA], ['nba', hornets.teamA], ['ncaaf', owls.teamA],
  ]);
  assert.equal(new Set(observations.map(row => row.id)).size, 3);
  const [row] = observations;
  assert.equal(missingPlayerReason(row, JSON.stringify({ game: wizards })), 'not-yet-published');
  const detail = (sourceLink: string) => resolvePlayers('nba-401891810', row,
    JSON.stringify({ game: { ...wizards, sourceLink, websiteLink: game.websiteLink } }), new AbortController().signal);
  assert.equal((await detail(wizards.sourceLink)).length, 1);
  for (const other of [hornets.sourceLink, wizards.sourceLink + '?other', wizards.sourceLink.replace('.skin/', '.skin.example/')]) {
    assert.deepEqual(await detail(other), []);
  }
});

test('SportsFeed24 binds current published players to the teams, calendar day and ESPN game', async () => {
  const fixture = {
    teamA: 'Florida Atlantic Owls', teamB: 'UConn Huskies', matchDate: 'Fri, 18 Dec 2026 16:00:00 GMT',
    sourceLink: 'https://totalsporteki.skin/florida-atlantic-owls-vs-uconn-huskies-12181600',
  };
  const urls = [
    'https://kingdome.cx/new-stream-embed/web525',
    'https://live3.totalsportek10.com/Florida-Atlantic-Owls-vs-UConn-Huskies/82719',
    'https://ftrend.st/event/m-uconn-huskies-vs-florida-atlantic-owls-1218t',
    'https://sportsguru.st/watch/espn-401874405',
    'https://hadcrak.cfd/?match=uconn-huskies-vs-florida-atlantic-owls',
    'https://aurasportshd.org/florida-atlantic-owls-vs-uconn-huskies/',
    'https://primenetwork.cyou/uconn-huskies-vs-florida-atlantic-owls-live-stream-2026-12-18/',
    'https://mackwatch.lol/2026/12/18/uconn-huskies-vs-florida-atlantic-owls/',
    'https://watchnova.lol/uconn-huskies-vs-florida-atlantic-owls-live-stream-2026-12-18/',
  ];
  const [row] = parseListings(source, JSON.stringify([{ categoryName: 'Streams today', subCategories: [
    { subCategoryName: 'NCAA Division 1 Football', games: [fixture] },
  ] }]), Date.parse(fixture.matchDate)).observations;
  const id = 'ncaaf-401874405';
  const signal = new AbortController().signal;
  const players = (links: string[], gameId = id, websiteLink = '') => resolvePlayers(gameId, row,
    JSON.stringify({ game: { ...fixture, websiteLink, streamerLinks: links.map(websiteLink => ({ websiteLink })) } }), signal);
  const resolved = await players(urls, id, urls[0]);
  assert.deepEqual(resolved.map(p => p.locator.provider === 'event-page' && p.locator.serverUrl), urls);
  const visited: string[] = [];
  const provider = eventPageProvider(async url => { visited.push(url.href); return null; });
  for (const { locator } of resolved) {
    assert.ok(locator.provider === 'event-page');
    assert.equal(validEventPagePair(locator.eventUrl, locator.serverUrl, id), true);
    await assert.rejects(provider.open(locator, signal, 'probe'), /did not publish/);
  }
  assert.deepEqual(visited, urls);
  const wrong = 'ncaaf-401874406';
  await assert.rejects(provider.open({ provider: 'event-page', eventUrl: row.url, serverUrl: urls[3], gameId: wrong }, signal),
    /Unsupported event page/);
  assert.deepEqual(await players([urls[3]], wrong), []);
  assert.deepEqual(await players([
    ...urls.flatMap(url => [url.replace(new URL(url).hostname, new URL(url).hostname + '.example'), url + '#player',
      url + (url.includes('?') ? '&' : '?') + 'next=other']),
    ...urls.filter(url => /huskies/i.test(url)).map(url => url.replace(/huskies/i, 'bruins')),
    urls[2].replace('1218t', '1219t'), urls[5].replace('owls', 'owls-state'),
    urls[6].replace('12-18', '12-19'), urls[7].replace('/18/', '/17/'), urls[8].replace('2026', '2025'),
    'https://hadcrak.cfd/', 'https://kingdome.cx/new-stream-embed/web524',
  ]), []);
});

test('SportsFeed24 collects its primary published page first and every distinct external feed',async()=>{
  assert.ok(observation);
  const players=await resolve(game);
  assert.deepEqual(players.map(player=>player.locator.provider==='event-page'?player.locator.serverUrl:null),[
    trendy,game.player2,game.websiteLink,
    'https://alphastreams.mom/2026/10/12/sabres-vs-panthers/',
    'https://bizzstreamz.online/2026/10/12/panthers-vs-sabres/']);
  assert.ok(players.every(player=>player.locator.provider==='event-page'&&
    validEventPagePair(player.locator.eventUrl,player.locator.serverUrl)));
});

test('SportsFeed24 keeps feeds attached to the exact source event',async()=>{
  for(const detail of [{...game,teamA:'Bruins'},
    {...game,sourceLink:'https://links.totalsportek1.is/sabres-vs-panthers/73181/'},
    {...game,matchDate:'Tue, 13 Oct 2026 17:02:20 GMT'}])assert.deepEqual(await resolve(detail),[]);
  assert.deepEqual(await resolve({...game,trendy:'',player2:'',websiteLink:'',streamerLinks:[]}),[]);
  assert.deepEqual(await resolve({...game,trendy:null,player2:null,websiteLink:null,streamerLinks:null}),[]);
});

test('SportsFeed24 rejects unrelated matchup pages and unsafe published destinations in native and playback policies',async()=>{
  const rejected=['http://trend8.st/event/ppv-florida-panthers-vs-buffalo-sabres',
    'https://user:password@trend8.st/player','https://trend8.st:8443/player','https://trend8.st/player#anchor',
    'https://127.0.0.1/player','https://[::1]/player','https://2130706433/player','https://localhost/player',
    'https://player.local/player','https://player.internal/player','https://player.example./player',
    'https://sportsfeed24.st/fixture/Sabres-vs-Panthers','https://sportsfeed24.pk/fixture/Sabres-vs-Panthers',
    'https://sportsfeed24.cx/fixture/Sabres-vs-Panthers',
    'https://liveonstreamz.xyz/2026/10/08/asu-poli-timisoara-vs-steaua-bucuresti/'];
  for(const websiteLink of rejected){
    assert.equal(validEventPagePair(observation.url,websiteLink),false,websiteLink);
    assert.deepEqual(await resolve({...game,trendy:'',player2:'',websiteLink,streamerLinks:[]}),[],websiteLink);
  }
});

test('SportsFeed24 canonical fixture names accept spaces and Unicode without allowing encoded path escapes',()=>{
  for(const event of ['https://sportsfeed24.st/fixture/Florida%20Panthers-vs-Buffalo%20Sabres',
    'https://sportsfeed24.st/fixture/Montr%C3%A9al%20Canadiens-vs-Buffalo%20Sabres'])
    assert.equal(validEventPagePair(event,trendy),event.includes('Florida'),event);
  assert.equal(validEventPagePair('https://sportsfeed24.st/fixture/Montr%C3%A9al%20Canadiens-vs-Buffalo%20Sabres',
    'https://domainx.rest/file/?7'),true);
  for(const name of ['Florida%2520Panthers','Florida%2FPanthers','Florida%5CPanthers','Florida%00Panthers',
    'Florida%20%2E%2EPanthers','Florida%20%'])
    assert.equal(validEventPagePair(`https://sportsfeed24.st/fixture/${name}-vs-Buffalo%20Sabres`,trendy),false,name);
});

test('SportsFeed24 trendy alone counts as a published feed',()=>{
  assert.equal(missingPlayerReason(observation,JSON.stringify({game:{...game,player2:'',websiteLink:'',streamerLinks:[]}})),
    'unsupported-player');
});

test('SportsFeed24 native and playback policies accept canonical names and preserve query player addresses',async()=>{
  for(const teamA of ['Florida Panthers','Montréal Canadiens']){
    const named={...game,teamA,teamB:'Buffalo Sabres',trendy:'https://domainx.rest/file/?7',
      player2:'',websiteLink:'',streamerLinks:[]};
    const namedListing=JSON.stringify([{categoryName:'NHL',subCategories:[{subCategoryName:'NHL',games:[named]}]}]);
    const row=parseListings(source,namedListing,at).observations[0];
    const players=await resolvePlayers('401892486',row,JSON.stringify({game:named}),new AbortController().signal);
    assert.equal(players.length,1,teamA);
    assert.equal(players[0].locator.provider,'event-page');
    if(players[0].locator.provider==='event-page')
      assert.equal(validEventPagePair(players[0].locator.eventUrl,players[0].locator.serverUrl),true,teamA);
  }
});
