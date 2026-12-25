import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';
import test from 'node:test';
import {z} from 'zod';
import {parseListings,missingPlayerReason,tvappPlayers,SOURCES} from '../lib/football/adapters/sources.ts';
import {createSourceEventMatcher} from '../lib/football/domain/matching.ts';
import {GameSchema,SportsurgeCatalogSchema,type Game,type SportsurgeCatalog} from '../lib/football/shared.ts';
import {FootballStore} from '../lib/football/adapters/store.ts';
import {FootballCoordinator} from '../lib/football/runtime/coordinator.ts';
import {sportsurgeV2Provider} from '../lib/playback/providers/sportsurge-v2.ts';
import {resource} from '../lib/playback/providers/public-page.ts';
import {tvappProvider} from '../lib/playback/providers/tvapp.ts';
import {expectedEvent} from '../lib/playback/identity.ts';

const now=Date.parse('2026-10-11T17:15:00Z');
const source=(id:string)=>{const row=SOURCES.find(s=>s.id===id);assert.ok(row);return row;};
const team=(id:string,name:string)=>({id,name,short:name,abbreviation:name,color:'112233',score:null});
const game:Game={id:'10001',league:'nfl',name:'Buffalo Bills vs Miami Dolphins',date:new Date(now).toISOString(),status:'in',lifecycle:'live',detail:'Q1',redzone:false,
  home:team('espn:nfl:2','Buffalo Bills'),away:team('espn:nfl:15','Miami Dolphins')};

test('published undated parser evidence rejects a recognizable title contradiction before promotion',()=>{
  const parse=(title:string)=>parseListings(source('iohit'),`<section id="s-nfl"><a class="event-card" data-href="/event/buffalo-bills-vs-miami-dolphins" title="${title}"><span class="gc-name">Buffalo Bills</span><span class="gc-name">Miami Dolphins</span></a></section>`,now);
  const row=parse(game.name),conflict=parse('New York Giants vs Miami Dolphins');
  assert.equal(row.outcome,'parsed');assert.equal(row.observations.length,1);assert.equal(row.observations[0].kickoff,null);
  const match=createSourceEventMatcher([game]);
  assert.equal(match(row.observations[0],{undated:'published-listing',externalGameId:null},now).kind,'matched');
  assert.equal(match(conflict.observations[0],{undated:'published-listing',externalGameId:null},now).kind,'rejected');
});

test('generic football detail identity retains its category restriction with unchanged title and participants',()=>{
  const event={id:'scope-integration',title:game.name,category:'american-football',date:now,teams:{home:{name:'Buffalo Bills'},away:{name:'Miami Dolphins'}},sources:[{source:'golf',id:'2123'}]};
  const row=parseListings(source('livesportpro'),JSON.stringify([event]),now).observations[0];assert.ok(row);
  assert.equal(missingPlayerReason(row,JSON.stringify(event)),'unsupported-player');
  assert.equal(missingPlayerReason(row,JSON.stringify({...event,category:'basketball'})),'conflicting-game');
});

test('TVApp cannot use baseball alias ownership to erase a football participant contradiction',async()=>{
  const listing={id:'identity-scope-1234567',title:'San Francisco vs Dallas Cowboys',category:'american-football',date:now,teams:{home:{name:'Giants'},away:{name:'Dallas Cowboys'}},sources:[]};
  const scheduled={...game,home:team('espn:nfl:25','San Francisco 49ers'),away:team('espn:nfl:6','Dallas Cowboys')};
  const row=parseListings(source('tvapp'),JSON.stringify([listing]),now).observations[0];assert.ok(row);
  assert.equal(createSourceEventMatcher([scheduled])(row,{undated:'none',externalGameId:null},now).kind,'rejected');
  const provider=tvappProvider(async url=>{assert.equal(url.href,source('tvapp').url);return new Response(JSON.stringify([listing]),{headers:{'content-type':'application/json'}});},async()=>{throw new Error('must reject before media observation');});
  await assert.rejects(provider.open({provider:'tvapp',gameId:scheduled.id,eventUrl:row.url,source:'golf',sourceId:'2123',streamNo:1,kickoff:now,title:row.title,teams:['Giants','Dallas Cowboys'],expectedEvent:expectedEvent(scheduled)},new AbortController().signal),/matchup changed/);
  const baseball={...game,league:'mlb' as const,home:team('espn:mlb:26','San Francisco Giants'),away:team('espn:mlb:19','Los Angeles Dodgers')};
  const baseballRow=parseListings(source('tvapp-mlb'),JSON.stringify([{...listing,title:'San Francisco vs Los Angeles Dodgers',category:'baseball',teams:{home:{name:'Giants'},away:{name:'Los Angeles Dodgers'}}}]),now).observations[0];assert.ok(baseballRow);
  assert.equal(createSourceEventMatcher([baseball])(baseballRow,{undated:'none',externalGameId:null},now).kind,'matched');
});

test('TVApp native detail and playback reject a fresh category change on the same selected stream',async()=>{
  const corpus=z.object({inputs:z.object({cases:z.array(z.object({id:z.string()}).passthrough())})}).parse(JSON.parse(readFileSync(new URL('./fixtures/collector-parity.json',import.meta.url),'utf8')));
  const capture=z.object({body:z.string(),detail:z.string(),gameId:z.string(),at:z.number(),reads:z.record(z.string())}).parse(corpus.inputs.cases.find(c=>c.id==='tvapp'));
  const row=parseListings(source('tvapp'),capture.body,capture.at).observations[0];assert.ok(row);
  let changed=false;
  const read=async(url:string)=>{
    const body=capture.reads[url];assert.ok(body,url);
    return JSON.stringify(z.array(z.object({category:z.string()}).passthrough()).parse(JSON.parse(body)).map(r=>({...r,category:changed?'basketball':r.category})));
  };
  const players=await tvappPlayers(capture.gameId,row,capture.detail,new AbortController().signal,read);assert.equal(players.length,2);
  changed=true;
  const changedPlayers=await tvappPlayers(capture.gameId,row,capture.detail,new AbortController().signal,read);
  changed=false;
  const provider=tvappProvider(async url=>new Response(await read(url.href),{headers:{'content-type':'application/json'}}),async url=>({root:resource(new URL('https://cdn.example/live/index.m3u8'),url,'playlist',async()=>new Response('')),close(){}}));
  const signal = new AbortController().signal;
  const probe = await provider.open(players[0].locator, signal, 'probe');
  assert.equal(probe.root?.identity,'https://cdn.example/live/index.m3u8');
  probe.close();
  const viewer = await provider.open(players[0].locator, signal);
  assert.deepEqual(viewer.player, {url:row.url, referer:row.url});
  viewer.close();
  changed=true;
  await assert.rejects(provider.open(players[0].locator, signal), /matchup changed/);
  assert.equal(changedPlayers.length,0);
});

test('TVApp distinguishes Unicode participants through source matching',()=>{
  const scheduled={...game,home:team('moscow','\u041c\u043e\u0441\u043a\u0432\u0430 Bears')};
  const parse=(home:string)=>parseListings(source('tvapp'),JSON.stringify([{id:'unicode-identity-1234567',title:home+' vs Miami Dolphins',category:'american-football',date:now,teams:{home:{name:home},away:{name:'Miami Dolphins'}},sources:[]}]),now).observations[0];
  const correct=parse('\u041c\u043e\u0441\u043a\u0432\u0430 Bears'),conflicting=parse('\u041a\u0430\u0437\u0430\u043d\u044c Bears');assert.ok(correct);assert.ok(conflicting);
  const match=createSourceEventMatcher([scheduled]),evidence={undated:'none' as const,externalGameId:null};
  assert.equal(match(correct,evidence,now).kind,'matched');
  assert.equal(match(conflicting,evidence,now).kind,'rejected');
});

test('source matching retains the captured generic NASCAR venue rule and ambiguity',()=>{
  const body=readFileSync(new URL('./fixtures/broad-sources/sportsfeed24-F1.json',import.meta.url),'utf8');
  const row=parseListings(source('sportsfeed24'),`[${body}]`,now).observations.find(r=>r.title==='NASCAR Charlotte Motor Speedway vs Live');assert.ok(row);
  const cup=GameSchema.parse({id:'nascar-cup-202610110021',league:'nascar-cup',name:'NASCAR Cup Series at Charlotte',date:'2026-10-11T19:00:00Z',race:{eventId:'202610110021',sessionId:'202610110021',session:'race',round:'Charlotte'},lifecycle:'scheduled',status:'pre',detail:'Scheduled'});
  const truck=GameSchema.parse({...cup,id:'nascar-truck-202610110022',league:'nascar-truck'});
  const evidence={undated:'none' as const,externalGameId:null};
  assert.equal(createSourceEventMatcher([cup])(row,evidence,now).kind,'matched');
  assert.equal(createSourceEventMatcher([cup,truck])(row,evidence,now).kind,'possible');
  const streamEast={...row,sourceId:'streameast',title:'Charlotte Motor Speedway',kickoff:Date.parse(cup.date??'')};
  assert.equal(createSourceEventMatcher([cup])(streamEast,evidence,now).kind,'matched');
  assert.equal(createSourceEventMatcher([cup])({...streamEast,sourceId:'streamcenter'},evidence,now).kind,'rejected');
  assert.equal(createSourceEventMatcher([cup])({...streamEast,league:'nascar-truck'},evidence,now).kind,'rejected');
});

test('fresh and retained production browser candidates carry canonical playback identity',async()=>{
  const capture=z.object({game:GameSchema,event:SportsurgeCatalogSchema.shape.events.element}).parse(JSON.parse(readFileSync(new URL('./fixtures/sportsurge-browser-publication-20261017.json',import.meta.url),'utf8')));
  const detail=capture.event.detail;assert.equal(detail.kind,'collected');if(detail.kind!=='collected')throw new Error('missing captured publication');
  const directory=mkdtempSync(join(tmpdir(),'identity-production-')),store=new FootballStore(join(directory,'state.sqlite'));
  let clock=detail.at;
  store.savePartition('fbs',{games:[{...capture.game,partitions:['fbs']}],at:clock});
  const coordinator=new FootballCoordinator({store,now:()=>clock,id:randomUUID,schedules:[{id:'fbs',league:'ncaaf',path:'college-football',group:'80'}],sources:[{id:'sportsurge-v2',url:'https://v2.sportsurge.net/watch-cfb-streams/',family:'sportsurge-v2',kind:'browser-catalog'}],
    readSchedule:async()=>({games:[{...capture.game,partitions:['fbs']}],league:'ncaaf',at:clock}),readSeasonMembership:async()=>{throw new Error('No network');},
    readHtml:async()=>{throw new Error('No network');},parseListings:()=>({outcome:'empty',observations:[]}),enrichObservation:r=>r,compatiblePlayers:()=>[],tvappPlayers:()=>[],persistableLocator:()=>false,probeIdentity:l=>JSON.stringify(l),retryAfterMs:()=>0,
    probeCandidate:async()=>({kind:'deferred',reason:'unverified',retryAfterMs:600000})});
  const publish=async(retained:boolean)=>{
    const catalog:SportsurgeCatalog={runId:randomUUID(),sequence:0,startedAt:clock,state:{kind:'collecting'},categories:{nfl:{kind:'pending'},ncaaf:{kind:'collected',at:clock}},events:[{...capture.event,detail:retained?{kind:'pending'}:{kind:'collected',at:detail.at,providers:detail.providers}}],rejectedGames:[],catalogIssues:[]};
    const ack=await coordinator.command({kind:'sportsurge-catalog',catalog});assert.equal(ack.kind,'catalog-ack',JSON.stringify(ack));
    const inventory=await coordinator.command({kind:'sources'});assert.equal(inventory.kind,'sources');if(inventory.kind!=='sources')throw new Error('missing inventory');
    const candidate=inventory.snapshot.games.find(g=>g.gameId===capture.game.id)?.candidates[0];assert.ok(candidate);
    const link=await coordinator.command({kind:'feed-link',gameId:capture.game.id,candidateId:candidate.id});assert.equal(link.kind,'feed-link');if(link.kind!=='feed-link'||link.locator.provider!=='sportsurge-v2')throw new Error('missing locator');
    assert.equal(link.locator.expectedEvent?.league,'ncaaf');
    const retainedLocator=store.detailEvidence()[0]?.lastSuccess?.publication?.players[0]?.locator;
    assert.equal(retainedLocator?.provider,'sportsurge-v2');
    if(retainedLocator?.provider!=='sportsurge-v2')throw new Error('missing retained locator');
    assert.equal(retainedLocator.expectedEvent?.league,'ncaaf');
    const media='https://cdn.example/live/index.m3u8';
    const request=async()=>new Response('<title>Alabama Crimson Tide vs Michigan Wolverines</title>',{headers:{'content-type':'text/html'}});
    const provider=sportsurgeV2Provider(request,async url=>({root:resource(new URL(media),url,'playlist',request),close(){}}));
    await assert.rejects(provider.open(link.locator,new AbortController().signal),/conflicting.*matchup/i);
  };
  try{await publish(false);clock+=59_000;store.savePartition('fbs',{games:[{...capture.game,partitions:['fbs']}],at:clock});await coordinator.refresh(true);await publish(true);}
  finally{
    await coordinator.stop();
    const cleanup=resolve(directory);
    assert.equal(dirname(cleanup),resolve(tmpdir()));
    assert.ok(basename(cleanup).startsWith('identity-production-'));
    rmSync(cleanup,{recursive:true,force:true});
  }
});
