import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { validEventPagePair } from '../lib/playback/providers/event-page-policy.ts';
import { eventPageProvider } from '../lib/playback/providers/event-page.ts';
import { publishedPublicVideo } from '../lib/playback/providers/public-page.ts';
import { probeCandidate } from '../lib/playback/probe.ts';
import type { ProviderResource } from '../lib/playback/provider.ts';

const routes = [
  ['https://vipbox.ga/onair/ncaaf/montana-state-vs-idaho', 'https://vipbox.ga/live/ncaaf/montana-state-vs-idaho-2'],
  ['https://www.vipboxtv.st/cfb/montana-state-vs-idaho-stream-live', 'https://www.vipboxtv.st/cfb/2/stream-montana-state-vs-idaho-live'],
  ['https://strikeout.im/college-football/stream-montana-state-vs-idaho-live', 'https://strikeout.im/college-football/2/montana-state-vs-idaho-stream'],
  ['https://ppv.st/live/cfb/2026-10-03/nd-unc', 'https://embedindia.st/embed/cfb/2026-10-03/nd-unc/skycast'],
] as const;

test('PPV migrated hosts preserve exact sports, race sessions, and WWE routes', () => {
  for (const host of ['embedindia.st', 'taifood-blog.asia']) {
    for (const league of ['cfb', 'nfl', 'nba', 'wnba', 'nhl', 'mlb']) {
      const event = `https://ppv.st/live/${league}/2026-10-09/isu-byu`;
      const server = `https://${host}/embed/${league}/2026-10-09/isu-byu`;
      assert.equal(validEventPagePair(event, server), true, server);
      assert.equal(validEventPagePair(event, `${server}/skycast`), true);
      for (const invalid of [server.replace('isu-byu', 'other-game'), server.replace(league, 'cfl'),
        server.replace('2026-10-09', '2026-10-10'), server.replace(host, 'other.example'),
        `${server}?next=other`, `${server}#player`]) {
        assert.equal(validEventPagePair(event, invalid), false, invalid);
      }
    }
    for (const [session, alternate] of [['fp1', 'practice-1'], ['sprint-q', 'sprint-qualifying'], ['race', 'race']]) {
      const event = `https://ppv.st/live/f1/2026/japan/${session}`;
      assert.equal(validEventPagePair(event, `https://${host}/embed/f1/2026/japan/${session}`), true);
      assert.equal(validEventPagePair(event, `https://${host}/embed/japan-grand-prix---${alternate}-1`), true);
      assert.equal(validEventPagePair(event, `https://${host}/embed/f1/2026/china/${session}`), false);
      assert.equal(validEventPagePair(event, `https://${host}/embed/f1/2025/japan/${session}`), false);
      assert.equal(validEventPagePair(event, `https://${host}/embed/japan-grand-prix---qualifying-1`), false);
    }
  }
  const wwe = 'https://ppv.st/live/wwe/2026-10-09';
  assert.equal(validEventPagePair(wwe, 'https://taifood-blog.asia/embed/wwe/2026-10-09'), true);
  for (const invalid of ['https://embedindia.st/embed/wwe/2026-10-09',
    'https://taifood-blog.asia/embed/wwe/2026-10-10', 'https://taifood-blog.asia/embed/wwe/2026-10-09/skycast',
    'https://taifood-blog.asia/embed/aew/2026-10-09']) assert.equal(validEventPagePair(wwe, invalid), false);
});

test('moved NFL players open inside the published team page only', async () => {
  const eventUrl = 'https://go2watch.st/teams/seattle-seahawks-live-stream-online';
  const serverUrl = 'https://piratecat.store/smartplayer.php?hd=seattle-seahawks=ch01';
  const calls: string[] = [];
  const provider = eventPageProvider(async (_server, _signal, _purpose, embedded) => {
    if (embedded) calls.push(embedded.href);
    return null;
  });
  const locator = {provider:'event-page', gameId:'401873022', eventUrl, serverUrl} as const;
  await assert.rejects(provider.open(locator, new AbortController().signal), /did not publish/);
  assert.deepEqual(calls, [eventUrl]);
  for (const other of [eventUrl + '?paid=true', eventUrl + '/more', eventUrl.replace('/teams/', '/news/')]) {
    assert.equal(validEventPagePair(other, serverUrl), false);
  }
});

test('event page policy binds published server routes to their exact event', () => {
  for (const [event, server] of routes) assert.equal(validEventPagePair(event, server), true);
  for (const [event, server] of routes.slice(0,3)) {
    assert.equal(validEventPagePair(event, server.replace('2', '5')), true);
    assert.equal(validEventPagePair(event, server.replace('2', '9')), true);
  }
  const [event, server] = routes[0];
  for (const invalid of [
    server.replace('montana-state-vs-idaho', 'other-game'),
    server.replace('vipbox.ga', 'evil.example'),
    server.replace('https:', 'http:'),
    server.replace('vipbox.ga', 'vipbox.ga:8443'),
    `${server}?token=secret`, `${server}#player`,
    server.replace('vipbox.ga', 'user@vipbox.ga'),
    server.replace('-2', '-0'), server.replace('-2', '-10000'),
  ]) assert.equal(validEventPagePair(event, invalid), false, invalid);
  assert.equal(validEventPagePair(routes[1][0], routes[2][1]), false);
  assert.equal(validEventPagePair(routes[3][0], routes[3][1].replace('nd-unc', 'other-game')), false);
});

test('NBA MethStreams and Crackstreams pages admit only their published reversed PPV matchup',()=>{
  const matchup='portland-trail-blazers-vs-golden-state-warriors';
  const serverMatchup='ppv-golden-state-warriors-vs-portland-trail-blazers';
  const serverRoot=`https://fxtrend.st/event/${serverMatchup}`;
  const published=['core/1','core/2','core/3','core/4','vector/1','vertex/1','vertex/2','hotel/1','hotel/2'];
  for(const host of ['methstreams.st','crackstreams.st']){
    const event=`https://${host}/event/${matchup}`;
    for(const route of published)assert.equal(validEventPagePair(event,`${serverRoot}/${route}`),true,`${host} ${route}`);
    for(const other of [
      `${serverRoot.replace('golden-state-warriors','chicago-bulls')}/core/1`,
      `${serverRoot}/core/0`,`${serverRoot}/core/1000`,`${serverRoot}/admin/1`,
      `${serverRoot}/core/1?ad=1`,`${serverRoot}/core/1#player`,
      `${serverRoot.replace('fxtrend.st','ads.example')}/core/1`,
    ])assert.equal(validEventPagePair(event,other),false,other);
  }
});

test('event page provider rejects an unrelated server before invoking the browser observer', async () => {
  let opened = false;
  const provider = eventPageProvider(async () => { opened = true; throw new Error('unexpected observer call'); });
  await assert.rejects(provider.open({ provider:'event-page', gameId:'ncaaf-401868094',
    eventUrl:routes[0][0], serverUrl:routes[0][1].replace('idaho', 'other') },
    new AbortController().signal, 'probe'), /Unsupported event page/);
  assert.equal(opened, false);
});

test('NFLStreams free player opens within its published event page', async () => {
  const event='https://nflstreams.org/teams/carolina-panthers-live/';
  const server='https://piratecat.store/sports/player.php?hd=fixture-server-01=live';
  const calls:{destination:string;embeddedEvent:string|null}[]=[];
  const provider=eventPageProvider(async(destination,_signal,_purpose,embeddedEvent)=>{
    calls.push({destination:destination.href,embeddedEvent:embeddedEvent?.href||null});
    return null;
  });
  const locator={provider:'event-page' as const,gameId:'401872978',eventUrl:event,serverUrl:server};
  await assert.rejects(provider.open(locator,new AbortController().signal,'probe'),/did not publish supported media/);
  assert.deepEqual(calls,[{destination:server,embeddedEvent:event}]);
  await assert.rejects(provider.open({...locator,serverUrl:'https://piratecat.store/premium.php'},
    new AbortController().signal,'probe'),/Unsupported event page/);
  assert.equal(calls.length,1);
});

test('Buffstream player opens within its published team page', async () => {
  const event='https://ms.buffstream.io/nfl-streams/carolina-panthers-live-stream';
  const server='https://embedsports.me/american-football/carolina-panthers-vs-detroit-lions-stream-1';
  const calls:{destination:string;embeddedEvent:string|null}[]=[];
  const provider=eventPageProvider(async(destination,_signal,_purpose,embeddedEvent)=>{
    calls.push({destination:destination.href,embeddedEvent:embeddedEvent?.href||null});
    return null;
  });
  const locator={provider:'event-page' as const,gameId:'401872978',eventUrl:event,serverUrl:server};
  await assert.rejects(provider.open(locator,new AbortController().signal,'probe'),/did not publish supported media/);
  assert.deepEqual(calls,[{destination:server,embeddedEvent:event}]);
  await assert.rejects(provider.open({...locator,serverUrl:server.replace('carolina-panthers','chicago-bears')},
    new AbortController().signal,'probe'),/Unsupported event page/);
  assert.equal(calls.length,1);
});

test('Trend8 player opens within its published event page because the player refuses direct loads', async () => {
  const event='https://trend8.st/event/m-auburn-tigers-vs-mississippi-state-bulldogs-1114';
  const server='https://trendy48.site/embed/h4wvvvyf-7205';
  const calls:{destination:string;embeddedEvent:string|null}[]=[];
  const provider=eventPageProvider(async(destination,_signal,_purpose,embeddedEvent)=>{
    calls.push({destination:destination.href,embeddedEvent:embeddedEvent?.href||null});
    return null;
  });
  const locator={provider:'event-page' as const,gameId:'ncaaf-401856886',eventUrl:event,serverUrl:server};
  await assert.rejects(provider.open(locator,new AbortController().signal,'probe'),/did not publish supported media/);
  assert.deepEqual(calls,[{destination:server,embeddedEvent:event}]);
  const {embeddedPlayerKind}=createRequire(import.meta.url)('../desktop/sportsurge-observer.cjs');
  assert.equal(embeddedPlayerKind(event,server),'trend');
  for(const channel of ['https://trendy48.site/embed/abc-usa','https://trendy48.site/embed/espn2-usa']){
    assert.equal(embeddedPlayerKind(event,channel),'trend',channel);
    assert.equal(validEventPagePair(event,channel),true,channel);
  }
  for(const channel of ['https://trendy48.site/embed/abc-','https://trendy48.site/embed/abc-usaa','https://trendy48.site/embed/abc-usa/x'])
    assert.equal(validEventPagePair(event,channel),false,channel);
  for(const [otherEvent,otherServer] of [[event.replace('trend8.st','trend48.st'),server],[event+'?x=1',server],[event,server+'?x=1'],
    [event,server.replace('trendy48.site','evil.example')],['https://trend8.st/',server],[event,'https://trendy48.site/tai/x/2026-11-14/a-b']])
    assert.equal(embeddedPlayerKind(otherEvent,otherServer),null,`${otherEvent} ${otherServer}`);
  const {playerDocument}=createRequire(import.meta.url)('../desktop/player-document.cjs');
  assert.equal(playerDocument(event)?.href,event);
  assert.equal(playerDocument('https://trend8.st/'),null);
});

test('FoxIY and FXTrend server pages are native player documents for the isolated player', () => {
  const {playerDocument}=createRequire(import.meta.url)('../desktop/player-document.cjs');
  for(const value of ['https://foxiy.st/event/m-ufc-334-gane-vs-hokit-prelims-1115/main/1','https://foxiy.st/event/m-texas-longhorns-vs-lsu-tigers-1115',
    'https://fxtrend.st/event/ppv-ufc-334/vector/2','https://foxiy.st/event/charlotte-nascar-cup-series-1791745200/hotel/1'])
    assert.equal(playerDocument(value)?.href,value,value);
  for(const value of ['https://foxiy.st/','https://foxiy.st/event/m-a-vs-b-1115/main/0','https://foxiy.st/event/m-a-vs-b-1115/other/1',
    'https://foxiy.st/event/m-a-vs-b-1115/main/1?x=1','https://foxiy.st.evil.example/event/m-a-1115'])
    assert.equal(playerDocument(value),null,value);
});

test('a dated PPV player opens directly for the published matchup during verification and viewing', async () => {
  const {playerDocument} = createRequire(import.meta.url)('../desktop/player-document.cjs');
  const eventUrl = 'https://ppv.st/live/nhl/2026-12-19/bos-nj';
  const serverUrl = 'https://taifood-blog.asia/embed/nhl/2026-12-19/bos-nj';
  const input = {provider:'event-page' as const, gameId:'nhl-401892961', eventUrl, serverUrl};
  const provider = eventPageProvider(async () => assert.fail('must skip redundant page capture'));
  const signal = new AbortController().signal;
  for (const invalid of [serverUrl+'?other=1',serverUrl+'/other',serverUrl.replace('asia/','asia.example/'),
    serverUrl.replace('bos-nj','unrelated'),serverUrl.replace('nhl','other')]) {
    assert.equal(playerDocument(invalid), null, invalid);
  }
  assert.equal(playerDocument(serverUrl)?.href, serverUrl);
  for (const purpose of ['verification', 'playback'] as const) {
    const result = await provider.open(input, signal, purpose);
    assert.deepEqual(result.player, {url:serverUrl, referer:eventUrl});
    result.close();
    await assert.rejects(provider.open({...input, serverUrl:serverUrl.replace('bos-nj','chi-ott')}, signal, purpose), /Unsupported event page/);
  }
});

test('published video honors the response status and MIME before the URL suffix', async () => {
  const read=(path:string,status:number,mime:string)=>publishedPublicVideo(
    new URL(path,'https://media.example'),new URL('https://provider.example/watch'),new AbortController().signal,
    async()=>new Response('body',{status,headers:{'content-type':mime}}));
  assert.equal(await read('feed.m3u8',404,'application/vnd.apple.mpegurl'),null);
  assert.equal(await read('feed.m3u8',200,'application/json'),null);
  const direct=await read('feed',200,'audio/x-mpegurl; charset=utf-8');
  try{assert.equal(direct?.root?.kind,'playlist');}finally{direct?.close();}
});

test('a PPV server receives its parent referer and only one player video is statically accepted', async () => {
  const parent=new URL(routes[3][0]),server=new URL(routes[3][1]);
  const requests:{url:string;referer:string|null}[]=[];
  const requester=async(url:URL,_signal:AbortSignal,headers:Headers):Promise<Response>=>{
    requests.push({url:url.href,referer:headers.get('referer')});
    return url.href===server.href
      ? new Response('<script>const hlsUrl="https://ads.example/ad.m3u8"</script><main><div id="player"><video><source src="https://media.example/game.m3u8"></video></div></main>',
        {headers:{'content-type':'text/html'}})
      : new Response('#EXTM3U\n#EXT-X-VERSION:3\n',{headers:{'content-type':'application/vnd.apple.mpegurl'}});
  };
  const playback=await publishedPublicVideo(server,parent,new AbortController().signal,requester);
  assert.equal(playback?.root.identity,'https://media.example/game.m3u8');
  const read=await playback?.root.read({signal:new AbortController().signal});
  await read?.body?.cancel();
  assert.deepEqual(requests,[
    {url:server.href,referer:parent.href},
    {url:'https://media.example/game.m3u8',referer:server.href},
  ]);
  const scriptOnly=await publishedPublicVideo(server,parent,new AbortController().signal,async()=>
    new Response('<script>const hlsUrl="https://ads.example/ad.m3u8"</script>',{headers:{'content-type':'text/html'}}));
  assert.equal(scriptOnly,null);
});

test('every admitted route remains unplayable until its media segment passes the probe', async () => {
  const media=Buffer.alloc(188*4);
  for(let offset=0;offset<media.length;offset+=188)media[offset]=0x47;
  const locator=(eventUrl:string,serverUrl:string)=>({provider:'event-page' as const,
    gameId:'ncaaf-401868094',eventUrl,serverUrl});
  for(const [eventUrl,serverUrl] of routes) for(const valid of [true,false]) {
    const resource=(kind:'playlist'|'media'):ProviderResource=>({
      kind,identity:`${serverUrl}/${kind}`,
      resolve(_reference,expected){return resource(expected);},
      async read(){return {status:200 as const,contentType:kind==='playlist'?'application/vnd.apple.mpegurl':'video/mp2t',
        body:new Response(kind==='playlist'?'#EXTM3U\n#EXTINF:4,\nsegment.ts\n':valid?media:'<html>ad</html>').body};},
    });
    let closed=false;
    const provider=eventPageProvider(async()=>({root:resource('playlist'),close(){closed=true;}}));
    const result=await probeCandidate(locator(eventUrl,serverUrl),new AbortController().signal,
      (value,signal,purpose)=>{
        if(value.provider!=='event-page')throw new Error('unexpected locator');
        return provider.open(value,signal,purpose);
      });
    assert.equal(result.kind,valid?'playable':'unavailable');
    assert.equal(closed,true);
  }
});
