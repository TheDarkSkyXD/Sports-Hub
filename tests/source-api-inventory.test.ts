import assert from 'node:assert/strict';
import test from 'node:test';
import {SOURCES} from '../lib/football/adapters/sources.ts';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import type {Observation} from '../lib/football/shared.ts';

const at=Date.parse('2026-10-27T01:20Z');
const eventUrl='https://mlbbox.me/mlb/tampa-bay-rays-vs-milwaukee-brewers-stream';

function links(ids:string[]){
  const source=SOURCES.find(source=>source.id==='mlbbox-mlb');
  assert.ok(source);
  const observations:Observation[]=ids.map((id,index)=>({
    id,sourceId:source.id,url:eventUrl,title:'Tampa Bay Rays vs Milwaukee Brewers',
    teams:['Tampa Bay Rays','Milwaukee Brewers'],league:'mlb',
    kickoff:Date.parse('2026-10-27T00:00Z')+index*86400000,
    rawTime:'',observedAt:at,parserVersion:3,
  }));
  const snapshot=sourceInventory({at,revision:1,lastDiscoveryAt:at,browserCollectorsAvailable:false,
    sources:[source],observations,games:[],candidates:new Map(),attempts:{},
    sportsurgeCatalog:{current:null,lastComplete:null,previous:null},
    streameastCatalog:{current:null,lastComplete:null,previous:null}});
  const result=snapshot.sources.find(row=>row.id===source.id);
  assert.ok(result);
  return result.links;
}

test('MLBBox publishes stable identities for distinct API events sharing a URL',()=>{
  assert.deepEqual(links(['mlbbox-mlb:40813272','mlbbox-mlb:2607256418']).map(link=>link.observationId),
    ['mlbbox-mlb:40813272','mlbbox-mlb:2607256418']);
});

test('MLBBox suppresses repeated provider IDs and retains URL deduplication for legacy IDs',()=>{
  assert.equal(links(['mlbbox-mlb:40813272','mlbbox-mlb:40813272']).length,1);
  assert.equal(links(['mlbbox-mlb:legacy-one','mlbbox-mlb:legacy-two']).length,1);
});
