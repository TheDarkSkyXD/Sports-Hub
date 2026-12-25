import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {catalogStreamProvider} from '../lib/playback/providers/catalog-stream.ts';
import type {CandidateLocator} from '../lib/football/shared.ts';
import {feedLink} from '../lib/stream-server.ts';
import type {Command,Reply} from '../lib/football/shared.ts';

const require=createRequire(import.meta.url);
const {openFeedLink}=require('../desktop/security.cjs');

test('feed redirects use the existing candidate address and reject unsafe destinations',async()=>{
  for(const [url,status] of [['https://vipbox.ga/live/nhl/new-york-rangers-vs-anaheim-ducks-6',303],['http://127.0.0.1:1234/private',502],['javascript:alert(1)',502]] as const){
    const send=async(command:Command):Promise<Reply>=>{
      assert.deepEqual(command,{kind:'feed-link',gameId:'nhl-100',candidateId:'feed-6'});
      return {kind:'feed-link',locator:{provider:'sportsurge-v2',eventId:'nhl:100',providerId:'6',url}};
    };
    const result=await feedLink('nhl-100','feed-6',new AbortController().signal,send);
    assert.equal(result.status,status);
    assert.equal(result.headers.get('location'),status===303?url:null);
    assert.equal(result.headers.get('cache-control'),'no-store');
  }
});

test('a selected local feed link opens only its resolved HTTPS address',async()=>{
  const origin='http://127.0.0.1:51931',opened:string[]=[],requests:string[]=[];
  const request=async(url:string)=>{requests.push(url);return new Response(null,{status:303,headers:{Location:'https://embed.st/embed/golf/2387/3'}});};
  assert.equal(await openFeedLink(`${origin}/api/feed-link?gameId=100&candidateId=feed-3`,origin,async(url:string)=>{opened.push(url);},request),true);
  assert.deepEqual(opened,['https://embed.st/embed/golf/2387/3']);
  assert.equal(requests.length,1);
  for(const address of ['https://untrusted.example/player','file:///C:/Windows/System32/cmd.exe',`${origin}/api/feed-link?url=https://untrusted.example`,`${origin}/api/feed-link?gameId=100&candidateId=feed-3&url=https://untrusted.example`])
    assert.equal(await openFeedLink(address,origin,async()=>assert.fail('Invalid links must not open'),request),false);
  assert.equal(requests.length,1);
  for(const location of ['file:///C:/Windows/System32/cmd.exe','ms-settings:','http://127.0.0.1:9000/','https://user:password@embed.st/player'])
    await assert.rejects(()=>openFeedLink(`${origin}/api/feed-link?gameId=100&candidateId=feed-3`,origin,async()=>assert.fail('Unsafe destination opened'),async()=>new Response(null,{status:303,headers:{Location:location}})));
});

test('LiveSportPro browser links select the published stream without starting a player',async()=>{
  const locator:Extract<CandidateLocator,{provider:'catalog-stream'}>={provider:'catalog-stream',gameId:'nfl-100',source:'livesportpro',eventId:'golf-event',eventUrl:'https://api.kultsport.com/api/matches/all#golf-event',sourceName:'golf',sourceId:'2387',streamNo:3,kickoff:Date.UTC(2026,9,19),title:'Golf event',teams:null};
  const requests:string[]=[];
  const provider=catalogStreamProvider(async(url)=>{
    requests.push(url.href);
    return Response.json(url.pathname==='/api/matches/all'?[{id:locator.eventId,title:locator.title,date:locator.kickoff,sources:[{source:'golf',id:'2387'}]}]:
      [1,3,4].map(streamNo=>({id:'2387',streamNo,source:'golf',embedUrl:`https://embed.st/embed/golf/2387/${streamNo}`})));
  },async()=>assert.fail('A browser link must not allocate a player'));
  assert.equal((await provider.link(locator,new AbortController().signal)).href,'https://embed.st/embed/golf/2387/3');
  assert.deepEqual(requests,['https://api.kultsport.com/api/matches/all','https://api.kultsport.com/api/stream/golf/2387']);
  await assert.rejects(()=>provider.link({...locator,streamNo:2},new AbortController().signal));
});
