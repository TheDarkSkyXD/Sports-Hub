import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { CandidateSchema, MediaCheckResultSchema, type Reply } from '../lib/football/shared.ts';
import { ProviderDeferredError, ProviderHttpError, type ProviderResource, type ProviderReadResult, type ResourceKind } from '../lib/playback/provider.ts';
import { streamIndex, streamPresentation, streamToken } from '../lib/stream-server.ts';
import { revokeSession } from '../lib/stream-relay.ts';

const media = (file: string) => readFileSync(new URL('../.storybook/public/media/' + file, import.meta.url));
const candidate = CandidateSchema.parse({id:'one',gameId:'nfl-1',label:'One',sourceIds:['gooz'],observedAt:1,
  locator:{provider:'gooz',playerId:'57069'}});
const player = {url:'https://gooz.aapmains.net/new-stream-embed/57069',referer:'https://gooz.aapmains.net/new-stream-embed/57069'};

function payload(data: Buffer | string): ProviderReadResult {
  return {status:200,body:new Response(data).body,contentType:typeof data === 'string' ? 'application/vnd.apple.mpegurl' : 'video/mp4',
    contentLength:String(Buffer.byteLength(data))};
}

function attempt(t: TestContext, root: ProviderResource, fallback = false) {
  const target = {sessionId:randomUUID(),gameId:candidate.gameId,candidateId:candidate.id,generation:0 as const};
  const send = async (): Promise<Reply> => ({kind:'verification-authorized',candidate,target,deadline:Date.now()+60_000});
  const input = {...target,generation:'0',signal:new AbortController().signal};
  const opener = async () => ({root,player:fallback ? player : undefined,close(){}});
  const capability = randomUUID();
  const offer = async () => ({capability,close(){}});
  const open = (intent:'primary'|'prepare',signal=input.signal) => streamPresentation({...input,intent,signal},{send,opener,offer});
  const index = () => streamIndex(target.gameId,target.sessionId,target.candidateId,'0',input.signal,send,opener);
  const read = (token:string,range:string|null=null) => streamToken(token,range,input.signal,send);
  const revoke = () => revokeSession(target.sessionId);
  t.after(revoke);
  return {open,index,read,revoke,capability};
}

test('the first progressive response reaches the verifier byte for byte and is never reused twice', async t => {
  const bytes = media('sample.mp4');
  const reads: (string|undefined)[] = [];
  const trial = attempt(t,{kind:'media',identity:'direct',resolve:()=>null,
    async read({range}) {reads.push(range);return payload(bytes);}});
  const [a,b] = await Promise.all([trial.open('prepare'),trial.open('prepare')]);
  const report = await a.json();
  assert.equal(report.kind,'prepared');
  assert.equal(report.screen?.status,'motion');
  assert.equal('proof' in report,false);
  assert.deepEqual(await b.json(),report);
  assert.ok(report.screen.bytes < bytes.length);
  const presentation = await (await trial.open('primary')).json();
  assert.equal(presentation.kind,'progressive');
  const token = presentation.url.split('/').at(-1);
  assert.deepEqual(Buffer.from(await (await trial.read(token,'bytes=0-')).arrayBuffer()),bytes);
  assert.equal(reads.length,1);
  await (await trial.read(token,'bytes=0-')).body?.cancel();
  assert.equal(reads.length,2);
});

test('HLS screening and playback share the selected low-bandwidth rendition, init and byte range once',async t=>{
  const init=media('init-stream0.m4s'),fragment=media('chunk-stream0-00004.m4s');
  const master='#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720\nhigh\n#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=320x180\nlow\n';
  const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="init"\n#EXTINF:2,\n#EXT-X-BYTERANGE:'+fragment.length+'@100\nclip\n';
  const calls:string[]=[];
  const range='bytes=100-'+(99+fragment.length);
  const resource=(key:string,kind:ResourceKind):ProviderResource=>({
    identity:key,kind,resolve:(ref,kind)=>resource(ref,kind),
    async read(input){
      calls.push(key);
      if(key==='clip'){
        assert.equal(input.range,range);
        return {...payload(fragment),status:206,contentRange:'bytes 100-'+(99+fragment.length)+'/*'};
      }
      if(key==='init')return payload(init);
      return payload(key==='root'?master:playlist);
    },
  });
  const trial=attempt(t,resource('root','playlist'));
  const report=await (await trial.open('prepare')).json();
  assert.equal(report.screen?.status,'motion');
  assert.deepEqual(calls.slice().sort(),['clip','init','low','root']);
  const tokens=(body:string)=>[...body.matchAll(/media\/([a-f0-9]{48})/g)].map(m=>m[1]);
  const choices=tokens(await (await trial.index()).text());
  const parts=tokens(await (await trial.read(choices[1])).text());
  assert.deepEqual(Buffer.from(await (await trial.read(parts[0])).arrayBuffer()),init);
  assert.deepEqual(Buffer.from(await (await trial.read(parts[1],range)).arrayBuffer()),fragment);
  assert.equal(calls.length,4);
  await (await trial.index()).text();
  assert.equal(calls.filter(c=>c==='root').length,2);
});

test('a bad response defers temporarily or goes straight to an available isolated player',async t=>{
  const root:ProviderResource={identity:'offline',kind:'media',resolve:()=>null,async read(){return payload('<html>Not live</html>');}};
  const direct=attempt(t,root);
  const reply=await direct.open('prepare');
  assert.equal(reply.status,503);
  const outcome=MediaCheckResultSchema.parse((await reply.json()).outcome);
  assert.equal(outcome.kind,'deferred');
  assert.equal(outcome.timings?.screen?.status,'invalid');
  const fallback=attempt(t,root,true);
  const report=await (await fallback.open('prepare')).json();
  assert.equal(report.kind,'prepared');
  assert.equal(report.screen.status,'invalid');
  assert.deepEqual(await (await fallback.open('primary')).json(),{kind:'isolated-embed',capability:fallback.capability});
});

test('two distinct empty segments defer a shared channel without suppressing a separate player', async t => {
  const video = media('sample.mpegts');
  const tables = video.subarray(188, 3 * 188);
  const run = (same: boolean, latest: Buffer, next = 'new.ts') => {
    const reads:string[] = [];
    const root: ProviderResource = {
      kind:'playlist', identity:'live', playerUsesSameStream:same,
      async read() {return payload('#EXTM3U\n#EXTINF:2,\nold.ts\n#EXTINF:2,\n' + next + '\n');},
      resolve(uri) {
        return {kind:'media', identity:uri, resolve:()=>null,
          async read() {reads.push(uri); return payload(uri==='old.ts' ? tables : latest);}};
      },
    };
    return {...attempt(t, root, true), reads};
  };
  const empty = run(true, tables);
  const reply = await empty.open('prepare');
  assert.equal(reply.status, 503);
  assert.equal(MediaCheckResultSchema.parse((await reply.json()).outcome).kind, 'deferred');
  assert.deepEqual(empty.reads, ['old.ts', 'new.ts']);
  const recovered = run(true, video);
  assert.equal((await (await recovered.open('prepare')).json()).screen?.status, 'motion');
  assert.equal((await (await recovered.open('primary')).json()).kind, 'hls');
  for (const trial of [run(false, tables), run(true, tables, 'old.ts')]) {
    assert.equal((await trial.open('prepare')).status, 200);
    assert.equal((await (await trial.open('primary')).json()).kind, 'isolated-embed');
    assert.deepEqual(trial.reads, ['old.ts']);
  }
});

test('a missing direct playlist selects the published player without retrying the missing media', async t => {
  let reads = 0;
  const trial = attempt(t, {kind:'playlist',identity:'gone',resolve:()=>null,
    async read() { reads++; throw new ProviderHttpError(404); }}, true);
  assert.equal((await (await trial.open('prepare')).json()).kind, 'prepared');
  assert.deepEqual(await (await trial.open('primary')).json(), {kind:'isolated-embed',capability:trial.capability});
  assert.equal(reads, 1);
});

test('an unsupported playlist stays eligible for Electron and its key is never fetched by the screen',async t=>{
  const calls:string[]=[];
  const trial=attempt(t,{kind:'playlist',identity:'protected',async read(){
    return payload('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="key"\n#EXTINF:2,\nclip\n');
  },resolve(ref){calls.push(ref);return null;}});
  assert.equal((await (await trial.open('prepare')).json()).kind,'prepared');
  assert.equal((await (await trial.open('primary')).json()).kind,'hls');
  assert.deepEqual(calls,[]);
});

test('revocation cancels the original transport and rejects the pending sample',async t=>{
  const started=Promise.withResolvers<void>();
  const trial=attempt(t,{identity:'pending',kind:'media',resolve:()=>null,read({signal}){
    started.resolve();
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});
  const pending=trial.open('prepare');
  const first=await Promise.race([started.promise.then(()=>true),pending.then(()=>false)]);
  assert.equal(first,true);
  trial.revoke();
  const response=await pending;
  assert.equal(response.status,503);
  assert.equal((await response.json()).outcome.reason,'cancelled');
});

test('one canceled preparation cannot stop the same check for another caller',async t=>{
  const started=Promise.withResolvers<AbortSignal>();
  const response=Promise.withResolvers<ProviderReadResult>();
  let reads=0;
  const trial=attempt(t,{identity:'shared',kind:'media',resolve:()=>null,read({signal}){
    reads++;
    started.resolve(signal);
    return response.promise;
  }});
  const request=new AbortController();
  const first=trial.open('prepare',request.signal);
  const signal=await started.promise;
  const second=trial.open('prepare');
  await new Promise<void>(resolve=>setImmediate(resolve));
  request.abort();
  await assert.rejects(first,{name:'AbortError'});
  response.resolve(payload(media('sample.mp4')));
  assert.equal(signal.aborted,false);
  const report=await (await second).json();
  assert.equal(report.screen?.status,'motion');
  assert.equal(reads,1);
});

test('a full progressive response also serves an initial player request without a Range header',async t=>{
  const bytes=media('sample.mp4');
  let reads=0;
  const trial=attempt(t,{identity:'full',kind:'media',resolve:()=>null,async read(){reads++;return payload(bytes);}});
  assert.equal((await (await trial.open('prepare')).json()).screen?.status,'motion');
  const presentation=await (await trial.open('primary')).json();
  const token=presentation.url.split('/').at(-1);
  assert.deepEqual(Buffer.from(await (await trial.read(token)).arrayBuffer()),bytes);
  assert.equal(reads,1);
});

test('a finite HLS part can finish its first video frames after the continuous-stream cutoff', async t => {
  const bytes = media('sample.mpegts');
  const part: ProviderResource = {
    kind:'media', identity:'part', resolve:()=>null,
    async read() {
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(bytes.subarray(0, 3 * 188));
          await new Promise(resolve => setTimeout(resolve, 240));
          controller.enqueue(bytes.subarray(3 * 188));
          controller.close();
        },
      });
      return {status:200, contentType:'video/mp2t', contentLength:String(bytes.length), body};
    },
  };
  const trial = attempt(t, {kind:'playlist', identity:'live', resolve:()=>part,
    async read() {return payload('#EXTM3U\n#EXTINF:4,\npart.ts\n');}});
  const report = await (await trial.open('prepare')).json();
  assert.equal(report.screen?.status, 'motion');
  assert.ok(report.screen.bytes <= 256 * 1024);
});

test('a live response that stays open can be screened and handed off before it fills the buffer',async t=>{
  let reads=0;
  const first=media('sample.mpegts').subarray(0,96*1024);
  const trial=attempt(t,{kind:'mpegts',identity:'open',resolve:()=>null,async read(){
    reads++;
    return {status:200,contentType:'video/mp2t',body:new ReadableStream({start(c){c.enqueue(first);}})};
  }});
  const request=new AbortController();
  const report=await (await trial.open('prepare',request.signal)).json();
  request.abort();
  assert.equal(report.screen?.status,'motion');
  assert.equal(report.screen.bytes,first.length);
  const presentation=await (await trial.open('primary')).json();
  const reader=(await trial.read(presentation.url.split('/').at(-1))).body!.getReader();
  assert.deepEqual(Buffer.from((await reader.read()).value!),first);
  await reader.cancel();
  assert.equal(reads,1);
});

test('init and media in one HLS object can be replayed in either order without fetching the wrong range',async t=>{
  const init=media('init-stream0.m4s'),clip=media('chunk-stream0-00004.m4s');
  const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MAP:URI="video",BYTERANGE="'+init.length+'@0"\n#EXTINF:2,\n#EXT-X-BYTERANGE:'+clip.length+'@'+init.length+'\nvideo\n';
  const initRange='bytes=0-'+(init.length-1),mediaRange='bytes='+init.length+'-'+(init.length+clip.length-1);
  const calls:string[]=[];
  const trial=attempt(t,{identity:'root',kind:'playlist',async read(){return payload(playlist);},
    resolve:(ref,kind)=>({identity:ref,kind,resolve:()=>null,async read({range}){
      calls.push(range!);
      const bytes=range===initRange?init:clip;
      return {...payload(bytes),status:206,contentRange:range!.replace('=',' ')+'/*'};
    }})});
  assert.equal((await (await trial.open('prepare')).json()).screen?.status,'motion');
  const tokens=[...(await (await trial.index()).text()).matchAll(/media\/([a-f0-9]{48})/g)].map(m=>m[1]);
  assert.deepEqual(Buffer.from(await (await trial.read(tokens[1],mediaRange)).arrayBuffer()),clip);
  assert.deepEqual(Buffer.from(await (await trial.read(tokens[0],initRange)).arrayBuffer()),init);
  assert.deepEqual(calls,[initRange,mediaRange]);
});

test('an incorrect Content-Range sharing the requested prefix is neither scored nor handed to playback',async t=>{
  const clip=media('sample.mpegts').subarray(0,65536);
  const playlist='#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\n#EXT-X-BYTERANGE:65536@100\nclip\n';
  let reads=0;
  const trial=attempt(t,{identity:'root',kind:'playlist',async read(){return payload(playlist);},
    resolve:(ref,kind)=>({identity:ref,kind,resolve:()=>null,async read(){
      reads++;
      return {...payload(clip),status:206,contentRange:reads===1?'bytes 100-656350/*':'bytes 100-65635/*'};
    }})});
  const report=await (await trial.open('prepare')).json();
  assert.equal(report.kind,'prepared');
  assert.equal(report.screen,undefined);
  const token=(await (await trial.index()).text()).match(/media\/([a-f0-9]{48})/)![1];
  const response=await trial.read(token,'bytes=100-65635');
  assert.equal(response.headers.get('content-range'),'bytes 100-65635/*');
  await response.body?.cancel();
  assert.equal(reads,2);
});

test('an abandoned verification deadline cannot expire the next attempt',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const started=Promise.withResolvers<AbortSignal>();
  let reads=0;
  const trial=attempt(t,{identity:'pending',kind:'media',resolve:()=>null,async read({signal}){
    if(++reads>1)return payload(media('sample.mp4'));
    started.resolve(signal);
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  }});
  const request=new AbortController();
  const pending=trial.open('prepare',request.signal);
  const transport=await started.promise;
  request.abort();
  await assert.rejects(pending,{name:'AbortError'});
  assert.equal(transport.aborted,true);
  t.mock.timers.tick(1000);
  const retry=await (await trial.open('prepare')).json();
  assert.equal(retry.screen?.status,'motion');
  assert.equal(reads,2);
  t.mock.timers.tick(59_500);
  assert.equal((await (await trial.open('primary')).json()).kind,'progressive');
});

test('an optional variant that declines the probe leaves the rest of the master available',async t=>{
  const root:ProviderResource={identity:'multi',kind:'playlist',async read(){
    return payload('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nhigh\n#EXT-X-STREAM-INF:BANDWIDTH=100000\nlow\n');
  },resolve:(key,kind)=>({identity:key,kind,resolve:()=>null,async read(){throw new ProviderDeferredError(30000,'replay');}})};
  const trial=attempt(t,root);
  assert.equal((await (await trial.open('prepare')).json()).kind,'prepared');
  assert.equal((await (await trial.open('primary')).json()).kind,'hls');
  assert.match(await (await trial.index()).text(),/BANDWIDTH=1000000/);
});
