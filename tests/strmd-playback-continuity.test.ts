import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {resource} from '../lib/playback/providers/public-page.ts';
import {registeredResource,revokeSession,rewritePlaylist} from '../lib/stream-relay.ts';

const root='https://lb5.strmd.st/secure/'+'a'.repeat(32)+'/ingest/stream/streamedespnuhd/1/playlist.m3u8';
const segment=(credential:string,sequence:number)=>`/b/c79a563a/m/${credential.repeat(128-String(sequence).length)}${sequence}.ts`;
const playlist=(sequence:number,credential:string)=>`#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:${sequence}\n`+
  Array.from({length:6},(_,offset)=>`#EXTINF:4,\n${segment(credential,sequence+offset)}\n`).join('');
const tokens=(body:string)=>[...body.matchAll(/\/api\/stream\/media\/([a-f0-9]{48})/g)].map(match=>match[1]);

test('an encrypted live segment refresh keeps its sequence URL and reads the latest address',async()=>{
  const owner={sessionId:randomUUID(),candidateId:'sportsurge-test',generation:0,gameId:'ncaaf-test'};
  const reads:string[]=[];
  const source=resource(new URL(root),new URL('https://embed.st/'),'playlist',async url=>{
    reads.push(url.href);
    return new Response('decoded segment',{headers:{'content-type':'video/mp2t'}});
  });
  try{
    const before=tokens(rewritePlaylist(playlist(23392,'A'),source,owner));
    const after=tokens(rewritePlaylist(playlist(23393,'B'),source,owner));
    assert.equal(before.length,6);
    assert.equal(after.length,6);
    assert.deepEqual(after.slice(0,5),before.slice(1),'overlapping sequence numbers must retain their HLS addresses');
    assert.notEqual(after[5],before[5]);
    const retained=registeredResource(before[1]);
    assert.ok(retained);
    const read=await retained.resource.read({signal:AbortSignal.timeout(1000)});
    assert.equal(await new Response(read.body).text(),'decoded segment');
    assert.equal(reads.at(-1),new URL(segment('B',23393),root).href);
    const newer=tokens(rewritePlaylist(playlist(23393,'B'),source,{...owner,generation:1}));
    assert.notEqual(newer[0],after[0]);
  }finally{revokeSession(owner.sessionId);}
});

test('encrypted-segment continuity remains bound to its playlist and requires a media sequence',()=>{
  const owner={sessionId:randomUUID(),candidateId:'sportsurge-test',generation:0,gameId:'ncaaf-test'};
  const source=(url=root)=>resource(new URL(url),new URL('https://embed.st/'),'playlist',async()=>new Response('media'));
  try{
    const original=tokens(rewritePlaylist(playlist(23393,'A'),source(),owner));
    for(const changed of [root.replace('streamedespnuhd','streamedespnhd'),root.replace('/1/','/2/'),root.replace('lb5.','lb6.')]){
      const other=tokens(rewritePlaylist(playlist(23393,'B'),source(changed),owner));
      assert.equal(other.length,6);
      assert.notEqual(other[0],original[0]);
    }
    const unsequenced=(credential:string)=>`#EXTM3U\n#EXTINF:4,\n${segment(credential,23393)}\n`;
    const old=tokens(rewritePlaylist(unsequenced('A'),source(),owner));
    const fresh=tokens(rewritePlaylist(unsequenced('B'),source(),owner));
    assert.equal(old.length,1);
    assert.notEqual(fresh[0],old[0]);
    const ranges=(credential:string)=>`#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:23393\n#EXTINF:4,\n#EXT-X-BYTERANGE:100@0\n${segment(credential,23393)}\n`;
    assert.notEqual(tokens(rewritePlaylist(ranges('A'),source(),owner))[0],tokens(rewritePlaylist(ranges('B'),source(),owner))[0]);
  }finally{revokeSession(owner.sessionId);}
});

test('address rotation stays distinct outside the admitted full live-segment format',()=>{
  const owner={sessionId:randomUUID(),candidateId:'sportsurge-test',generation:0,gameId:'ncaaf-test'};
  const makeSource=(url=root)=>resource(new URL(url),new URL('https://embed.st/'),'playlist',async()=>new Response('media'));
  try{
    for(const [url,transform] of [
      [root,(body:string)=>body+'#EXT-X-ENDLIST\n'],
      [root,(body:string)=>body.replace('#EXTINF:4,','#EXT-X-DISCONTINUITY\n#EXTINF:4,')],
      [root,(body:string)=>body.replace('#EXTINF:4,','#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:4,')],
      [root,(body:string)=>body.replaceAll('.ts\n','.ts?version=1\n')],
      [root,(body:string)=>body.replaceAll('/m/','/different/')],
      [root.replace('.strmd.st/','.strmd.st.attacker.test/'),(body:string)=>body],
      [root.replace('/secure/','/other/'),(body:string)=>body],
    ] satisfies Array<[string,(body:string)=>string]>){
      const before=tokens(rewritePlaylist(transform(playlist(23392,'A')),makeSource(url),owner));
      const after=tokens(rewritePlaylist(transform(playlist(23393,'B')),makeSource(url),owner));
      assert.equal(before.length>=6,true);
      assert.notEqual(after.at(-5),before.at(-4));
    }
    const source=makeSource();
    const before=tokens(rewritePlaylist(playlist(23393,'A'),source,owner));
    const changed=tokens(rewritePlaylist(playlist(23393,'B').replaceAll('#EXTINF:4,','#EXTINF:5,'),source,owner));
    assert.notEqual(changed[0],before[0],'a changed media duration must remain visible to HLS');
  }finally{revokeSession(owner.sessionId);}
});

test('redirecting a live playlist to another effective root cannot reuse the earlier segment',async()=>{
  const owner={sessionId:randomUUID(),candidateId:'sportsurge-test',generation:0,gameId:'ncaaf-test'};
  const redirected=root.replace('streamedespnuhd','streamedespnhd').replace('/1/','/2/');
  let reads=0;
  const source=resource(new URL(root),new URL('https://embed.st/'),'playlist',async url=>{
    if(url.href===root&&++reads>1)return new Response(null,{status:302,headers:{Location:redirected}});
    return new Response(playlist(23393,url.href===root?'A':'B'),{headers:{'content-type':'application/vnd.apple.mpegurl'}});
  });
  try{
    const first=await source.read({signal:AbortSignal.timeout(1000)});
    const before=tokens(rewritePlaylist(await new Response(first.body).text(),source,owner));
    const second=await source.read({signal:AbortSignal.timeout(1000)});
    assert.equal(second.url,redirected);
    const after=tokens(rewritePlaylist(await new Response(second.body).text(),source,owner));
    assert.equal(before.length,6);
    assert.notEqual(after[0],before[0]);
    assert.equal(registeredResource(before[0])?.resource.identity,new URL(segment('A',23393),root).href);
  }finally{revokeSession(owner.sessionId);}
});

test('a rejected playlist refresh cannot change an already published segment target',async()=>{
  const owner={sessionId:randomUUID(),candidateId:'sportsurge-test',generation:0,gameId:'ncaaf-test'};
  const source=resource(new URL(root),new URL('https://embed.st/'),'playlist',async url=>new Response(url.href));
  try{
    const before=tokens(rewritePlaylist(playlist(23393,'A'),source,owner));
    assert.throws(()=>rewritePlaylist(playlist(23393,'B')+'#EXTINF:4,\nhttp://unsafe.invalid/segment.ts\n',source,owner),/Unsupported stream resource/);
    const saved=registeredResource(before[0]);assert.ok(saved);
    const read=await saved.resource.read({signal:AbortSignal.timeout(1000)});
    assert.equal(await new Response(read.body).text(),new URL(segment('A',23393),root).href);
    const after=tokens(rewritePlaylist(playlist(23393,'B'),source,owner));
    assert.equal(after[0],before[0]);
    assert.equal(registeredResource(before[0])?.resource.identity,new URL(segment('B',23393),root).href);
  }finally{revokeSession(owner.sessionId);}
});
