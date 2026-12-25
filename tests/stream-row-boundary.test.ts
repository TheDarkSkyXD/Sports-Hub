import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {catalogStreamProvider} from '../lib/playback/providers/catalog-stream.ts';
import {validStreamTarget} from '../lib/playback/providers/catalog-stream-policy.ts';

test('catalog stream targets keep stream 100 and reject stream 101',()=>{
  assert.equal(validStreamTarget('livesportpro','golf','2123',100,'https://embed.st/embed/golf/2123/100'),true);
  assert.equal(validStreamTarget('livesportpro','golf','2123',101,'https://embed.st/embed/golf/2123/101'),false);
});

test('catalog playback revalidates a valid sibling instead of rejecting the entire mixed response',async()=>{
  const events=JSON.parse(readFileSync(new URL('./fixtures/broad-sources/livesportpro.json',import.meta.url),'utf8'));
  const event=events.find((value:{title:string})=>value.title==='Buffalo Sabres vs Dallas Stars');
  assert.ok(event);
  const url='https://embed.st/embed/golf/2123/100';
  const provider=catalogStreamProvider(async target=>Response.json(target.pathname==='/api/matches/all'?events:[
    {id:'2123',source:'streamed',streamNo:100,embedUrl:url},
    {id:'2123',source:'streamed',streamNo:101,embedUrl:'https://embed.st/embed/golf/2123/101'},
    {streamNo:'broken'},
  ]),async target=>({root:null,player:{url:target.href,referer:target.href},close(){}}));
  const playback=await provider.open({provider:'catalog-stream',source:'livesportpro',gameId:'401892458',eventId:event.id,
    eventUrl:`https://api.kultsport.com/api/matches/all#${event.id}`,sourceName:'sp:golf',sourceId:'2123',streamNo:100,
    kickoff:event.date,title:event.title,teams:[event.teams.home.name,event.teams.away.name]},new AbortController().signal);
  try{assert.equal(playback.player?.url,url);}finally{playback.close();}
});
