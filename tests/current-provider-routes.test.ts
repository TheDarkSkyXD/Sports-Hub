import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {compatiblePlayers} from '../lib/football/adapters/sources.ts';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import type {Observation} from '../lib/football/shared.ts';

test('Dudestream reuses numbered posts, so the current page and embedded matchup must both agree',()=>{
  const cases=[
    ['nba','nba3','basketball','Oklahoma City Thunder','Charlotte Hornets','nba-401910133'],
    ['nhl','nhl14','ice-hockey','Nashville Predators','New York Rangers','nhl-401892955'],
    ['ncaaf','cfb015','american-football','9 Indiana','8 BYU','ncaaf-401874295'],
  ] as const;
  for(const [league,post,sport,away,home,gameId] of cases){
    const sourceId=league==='ncaaf'?'dudestream-cfb':'dudestream-'+league;
    const url='https://dudestream1.com/'+post+'/';
    const title=away+' vs '+home;
    const row:Observation={id:sourceId+':'+post,sourceId,url,title,league,teams:[away,home],
      kickoff:null,rawTime:'',observedAt:1797612737000,parserVersion:3};
    const slug=(home+' vs '+away).toLowerCase().replaceAll(' ','-');
    const frame='https://sportsframe.me/'+sport+'/'+slug+'-stream-1';
    const page=(src:string,heading=title,canonical=url)=>
      '<link rel="canonical" href="'+canonical+'"><h1 class="title single"><a>'+heading+'</a></h1><iframe src="'+src+'"></iframe>';
    const players=(html:string)=>compatiblePlayers(gameId,row,html);
    assert.equal(players(page(frame)).length,1);
    assert.equal(players(page(frame.replace('sportsframe.me','embedsports.me'))).length,1);
    assert.deepEqual(players(page(frame,'Chicago Blackhawks vs Ottawa Senators')),[]);
    assert.deepEqual(players(page(frame,title,url.replace(post,post+'1'))),[]);
    assert.deepEqual(players(page(frame.replace(slug,'troy-trojans-vs-kennesaw-state-owls'))),[]);
    assert.deepEqual(players(page(frame.replace(sport,'baseball'))),[]);
    assert.deepEqual(players(page(frame+'?redirect=other')),[]);
    assert.deepEqual(players(page(frame.replace('sportsframe.me','sportsframe.me.example'))),[]);
  }
});

test('Buffstream players must match the sport and both listed teams',()=>{
  const buff='https://ms.buffstream.io/nhl-streams/chicago-blackhawks-live-stream';
  const frame='https://sportsframe.me/ice-hockey/ottawa-senators-vs-chicago-blackhawks-stream-2';
  const row:Observation={id:'buffstream-nhl:chicago',sourceId:'buffstream-nhl',url:buff,
    title:'Chicago Blackhawks vs Ottawa Senators',league:'nhl',teams:['Chicago Blackhawks','Ottawa Senators'],
    kickoff:1797616800000,rawTime:'2026-12-18T18:00Z',observedAt:1797594630000,parserVersion:2};
  const players=(url:string)=>compatiblePlayers('nhl-401891810',row,
    `<link rel="canonical" href="${buff}"><iframe src="${url}"></iframe>`);
  assert.equal(players(frame).length,1);
  assert.equal(players(frame.replace('ottawa-senators','boston-bruins')).length,0);
  assert.equal(validEventPagePair(buff,frame),true);
  assert.equal(validEventPagePair(buff,frame.replace('ice-hockey','basketball')),false);
});

test('current channel links must keep the selected event path and date',()=>{
  const path='/event/m-golden-state-warriors-vs-toronto-raptors-1219';
  const event='https://methstreams.st'+path,server='https://ftrnd.st'+path+'/main/1';
  assert.equal(validEventPagePair(event,server),true);
  assert.equal(validEventPagePair('https://foxtrend.fyi'+path.replace('/event/','/game/'),'https://ftrnd.st'+path),true);
  for(const changed of [server.replace('1219','1220'),server.replace('ftrnd.st','ftrnd.st.example'),server+'?id=1'])
    assert.equal(validEventPagePair(event,changed),false);
});

test('VIPBox TV reads the current college player buttons on a matching event page',()=>{
  const url='https://www.vipboxtv.st/cfb/uconn-vs-florida-atlantic-stream-live';
  const row:Observation={id:'vipboxtv-cfb:uconn',sourceId:'vipboxtv-cfb',url,league:'ncaaf',
    title:'UConn vs Florida Atlantic',teams:['UConn','Florida Atlantic'],
    kickoff:1797609600000,rawTime:'1797609600',observedAt:1797594630000,parserVersion:2};
  const body=`<meta property="og:url" content="${url}"><h1>Live Stream: UConn vs Florida Atlantic</h1>
    <script>const siteConfig = {"loaded_page":"stream","event_start_ts":1797609600}</script>
    <button data-openuri="/cfb/1/stream-uconn-vs-florida-atlantic-live">Stream Link 1</button>`;
  assert.equal(compatiblePlayers('ncaaf-401874405',row,body).length,1);
  assert.equal(compatiblePlayers('ncaaf-401874405',row,body.replace('Florida Atlantic','Miami')).length,0);
});

test('NFLStreams retains all six current Smartplayer feeds',()=>{
  const eventUrl='https://nflstreams.org/teams/atlanta-falcons-live/';
  const observation:Observation={id:'nflstreams:falcons',sourceId:'nflstreams',url:eventUrl,
    title:'San Francisco 49ers vs Atlanta Falcons',league:'nfl',teams:['San Francisco 49ers','Atlanta Falcons'],
    kickoff:1792947600000,rawTime:'2026-10-25T17:00:00Z',observedAt:1792947120000,parserVersion:2};
  const body=readFileSync(new URL('./fixtures/nflstreams-falcons-2026-10-25.html',import.meta.url),'utf8');
  const expected=Array.from({length:6},(_,index)=>`https://piratecat.store/smartplayer.php?hd=atlanta-falcons=ch0${index+1}`);
  assert.deepEqual(compatiblePlayers('401873017',observation,body).map(player=>
    player.locator.provider==='event-page'?player.locator.serverUrl:null),expected);
  for(const server of expected)assert.equal(validEventPagePair(eventUrl,server),true);
  for(const server of [expected[0].replace('/smartplayer.php','/unrelated.php'),`${expected[0]}&extra=1`,
    expected[0].replace('piratecat.store','piratecat.store.example')])assert.equal(validEventPagePair(eventUrl,server),false);
});

test('Buffstreams retains both Main feeds published for the selected game',()=>{
  const eventUrl='https://buffstreams.ch/event/m-san-francisco-49ers-vs-atlanta-falcons-1025';
  const observation:Observation={id:'buffstreams:falcons',sourceId:'buffstreams',url:eventUrl,
    title:'Atlanta Falcons vs San Francisco 49ers',league:'nfl',teams:['Atlanta Falcons','San Francisco 49ers'],
    kickoff:1792947600000,rawTime:'2026-10-25T17:00:00Z',observedAt:1792947120000,parserVersion:3};
  const body=readFileSync(new URL('./fixtures/buffstreams-falcons-2026-10-25.html',import.meta.url),'utf8');
  const expected=[1,2].map(number=>`https://foxiy.st/event/m-san-francisco-49ers-vs-atlanta-falcons-1025/main/${number}`);
  assert.deepEqual(compatiblePlayers('401873017',observation,body).map(player=>
    player.locator.provider==='event-page'?player.locator.serverUrl:null),expected);
  for(const server of expected)assert.equal(validEventPagePair(eventUrl,server),true);
  assert.equal(validEventPagePair(eventUrl,expected[0].replace('1025/main','1026/main')),false);
  assert.equal(validEventPagePair(eventUrl,expected[0].replace('foxiy.st','foxiy.st.example')),false);
});
