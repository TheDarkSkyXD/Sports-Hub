import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {test} from 'node:test';
import {z} from 'zod';
import {CatalogStreamLocatorSchema} from '../lib/football/shared.ts';
import type {ProviderPlayback} from '../lib/playback/provider.ts';
import {catalogStreamProvider} from '../lib/playback/providers/catalog-stream.ts';

const {playerDocument}=createRequire(import.meta.url)('../desktop/player-document.cjs');
const observedChild='https://embed.st/embed-noads/admin/ppv-indiana-pacers-vs-brooklyn-nets/1';

const capture=z.object({date:z.string(),games:z.array(z.object({id:z.string(),home_team:z.string(),away_team:z.string(),
  home_streams:z.array(z.object({url:z.string()}))}))}).parse(JSON.parse(
  readFileSync(new URL('./fixtures/piratecat-source.json',import.meta.url),'utf8')));
const body=readFileSync(new URL('./fixtures/piratecat-source.json',import.meta.url),'utf8');
const row=capture.games[0];
const locator=CatalogStreamLocatorSchema.parse({provider:'catalog-stream',gameId:'401',source:'piratecat',
  eventUrl:`https://piratecat.store/api_schedule.php?action=get_schedule&date=${capture.date}`,eventId:row.id,
  sourceName:'home',sourceId:new URL(row.home_streams[0].url,'https://piratecat.store').href,streamNo:1,
  kickoff:Date.parse('2026-10-25T13:30:00Z'),title:`${row.away_team} at ${row.home_team}`,teams:[row.home_team,row.away_team]});
const playback:ProviderPlayback={root:{kind:'playlist',identity:'fixture',async read(){throw new Error('unused');},
  resolve(){throw new Error('unused');}},close(){}};

test('PirateCat observed admin child is admitted for player fallback',()=>{
  assert.equal(playerDocument(observedChild)?.href,observedChild);
  const original=observedChild.replace('/embed-noads/','/embed/');
  assert.equal(playerDocument(original)?.href,original);
});

test('PirateCat player fallback rejects unrelated or noncanonical noads addresses',()=>{
  for(const value of [observedChild.replace('https:','http:'),observedChild.replace('embed.st','other.example'),
    observedChild.replace('embed.st','embed.st:8443'),observedChild.replace('embed.st','embed.st:443'),
    observedChild.replace('embed.st','user@embed.st'),observedChild+'?autoplay=1',observedChild+'#player',
    observedChild.replace('/admin/','/basketball/'),observedChild.replace('/embed-noads/','/x/../embed-noads/'),
    observedChild.replace('/ppv-','/extra/ppv-'),observedChild+'/',observedChild.replace(/\/1$/,'/0'),
    observedChild.replace(/\/1$/,'/01'),observedChild.replace(/\/1$/,'/1000')])assert.equal(playerDocument(value),null,value);
});

for(const purpose of ['probe','playback'] as const)test(`PirateCat ${purpose} observes the published channel inside its fixed homepage`,async()=>{
  const signal=new AbortController().signal;
  let observed=0;
  const provider=catalogStreamProvider(async()=>new Response(body,{headers:{'content-type':'application/json'}}),
    async(destination,active,requested,embeddedEvent?:URL)=>{
      observed++;
      assert.equal(destination.href,locator.sourceId);
      assert.equal(active,signal);
      assert.equal(requested,purpose);
      assert.equal(embeddedEvent?.href,'https://piratecat.store/');
      return playback;
    });
  assert.equal(await provider.open(locator,signal,purpose),playback);
  assert.equal(observed,1);
});

test('PirateCat rejects changed publication before opening its homepage preview',async()=>{
  let observed=0;
  const provider=catalogStreamProvider(async()=>new Response(body.replaceAll('new-orleans-saints=ch01','pittsburgh-steelers=ch01'),
    {headers:{'content-type':'application/json'}}),async()=>{observed++;return playback;});
  await assert.rejects(provider.open(locator,new AbortController().signal),/Catalog stream selection changed/);
  assert.equal(observed,0);
});

test('LiveSportPro uses its own player and probes it without an embedded homepage',async()=>{
  const selected=CatalogStreamLocatorSchema.parse({provider:'catalog-stream',gameId:'nhl-401892458',source:'livesportpro',
    eventUrl:'https://api.kultsport.com/api/matches/all#buffalo-sabres-vs-dallas-stars-2591545',eventId:'buffalo-sabres-vs-dallas-stars-2591545',
    sourceName:'golf',sourceId:'2123',streamNo:1,kickoff:Date.parse('2026-10-08T23:00:00Z'),
    title:'Buffalo Sabres vs Dallas Stars',teams:['Buffalo Sabres','Dallas Stars']});
  const destination='https://embed.st/embed/golf/2123/1';
  const provider=catalogStreamProvider(async url=>new Response(JSON.stringify(url.pathname==='/api/matches/all'?
    [{id:selected.eventId,title:selected.title,date:selected.kickoff,teams:{home:{name:'Buffalo Sabres'},away:{name:'Dallas Stars'}},
      sources:[{source:selected.sourceName,id:selected.sourceId}]}]:
    [{id:selected.sourceId,streamNo:1,embedUrl:destination,source:selected.sourceName}]),{headers:{'content-type':'application/json'}}),
  async(url,_signal,_purpose,embeddedEvent?:URL)=>{
    assert.equal(url.href,destination);assert.equal(embeddedEvent,undefined);return playback;
  });
  const signal = new AbortController().signal;
  assert.equal(await provider.open(selected, signal, 'probe'), playback);
  const viewer = await provider.open(selected, signal);
  assert.deepEqual(viewer.player, {url:destination, referer:'https://api.kultsport.com/api/matches/all'});
  viewer.close();
});
