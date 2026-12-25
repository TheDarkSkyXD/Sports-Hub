import assert from 'node:assert/strict';
import {test} from 'node:test';
import {sourceInventory} from '../lib/football/domain/source-inventory.ts';
import {scopedSourceLinks} from '../components/source-inventory-view.ts';
import {policyInput,policyObservation} from './fixtures/native-policy-ui-input.ts';

test('native categories classify unmatched events while continuous streams stay unclassified',()=>{
  const input=policyInput();
  const snapshot=sourceInventory({...input,observations:[
    {...policyObservation,id:'contender',url:'https://fixture.example/contender',title:'Dana Whites Contender Series',league:'ufc',teams:null,kickoff:null},
    {...policyObservation,id:'nba',url:'https://fixture.example/nba',title:'NBA game',league:'nba',teams:null,kickoff:null},
    {...policyObservation,id:'channel',url:'https://fixture.example/channel',title:'NFL Network 24/7',teams:null,kickoff:null},
    {...policyObservation,id:'other',url:'https://fixture.example/other',title:'Montreal Alouettes vs Saskatchewan Roughriders',league:null,teams:null,kickoff:null},
  ],details:[]});
  const links=snapshot.sources[0].links;
  assert.deepEqual(links.map(link=>link.classification),[
    {kind:'league',league:'ufc'},{kind:'league',league:'nba'},{kind:'continuous'},{kind:'other-event'},
  ]);
  const all=scopedSourceLinks(links,'all');
  assert.deepEqual(all.links.map(link=>link.title),['Dana Whites Contender Series','NBA game']);
  assert.deepEqual(all.unclassifiedLinks.map(link=>link.title),['NFL Network 24/7']);
  assert.deepEqual(all.otherEventLinks.map(link=>link.title),['Montreal Alouettes vs Saskatchewan Roughriders']);
  const ufc=scopedSourceLinks(links,'ufc');
  assert.deepEqual(ufc.links.map(link=>link.title),['Dana Whites Contender Series']);
  assert.deepEqual(ufc.unclassifiedLinks.map(link=>link.title),['NFL Network 24/7']);
  assert.deepEqual(ufc.otherEventLinks,[]);
});

test('renderer grouping obeys native classification without interpreting a title or board branding',()=>{
  const links=sourceInventory(policyInput()).sources[0].links;
  const result=scopedSourceLinks(links.map(link=>({...link,title:'A display name 24/7',classification:{kind:'league',league:'nfl'}})),'nfl');
  assert.deepEqual(result.links.map(link=>link.title),['A display name 24/7']);
  assert.deepEqual(result.unclassifiedLinks,[]);
});
