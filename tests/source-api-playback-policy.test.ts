import assert from 'node:assert/strict';
import test from 'node:test';
import {validEventPagePair} from '../lib/playback/providers/event-page-policy.ts';
import {eventPageProvider} from '../lib/playback/providers/event-page.ts';

const event='https://mlbbox.me/mlb/tampa-bay-rays-vs-milwaukee-brewers-stream';
const player='https://mlbbox.me/tampa-bay-rays-vs-milwaukee-brewers-live/mlb/stream-1';

test('MLBBox admits its API-published first-party player for the exact matchup',async()=>{
  assert.equal(validEventPagePair(event,player),true);
  const opened:string[]=[];
  const provider=eventPageProvider(async destination=>{
    opened.push(destination.href);
    return {root:null,player:{url:destination.href,referer:event},close(){}};
  });
  const playback=await provider.open({provider:'event-page',gameId:'mlb-1',eventUrl:event,serverUrl:player},new AbortController().signal,'probe');
  assert.deepEqual(opened,[player]);
  playback.close();
});

test('MLBBox rejects unrelated matchups, unnumbered players and noncanonical API addresses',()=>{
  for(const invalid of [
    player.replace('milwaukee-brewers','new-york-yankees'),
    player.replace('mlbbox.me/','mlbbox.me.evil.example/'),
    player.replace('https://','http://'),
    player.replace('/stream-1','/stream-0'),
    player.replace('/stream-1','/stream-01'),
    player.replace('/stream-1','/stream-1000'),
    player.replace('/stream-1','/stream-1/'),
    player.replace('/mlb/','/nba/'),
    player+'?event=other',player+'#other',
    player.replace('mlbbox.me','mlbbox.me:443'),
    player.replace('/tampa','/%74ampa'),
  ])assert.equal(validEventPagePair(event,invalid),false,invalid);
  assert.equal(validEventPagePair(event.replace('milwaukee-brewers','new-york-yankees'),player),false);
});

test('MLBBox retains its existing exact-matchup embed route',()=>{
  assert.equal(validEventPagePair(event,'https://embedsports.me/baseball/tampa-bay-rays-vs-milwaukee-brewers-stream-1'),true);
});
