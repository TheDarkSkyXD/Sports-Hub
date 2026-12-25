import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {z} from 'zod';
import {nativeDomain} from '../lib/football/domain/native.ts';
import {parseListings,SOURCES} from '../lib/football/adapters/sources.ts';
import {CandidateLocatorSchema,ObservationSchema} from '../lib/football/shared.ts';
import {catalogStreamProvider} from '../lib/playback/providers/catalog-stream.ts';
import {sportsurgeV2Provider} from '../lib/playback/providers/sportsurge-v2.ts';
import {resource} from '../lib/playback/providers/public-page.ts';

const read=(path:string)=>readFileSync(new URL(`./fixtures/${path}`,import.meta.url),'utf8');
const source=(id:string)=>{const found=SOURCES.find(row=>row.id===id);assert.ok(found);return found;};
const expected={league:'nhl',kickoff:Date.parse('2026-10-08T23:00:00Z'),subject:{kind:'matchup',teams:[
  {id:'nhl:espn:nhl:2',name:'Buffalo Sabres',aliases:['Buffalo Sabres','BUF']},
  {id:'nhl:espn:nhl:9',name:'Dallas Stars',aliases:['Dallas Stars','DAL']},
]}};
const compare=(publication:unknown)=>nativeDomain('comparePublication',[expected,publication],z.enum(['matches','conflicting','unknown']));

test('Streamcenter retains the validated ESPN reference through both codecs',()=>{
  const capture=z.object({matches:z.array(z.unknown())}).parse(JSON.parse(read('source-api-review.json')));
  const rows=parseListings(source('streamcenter'),JSON.stringify(capture.matches),Date.parse('2026-10-15T04:13:36Z'));
  assert.equal(rows.outcome,'parsed');
  const row=ObservationSchema.parse(rows.observations[0]);
  assert.deepEqual(z.object({eventRef:z.unknown()}).parse(row).eventRef,{provider:'espn',league:'ncaaf',id:'401862800'});
});

test('publication semantics accept verified aliases and reject title, participant and date contradictions',()=>{
  assert.equal(compare({title:'DAL vs BUF',teams:['Dallas','Buffalo'],kickoff:expected.kickoff}),'matches');
  assert.equal(compare({title:'Colorado Avalanche vs Dallas Stars',teams:['Buffalo Sabres','Dallas Stars']}),'conflicting');
  assert.equal(compare({title:'Buffalo Sabres vs Dallas Stars',teams:['Colorado Avalanche','Dallas Stars']}),'conflicting');
  assert.equal(compare({title:'Buffalo Sabres vs Dallas Stars',kickoff:expected.kickoff+86400000}),'conflicting');
  assert.equal(compare({title:'Buffalo Sabres vs Dallas Stars Highlights'}),'conflicting');
});

test('participant qualifiers remain identity evidence on either side of a publication',()=>{
  const expected={league:'nfl',kickoff:null,subject:{kind:'matchup',teams:[
    {id:'nfl:espn:nfl:19',name:'New York Giants',aliases:['New York Giants','NYG']},
    {id:'nfl:espn:nfl:15',name:'Miami Dolphins',aliases:['Miami Dolphins','MIA']},
  ]}};
  const compare=(title:string,teams?:[string,string])=>nativeDomain('comparePublication',[expected,{title,teams}],z.enum(['matches','conflicting','unknown']));
  assert.equal(compare('New York Giants vs Miami Dolphins'),'matches');
  for(const title of ['New York Giants vs Miami Dolphins Women','New York Giants vs Miami Dolphins Reserves',
    'Women New York Giants vs Miami Dolphins','New York Giants U21 vs Miami Dolphins','New York Giants vs Miami Dolphins Academy']){
    assert.equal(compare(title),'conflicting',title);
    assert.equal(compare(title,['New York Giants','Miami Dolphins']),'conflicting',title);
  }
});

test('catalog playback accepts fresh aliases after exact event and stream ownership checks',async()=>{
  const events=z.array(z.object({id:z.string(),title:z.string(),date:z.number(),teams:z.unknown(),sources:z.array(z.object({source:z.string(),id:z.string()}))}).passthrough())
    .parse(JSON.parse(read('broad-sources/livesportpro.json')));
  const event=events.find(row=>row.title==='Buffalo Sabres vs Dallas Stars');assert.ok(event);
  const locator=CandidateLocatorSchema.parse({provider:'catalog-stream',gameId:'401892458',source:'livesportpro',eventUrl:`https://api.kultsport.com/api/matches/all#${event.id}`,
    eventId:event.id,sourceName:'sp:golf',sourceId:'2123',streamNo:1,kickoff:event.date,title:event.title,teams:['Buffalo Sabres','Dallas Stars'],expectedEvent:expected});
  assert.equal(locator.provider,'catalog-stream');if(locator.provider!=='catalog-stream')throw new Error('wrong provider');
  let changed=false,wrongCategory=false;
  const provider=catalogStreamProvider(async url=>Response.json(url.pathname==='/api/matches/all'?
    [{...event,title:'DAL vs BUF',category:wrongCategory?'basketball':event.category,teams:{home:{name:'Dallas'},away:{name:'Buffalo'}},sources:changed?[]:event.sources}]:
    [{id:'2123',streamNo:1,source:'streamed',embedUrl:'https://embed.st/embed/golf/2123/1'}]));
  assert.equal((await provider.link(locator,new AbortController().signal)).href,'https://embed.st/embed/golf/2123/1');
  wrongCategory=true;
  await assert.rejects(provider.link(locator,new AbortController().signal),/event changed/);
  wrongCategory=false;
  changed=true;
  await assert.rejects(provider.link(locator,new AbortController().signal),/event changed/);
});

test('Sportsurge playback uses the canonical expectation for verified pro aliases and wrong opponents',async()=>{
  const destination='https://provider.example/watch/current-game',media='https://cdn.example/live/index.m3u8';
  const locator=CandidateLocatorSchema.parse({provider:'sportsurge-v2',eventId:'nhl:12345',providerId:'stream-1-0',url:destination,expectedEvent:expected});
  assert.equal(locator.provider,'sportsurge-v2');if(locator.provider!=='sportsurge-v2')throw new Error('wrong provider');
  let title='DAL vs BUF';
  const requester=async()=>new Response(`<title>${title}</title>`,{headers:{'content-type':'text/html'}});
  const provider=sportsurgeV2Provider(requester,async url=>({root:resource(new URL(media),url,'playlist',requester),close(){}}));
  const playback=await provider.open(locator,new AbortController().signal);
  assert.equal(playback.root.identity,media);playback.close();
  title='Colorado Avalanche vs Dallas Stars';
  await assert.rejects(provider.open(locator,new AbortController().signal),/conflicting.*matchup/i);
});
