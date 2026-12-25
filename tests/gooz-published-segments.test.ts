import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {CandidateSchema,type Reply} from '../lib/football/shared.ts';
import {probeCandidate} from '../lib/playback/probe.ts';
import {goozResource,goozSourceFromEmbed,validGoozResourceUrl} from '../lib/playback/providers/gooz.ts';
import {registeredResource,revokeSession,rewritePlaylist} from '../lib/stream-relay.ts';
import {streamIndex,streamToken} from '../lib/stream-server.ts';

const playerId='58675';
const master=`https://chatgpt.hereisman.net/playlist/${playerId}/load-playlist`;
const variant=`https://pl.playlist4.space/playlist/${playerId}/a.newvegan4.space/caxi`;
const rotatedVariant=variant.replace('pl.playlist4.space','pl.whywelove1.space');
const segmentPrefix='https://a.newvegan4.space/scripts/NTg2NzU=/';
const filenames=[1,2,3].map(sequence=>`p${'1'.repeat(19)}_000${sequence}.txt`);
const segments=filenames.map(filename=>segmentPrefix+filename);
const masterBody=`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1280x720\n${variant}\n`;
const variantBody='#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXT-X-MEDIA-SEQUENCE:1\n'+
  segments.map(segment=>`#EXTINF:6,\n${segment}\n`).join('');
const ts=Buffer.alloc(188*4);
for(let offset=0;offset<ts.length;offset+=188)ts[offset]=0x47;

test('Gooz refuses ambiguous player assignments', () => {
  const other = master.replace(playerId, '58676');
  assert.equal(goozSourceFromEmbed(`const source = "${master}"; var source = "${other}";`, playerId), null);
  assert.equal(goozSourceFromEmbed(`const source = "${master}"; atobClappr("${Buffer.from(other).toString('base64')}")`, playerId), null);
});

test('Gooz resolves published script segments through their admitted variant',async()=>{
  const requests:{url:string;headers:Headers;redirect:RequestRedirect|undefined;cache:RequestCache|undefined}[]=[];
  const fetcher:typeof fetch=async(input,init)=>{
    requests.push({url:String(input),headers:new Headers(init?.headers),redirect:init?.redirect,cache:init?.cache});
    return new Response(ts.subarray(0,376),{status:206,headers:{'Content-Type':'text/plain',
      'Content-Length':'376','Content-Range':`bytes 0-375/${ts.length}`,'Accept-Ranges':'bytes'}});
  };
  const root=goozResource(master,playerId,'playlist',fetcher);
  assert.ok(root);
  for(const quality of ['caxi','caxi-low','caxi-fhd']){
    const playlist=root.resolve(variant.replace(/caxi$/,quality),'playlist');
    assert.ok(playlist);
    for(const url of segments){
      const segment=playlist.resolve(url,'media');
      assert.ok(segment,'published script segment must resolve');
      assert.equal(segment.kind,'media');
      assert.equal(segment.identity,url);
      assert.equal(segment.resolve(segments[0],'media'),null);
      const read=await segment.read({signal:AbortSignal.timeout(1000),range:'bytes=0-375'});
      assert.equal(read.status,206);
      assert.equal(read.contentType,'text/plain');
      assert.equal(read.contentRange,`bytes 0-375/${ts.length}`);
      assert.deepEqual(Buffer.from(await new Response(read.body).arrayBuffer()),ts.subarray(0,376));
    }
  }
  assert.equal(requests.length,9);
  assert.deepEqual(requests.map(request=>request.url),[...segments,...segments,...segments]);
  for(const request of requests){
    assert.equal(request.headers.get('range'),'bytes=0-375');
    assert.equal(request.headers.get('referer'),'https://gooz.aapmains.net/');
    assert.equal(request.redirect,'manual');
    assert.equal(request.cache,'no-store');
  }
});

test('Gooz script segments follow a published backend rotation from newvegan4 to newvegan21',()=>{
  const root=goozResource(master,playerId,'playlist');
  assert.ok(root);
  const previous=root.resolve(variant,'playlist');
  const rotated=root.resolve(variant.replace('a.newvegan4.space','a.newvegan21.space'),'playlist');
  assert.ok(previous&&rotated);
  for(const segment of segments){
    const changed=segment.replace('a.newvegan4.space','a.newvegan21.space');
    assert.equal(previous.resolve(segment,'media')?.identity,segment);
    assert.equal(rotated.resolve(changed,'media')?.identity,changed);
    assert.equal(previous.resolve(changed,'media'),null);
    assert.equal(rotated.resolve(segment,'media'),null);
  }
});

test('an admitted Gooz playlist follows a published host rotation without admitting an arbitrary root',()=>{
  const root=goozResource(master,playerId,'playlist');
  assert.ok(root);
  assert.equal(validGoozResourceUrl(rotatedVariant,playerId,'playlist'),false);
  assert.equal(goozResource(rotatedVariant,playerId,'playlist'),null);
  assert.equal(goozSourceFromEmbed(`const source = '${rotatedVariant}';`,playerId),null);
  const child=root.resolve(rotatedVariant,'playlist');
  assert.ok(child,'the selected master may publish a rotating variant host');
  assert.equal(child.identity,rotatedVariant);
  assert.equal(child.resolve(segments[0],'media')?.identity,segments[0]);
  const rotated=child.resolve(rotatedVariant.replace('a.newvegan4.space','a.newvegan21.space'),'playlist');
  assert.ok(rotated);
  assert.equal(rotated.resolve(segments[0],'media'),null);
  const changed=segments[0].replace('a.newvegan4.space','a.newvegan21.space');
  assert.equal(rotated.resolve(changed,'media')?.identity,changed);
});

test('Gooz retains pinned relative quality variants through resolve',()=>{
  const playlist=goozResource(variant,playerId,'playlist');
  assert.ok(playlist);
  const low=variant+'-low';
  for(const reference of ['caxi-low',new URL(low).pathname,low.slice('https:'.length)])
    assert.equal(playlist.resolve(reference,'playlist')?.identity,low,reference);
  assert.equal(playlist.resolve(rotatedVariant.slice('https:'.length),'playlist'),null);
  for(const bad of [variant.replace('pl.playlist4.space','pl.playlist4.space:443'),
    variant.replace('/playlist/','/private/../playlist/'),` ${variant}`])
    assert.equal(playlist.resolve(bad,'playlist'),null,bad);
});

test('the relay rewrites pinned relative Gooz variants instead of rejecting the playlist',()=>{
  const playlist=goozResource(variant,playerId,'playlist');
  assert.ok(playlist);
  const low=variant+'-low';
  const references=['caxi-low',new URL(low).pathname,low.slice('https:'.length)];
  const grant={sessionId:randomUUID(),candidateId:`gooz-${playerId}`,gameId:'nba-401909861',generation:0};
  try{
    for(const reference of references){
      const rewritten=rewritePlaylist(`#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=500000\n${reference}\n`,playlist,grant);
      const token=/\/api\/stream\/media\/([a-f0-9]{48})/.exec(rewritten)?.[1];
      assert.ok(token);
      assert.equal(registeredResource(token)?.resource.identity,low);
    }
  }finally{revokeSession(grant.sessionId);}
});

test('published Gooz child playlists require canonical public addresses and the selected player path',()=>{
  const root=goozResource(master,playerId,'playlist');
  assert.ok(root);
  for(const reference of [
    rotatedVariant.replace('https:','http:'),
    rotatedVariant.replace('https://','https://user@'),
    ...[':443',':8443','.'].map(suffix=>rotatedVariant.replace('pl.whywelove1.space',`pl.whywelove1.space${suffix}`)),
    ...['127.0.0.1','10.0.0.1','169.254.169.254','localhost','player.internal'].map(host=>
      rotatedVariant.replace('pl.whywelove1.space',host)),
    rotatedVariant.replace('pl.whywelove1.space','PL.WHYWELOVE1.SPACE'),
    ...['?','?token=sample','#','#part','\n','\r','\t'].map(suffix=>rotatedVariant+suffix),
    rotatedVariant.replace('/58675/','/58676/'),
    rotatedVariant.replace('/playlist/','/%70laylist/'),
    rotatedVariant.replace('/playlist/','/playlist/./'),
    rotatedVariant.replace('/playlist/','/private/../playlist/'),
    rotatedVariant.replace('/playlist/','/private/'),
    rotatedVariant.replace('/caxi','/other'),
    rotatedVariant+'/extra',
    ...['127.0.0.1','10.0.0.1','localhost','media.internal'].map(backend=>
      rotatedVariant.replace('a.newvegan4.space',backend)),
  ])assert.equal(root.resolve(reference,'playlist'),null,reference);
});

test('standalone Gooz playlist roots require canonical pinned addresses',()=>{
  for(const reference of [master+'?',master+'#',master+'\n',
    master.replace('/playlist/','/private/../playlist/'),
    variant.replace('/playlist/','/playlist/./')]){
    assert.equal(validGoozResourceUrl(reference,playerId,'playlist'),false,reference);
    assert.equal(goozResource(reference,playerId,'playlist'),null);
  }
});

test('Gooz script admission stays bound to the variant backend and exact published path',()=>{
  const playlist=goozResource(variant,playerId,'playlist');
  const root=goozResource(master,playerId,'playlist');
  const otherBackend=goozResource(variant.replace('a.newvegan4.space','pl.goozekhar1.space'),playerId,'playlist');
  const otherPlayer=goozResource(variant.replace('/58675/','/58676/'),'58676','playlist');
  assert.ok(playlist&&root&&otherBackend&&otherPlayer);
  assert.equal(validGoozResourceUrl(segments[0],playerId,'media'),false);
  assert.equal(goozResource(segments[0],playerId,'media'),null);
  for(const source of [root,otherBackend,otherPlayer])assert.equal(source.resolve(segments[0],'media'),null);
  const changedBackend=segments[0].replace('a.newvegan4.space','pl.goozekhar1.space');
  assert.equal(otherBackend.resolve(changedBackend,'media')?.identity,changedBackend);
  for(const kind of ['playlist','dash','flv','mpegts'] as const)assert.equal(playlist.resolve(segments[0],kind),null);
  for(const backend of ['127.0.0.1','10.0.0.1','169.254.169.254','localhost','media.internal']){
    const source=goozResource(variant.replace('a.newvegan4.space',backend),playerId,'playlist');
    assert.ok(source,'variant backend syntax alone does not authorize a media host');
    assert.equal(source.resolve(segments[0].replace('a.newvegan4.space',backend),'media'),null,backend);
  }
  for(const reference of [
    segments[0].replace('https:','http:'),
    segments[0].replace('https://','https://user@'),
    segments[0].replace('https://','https://user:password@'),
    ...[':443',':8443','.attacker.test','.'].map(suffix=>segments[0].replace('a.newvegan4.space',`a.newvegan4.space${suffix}`)),
    segments[0].replace('a.newvegan4.space','A.NEWVEGAN4.SPACE'),
    segments[0].replace('a.newvegan4.space','attacker.test'),
    ...['?','?token=sample','#','#part'].map(suffix=>segments[0]+suffix),
    ...['\n','\r','\t'].map(suffix=>segments[0]+suffix),
    segments[0].replace('NTg2NzU=','NTg2NzY='),
    segments[0].replace('NTg2NzU=','NTg2NzU%3D'),
    segments[0].replace('/scripts/','/%73cripts/'),
    segments[0].replace('/p','/%70'),
    segments[0].replace('/scripts/','/private/'),
    segments[0].replace('/scripts/','/scripts/./'),
    segments[0].replace('/scripts/','/private/../scripts/'),
    ...['segment.txt',`q${'1'.repeat(19)}_0001.txt`,`p${'1'.repeat(18)}_0001.txt`,
      `p${'1'.repeat(20)}_0001.txt`,`p${'1'.repeat(19)}_001.txt`,
      `p${'1'.repeat(19)}_00001.txt`,filenames[0].replace('.txt','.ts'),filenames[0]+'/extra']
      .map(filename=>segmentPrefix+filename),
    '/scripts/NTg2NzU=/'+filenames[0],
    '//a.newvegan4.space/scripts/NTg2NzU=/'+filenames[0],
  ])assert.equal(playlist.resolve(reference,'media'),null,reference);
});

for(const publishedVariant of [variant,rotatedVariant])test(`the stream relay serves the Gooz chain published through ${new URL(publishedVariant).hostname}`,async()=>{
  const sessionId=randomUUID();
  const candidate=CandidateSchema.parse({id:`gooz-${playerId}`,gameId:'nba-401909861',label:'Primary',
    sourceIds:['sportsurge'],observedAt:1,locator:{provider:'gooz',playerId}});
  const send=async():Promise<Reply>=>({kind:'authorized',candidate,
    session:{id:sessionId,gameId:candidate.gameId,candidateId:candidate.id,generation:0,state:'active',graceEndsAt:null}});
  const requests:string[]=[];
  const fetcher:typeof fetch=async input=>{
    const url=String(input);requests.push(url);
    const body=url===master?masterBody.replace(variant,publishedVariant):url===publishedVariant?variantBody:segments.includes(url)?ts:null;
    assert.ok(body,'only published resources may be fetched');
    return new Response(body,{headers:{'Content-Type':segments.includes(url)?'text/plain':'application/vnd.apple.mpegurl'}});
  };
  const root=goozResource(master,playerId,'playlist',fetcher);
  assert.ok(root);
  const signal=AbortSignal.timeout(5000);
  const tokens=(body:string)=>[...body.matchAll(/\/api\/stream\/media\/([a-f0-9]{48})/g)].map(match=>match[1]);
  try{
    const index=await streamIndex(candidate.gameId,sessionId,candidate.id,'0',signal,send,async()=>({root,close(){}}));
    assert.equal(index.status,200);
    const variants=tokens(await index.text());assert.equal(variants.length,1);
    const child=await streamToken(variants[0],null,signal,send);
    assert.equal(child.status,200,'the published child playlist must not return unsupported 415');
    const body=await child.text();
    assert.equal(body.includes('newvegan4.space'),false);
    const media=tokens(body);assert.equal(media.length,3);
    for(const token of media){
      const response=await streamToken(token,null,signal,send);
      assert.equal(response.status,200);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()),ts);
    }
    assert.deepEqual(requests,[master,publishedVariant,...segments]);
  }finally{revokeSession(sessionId);}
});

test('Gooz media probing checks the script body rather than its extension or HTTP success',async()=>{
  for(const [body,expected] of [
    [ts,{kind:'playable',proof:'media'}],
    ['<html>Unavailable</html>',{kind:'unavailable',reason:'invalid-media'}],
    [Buffer.from([137,80,78,71,13,10,26,10]),{kind:'unavailable',reason:'invalid-media'}],
  ] as const){
    const fetched:string[]=[];
    const root=goozResource(master,playerId,'playlist',async input=>{
      const url=String(input);fetched.push(url);
      return new Response(url===master?masterBody:url===variant?variantBody:body,
        {headers:{'Content-Type':segments.includes(url)?'text/plain':'application/vnd.apple.mpegurl'}});
    });
    assert.ok(root);
    assert.deepEqual(await probeCandidate({provider:'gooz',playerId},AbortSignal.timeout(5000),
      async()=>({root,close(){}})),expected);
    assert.deepEqual(fetched,[master,variant,segments[0]]);
  }
});
