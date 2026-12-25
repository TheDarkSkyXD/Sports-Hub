import assert from 'node:assert/strict';
import test from 'node:test';
import {createRequire} from 'node:module';
import {createHash,randomUUID} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {EventEmitter,once} from 'node:events';
import {runInThisContext} from 'node:vm';
import {PassThrough} from 'node:stream';
import {withPlaybackTrace,playbackTraceId} from '../lib/playback/provider.ts';
import {openGeneration,revokeSession} from '../lib/stream-relay.ts';
import {observedPublicPage} from '../lib/playback/providers/public-page.ts';

const require=createRequire(import.meta.url);
const {createPlaybackDiagnostics}=require('../desktop/playback-diagnostics.cjs');
const {targetTraceId}=require('../lib/playback/trace-context.cjs');
const target={sessionId:'4bb59be3-825c-43da-9c4c-b6e198bc0973',generation:2};

test('target correlation is opaque, generation-specific, and isolated across concurrent provider work',async()=>{
  const traceId=targetTraceId(target);
  assert.match(traceId,/^[a-f0-9]{64}$/);
  assert.notEqual(traceId,targetTraceId({...target,generation:3}));
  assert.equal(playbackTraceId(),undefined);
  const values=await Promise.all([2,3].map(generation=>withPlaybackTrace({...target,generation},async()=>{
    await new Promise(resolve=>setImmediate(resolve));
    return playbackTraceId();
  })));
  assert.deepEqual(values,[traceId,targetTraceId({...target,generation:3})]);
  assert.equal(playbackTraceId(),undefined);
});

test('network diagnostics keep only constructed, bounded fields and keyed opaque identifiers',()=>{
  let now=1000;
  const diagnostics=createPlaybackDiagnostics({now:()=>now});
  const operation=diagnostics.begin('capture',targetTraceId(target));
  const url='https://username:password@secret-host.example/private-token?token=secret-query#secret-fragment';
  const details={id:451,frame:{processId:98,routingId:65},url,resourceType:'xhr',statusCode:503,
    requestHeaders:{authorization:'secret-header'},responseHeaders:{'set-cookie':['secret-cookie']},
    error:'net::ERR_FAILED https://secret-url.example/token'};
  operation.network('request',details);
  now+=12;
  operation.network('redirect',{...details,redirectURL:'https://redirect-secret.example/path'});
  operation.network('response',details);
  operation.network('error',details);
  operation.selected(details);
  operation.finish({kind:'incomplete',reason:'upstream-http',url});
  const snapshot=diagnostics.snapshot();
  const trace=snapshot.traces[0];
  assert.equal(trace.traceId,targetTraceId(target));
  assert.deepEqual(trace.events.map((event:{event:string})=>event.event),['start','request','redirect','response','error','selected','finish']);
  const request=trace.events[1];
  assert.match(request.requestId,/^[a-f0-9]{64}$/);
  assert.match(request.frameId,/^[a-f0-9]{64}$/);
  assert.match(request.url.fingerprint,/^[a-f0-9]{64}$/);
  assert.notEqual(request.url.fingerprint,createHash('sha256').update(url).digest('hex'));
  assert.deepEqual(request.url,{fingerprint:request.url.fingerprint});
  assert.equal(trace.events[3].status,503);
  assert.equal(trace.events[4].error,'other');
  assert.equal(trace.events[5].selection,'selected');
  assert.equal(trace.events[6].result,'incomplete');
  assert.equal(trace.events[6].atMs,12);
  const serialized=JSON.stringify(snapshot);
  for(const secret of ['username','password','secret-host','private-token','secret-query','secret-fragment','secret-header','secret-cookie','secret-url','redirect-secret'])
    assert.ok(!serialized.includes(secret),secret);
  const independent=createPlaybackDiagnostics().begin('capture');
  independent.network('request',details);
  snapshot.traces.length=0;
  assert.equal(diagnostics.snapshot().traces.length,1);
});

test('finish is idempotent and late callbacks cannot add events after cleanup',()=>{
  const diagnostics=createPlaybackDiagnostics();
  const old=diagnostics.begin('capture',targetTraceId(target));
  old.finish(null);
  const current=diagnostics.begin('capture',targetTraceId({...target,generation:3}));
  old.network('completed',{id:1,url:'https://example.com/a',resourceType:'xhr'});
  old.selected({id:1});old.finish({kind:'decoded'});
  current.finish({kind:'incomplete',reason:'deadline'});
  assert.deepEqual(diagnostics.snapshot().traces.map((trace:{events:{result?:string}[]})=>trace.events.at(-1)?.result),['cancelled','incomplete']);
});

test('one trace links capture, isolated player, and final verifier outcome without implying decode',()=>{
  const diagnostics=createPlaybackDiagnostics();
  const traceId=targetTraceId(target);
  diagnostics.begin('capture',traceId).finish({url:'https://example.com/live.m3u8'});
  diagnostics.begin('isolated',traceId).finish({kind:'decoded'});
  diagnostics.begin('decode',traceId).finish({kind:'playable',proof:{secret:'ignored'}});
  const trace=diagnostics.snapshot().traces[0];
  assert.deepEqual(trace.events.filter((event:{event:string})=>event.event==='finish').map((event:{result:string})=>event.result),['captured','decoded','decoded']);
  assert.equal(new Set(trace.events.map((event:{operationId:string})=>event.operationId)).size,3);
  const standalone=diagnostics.begin('capture');standalone.finish({kind:'incomplete'});
  assert.equal(diagnostics.snapshot().traces.length,2);
});

test('verifier unavailable outcomes preserve their failure category and reason',()=>{
  const diagnostics=createPlaybackDiagnostics();
  diagnostics.begin('decode',targetTraceId(target)).finish({kind:'unavailable',reason:'playback'});
  const finish=diagnostics.snapshot().traces[0].events.at(-1);
  assert.equal(finish.result,'unavailable');assert.equal(finish.reason,'playback');
});

test('store caps traces and events, preserves final events through floods, and expires without timers',()=>{
  let now=0;
  const diagnostics=createPlaybackDiagnostics({now:()=>now});
  const evicted=diagnostics.begin('capture');
  for(let index=0;index<70;index++)diagnostics.begin('capture');
  assert.equal(diagnostics.snapshot().traces.length,64);
  evicted.finish({kind:'decoded'});
  assert.equal(diagnostics.snapshot().traces.length,64);
  const operation=diagnostics.begin('capture',targetTraceId(target));
  for(let index=0;index<1000;index++)operation.network('request',{id:index,url:'https://example.com/',resourceType:'xhr'});
  operation.selected({id:999});operation.finish({kind:'incomplete',reason:'upstream-http'});
  const trace=diagnostics.snapshot().traces.at(-1);
  assert.equal(trace.events.length,64);
  assert.deepEqual(trace.events.slice(-2).map((event:{event:string})=>event.event),['selected','finish']);
  trace.events.at(-1).result='secret-mutation';
  assert.equal(diagnostics.snapshot().traces.at(-1).events.at(-1).result,'incomplete');
  now=30*60_000;
  assert.deepEqual(diagnostics.snapshot(),{traces:[]});
  operation.network('error',{error:'net::ERR_FAILED'});
  assert.deepEqual(diagnostics.snapshot(),{traces:[]});
});

test('request floods retain selected decisions, network errors, and prior phase outcomes within the event cap',()=>{
  const diagnostics=createPlaybackDiagnostics(),traceId=targetTraceId(target);
  const capture=diagnostics.begin('capture',traceId);
  capture.selected({id:1});capture.network('error',{id:1,error:'net::ERR_TIMED_OUT'});capture.finish({kind:'incomplete'});
  const replay=diagnostics.begin('replay',traceId);
  for(let index=0;index<1000;index++)replay.network('request',{id:index,url:'https://example.com/segment',resourceType:'media'});
  replay.finish({kind:'completed',statusCode:200});
  const events=diagnostics.snapshot().traces[0].events;
  assert.equal(events.length,64);
  assert.equal(events.filter((event:{event:string})=>event.event==='selected').length,1);
  assert.equal(events.filter((event:{event:string})=>event.event==='error').length,1);
  assert.deepEqual(events.filter((event:{event:string})=>event.event==='finish').map((event:{result:string})=>event.result),['incomplete','completed']);
});

test('invalid inputs cannot create unbounded or arbitrary diagnostic values',()=>{
  let now=100;
  const diagnostics=createPlaybackDiagnostics({now:()=>now});
  const operation=diagnostics.begin('capture','secret-invalid-trace');
  now=Infinity;
  operation.network('response',{id:'secret-id',frame:{processId:'secret-frame'},url:'javascript:secret-url',
    resourceType:'secret-type',statusCode:Infinity,error:'secret-error'});
  operation.finish({kind:'secret-outcome',reason:'secret-reason'});
  const snapshot=diagnostics.snapshot();
  assert.match(snapshot.traces[0].traceId,/^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(snapshot).includes('secret'));
  assert.ok(snapshot.traces[0].events.every((event:{atMs:number})=>Number.isSafeInteger(event.atMs)&&event.atMs>=0));
});

const drain=async()=>{for(let turn=0;turn<20;turn++)await Promise.resolve();};

function observerHarness(){
  const file=new URL('../desktop/sportsurge-observer.cjs',import.meta.url),localRequire=createRequire(file);
  const diagnostics=createPlaybackDiagnostics();
  const hooks=new Map<string,(details:object,callback?:(value:unknown)=>void)=>void>();
  const windows:Window[]=[];
  const media='https://media.example/private-manifest.m3u8?token=secret-network';
  const main={url:'https://player.example/watch',processId:100,routingId:1,framesInSubtree:[] as object[],
    isDestroyed:()=>false,executeJavaScript:async()=>({kind:'frame',url:child.url})};
  const child={url:'https://embed.st/embed/basketball/game/1',processId:100,routingId:2,parent:main,
    isDestroyed:()=>false,executeJavaScript:async()=>({kind:'media',sources:[media]})};
  const ad={...child,url:'https://unrelated.example/ad',routingId:3};
  main.framesInSubtree=[main,child,ad];
  class Window extends EventEmitter{
    destroyed=false;
    webContents=Object.assign(new EventEmitter(),{id:windows.length+100,mainFrame:main,
      setWebRTCIPHandlingPolicy(){},setAudioMuted(){},setWindowOpenHandler(){}});
    constructor(){super();windows.push(this);}
    isDestroyed(){return this.destroyed;}
    destroy(){this.destroyed=true;this.emit('closed');}
    async loadURL(){}
  }
  const sourceSession={setPermissionRequestHandler(){},setPermissionCheckHandler(){},on(){},
    webRequest:Object.fromEntries(['onBeforeRequest','onBeforeSendHeaders','onHeadersReceived','onBeforeRedirect','onCompleted','onErrorOccurred']
      .map(name=>[name,(handler:(details:object,callback?:(value:unknown)=>void)=>void)=>{assert.equal(hooks.has(name),false);hooks.set(name,handler);}]))};
  const createSlot=runInThisContext(`(function(require,module,setTimeout,clearTimeout,setInterval,clearInterval){${readFileSync(file,'utf8')};return createObserverSlot;})`)(
    (id:string)=>id==='electron'?{BrowserWindow:Window,session:{fromPartition:()=>sourceSession}}:localRequire(id),
    {exports:{}},()=>0,()=>{},()=>0,()=>{},
  );
  const slot=createSlot(0,undefined,diagnostics);
  function emit(name:string,details:object){
    const hook=hooks.get(name);assert.ok(hook);
    let decision:unknown;hook(details,value=>{decision=value;});return decision;
  }
  function request(id:number,frame=child,webContentsId=windows.at(-1)?.webContents.id){
    const details={id,frame,webContentsId,url:media,resourceType:'xhr'};
    assert.deepEqual(emit('onBeforeRequest',details),{cancel:false});
    emit('onBeforeSendHeaders',{...details,requestHeaders:{referer:frame.url,'user-agent':'Fixture'}});
    return details;
  }
  return {slot,diagnostics,main,child,ad,media,windows,emit,request};
}

test('existing capture listeners keep selected ownership, ignore blocked ads, and retain response owners through completion',async()=>{
  const h=observerHarness(),traceId=targetTraceId(target);
  const operation=h.slot.observe(h.main.url,'probe',undefined,undefined,traceId);assert.ok(operation);
  assert.deepEqual(h.emit('onBeforeRequest',{id:1,url:'https://embed.st/ad.html',resourceType:'subFrame'}),{cancel:true});
  const unrelated=h.request(2,h.ad);
  h.emit('onHeadersReceived',{...unrelated,statusCode:200,responseHeaders:{'content-type':['application/vnd.apple.mpegurl']}});
  await drain();
  assert.equal(h.diagnostics.snapshot().traces[0].events.some((event:{event:string})=>event.event==='selected'),false);
  const details=h.request(3);
  h.emit('onBeforeRedirect',{...details,statusCode:302,redirectURL:h.media});
  h.emit('onHeadersReceived',{...details,statusCode:503,responseHeaders:{'content-type':['application/vnd.apple.mpegurl']}});
  h.emit('onCompleted',{...details,statusCode:503});
  await drain();
  assert.deepEqual(await operation.promise,{kind:'incomplete',phase:'capture',reason:'upstream-http',retryAfterMs:30000});
  const events=h.diagnostics.snapshot().traces[0].events;
  assert.deepEqual(events.slice(-5).map((event:{event:string})=>event.event),['redirect','response','completed','selected','finish']);
  const selected=events.find((event:{event:string})=>event.event==='selected');
  assert.equal(selected.requestId,events.findLast((event:{event:string})=>event.event==='request').requestId);
  assert.ok(events.every((event:{result?:string})=>event.result!=='decoded'));
  assert.ok(!JSON.stringify(events).includes('secret-network'));
});

test('late capture callbacks and stale window requests cannot contaminate a replacement operation',async()=>{
  const h=observerHarness();
  const first=h.slot.observe(h.main.url,'probe',undefined,undefined,targetTraceId(target));assert.ok(first);
  const previous=h.request(1);first.cancel();assert.equal(await first.promise,null);
  const second=h.slot.observe(h.main.url,'probe',undefined,undefined,targetTraceId({...target,generation:3}));assert.ok(second);
  h.emit('onCompleted',previous);h.emit('onErrorOccurred',{...previous,error:'net::ERR_FAILED'});
  const stale=h.request(2,h.child,previous.webContentsId);
  h.emit('onHeadersReceived',{...stale,statusCode:503});
  h.emit('onErrorOccurred',{...stale,error:'net::ERR_FAILED'});
  const current=h.request(3);
  h.emit('onErrorOccurred',{...current,error:'net::ERR_CONNECTION_RESET'});
  second.cancel();
  const events=h.diagnostics.snapshot().traces[1].events;
  assert.deepEqual(events.map((event:{event:string})=>event.event),['start','request','error','finish']);
  assert.equal(events[2].error,'connection');
});

for (const verification of [false, true]) test(`openGeneration forwards the ${verification ? 'video' : 'media-only'} check to the observer`,async context=>{
  const oldOrigin=process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN,oldToken=process.env.SUNDAY_ROOM_CONTROL_TOKEN;
  process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN='http://127.0.0.1:12345';
  process.env.SUNDAY_ROOM_CONTROL_TOKEN='fixture-control';
  const requests:object[]=[];
  context.mock.method(globalThis,'fetch',async(_url:unknown,options:RequestInit)=>{
    requests.push(JSON.parse(String(options.body)));
    return Response.json({kind:'incomplete',phase:'capture',reason:'deadline',retryAfterMs:30000},{status:503});
  });
  const grant={...target,sessionId:randomUUID(),candidateId:'selected',gameId:'game',...(verification?{purpose:'verification' as const}:{})};
  try{
    await assert.rejects(openGeneration(grant,{provider:'gooz',playerId:'57069'},new AbortController().signal,
      async(_locator,signal,purpose)=>{
        const value=await observedPublicPage(new URL('https://player.example/watch'),signal,purpose??'playback');
        assert.ok(value);return value;
      },'probe'),{name:'ProviderDeferredError',reason:'deadline'});
    assert.deepEqual(requests,[{url:'https://player.example/watch',purpose:verification?'verification':'probe',traceId:targetTraceId(grant)}]);
  }finally{
    revokeSession(grant.sessionId);
    if(oldOrigin===undefined)delete process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN;else process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=oldOrigin;
    if(oldToken===undefined)delete process.env.SUNDAY_ROOM_CONTROL_TOKEN;else process.env.SUNDAY_ROOM_CONTROL_TOKEN=oldToken;
  }
});

test('verifier records its real result and returns the unchanged playable or unavailable outcome',async()=>{
  const file=new URL('../desktop/playback-verifier.cjs',import.meta.url),localRequire=createRequire(file);
  const diagnostics=createPlaybackDiagnostics();
  const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:3000,mediaAdvanceMs:3000,presentedFrames:4};
  let outcome:object={kind:'playable',proof};
  class Window{
    destroyed=false;url='';
    webContents={setAudioMuted(){},setWindowOpenHandler(){},on(){},getURL:()=>this.url,
      executeJavaScript:async(script:string)=>script.startsWith('typeof')?true:outcome};
    isDestroyed(){return this.destroyed;}
    destroy(){this.destroyed=true;}
    async loadURL(url:string){this.url=url;}
  }
  const {createPlaybackVerifier}=runInThisContext(`(function(require,module,__dirname){${readFileSync(file,'utf8')};return module.exports;})`)(
    (id:string)=>id==='electron'?{BrowserWindow:Window}:localRequire(id),{exports:{}},new URL('../desktop',import.meta.url).pathname,
  );
  const verifier=createPlaybackVerifier({diagnostics});verifier.configure('http://127.0.0.1:12345');
  try{
    for(const value of [{kind:'playable',proof},{kind:'unavailable',reason:'playback'}]){
      outcome=value;
      const operation=verifier.verify(target,new AbortController().signal);assert.ok(operation);
      assert.equal(await operation.result,value);
    }
    const finishes=diagnostics.snapshot().traces[0].events.filter((event:{event:string})=>event.event==='finish');
    assert.deepEqual(finishes.map((event:{result:string})=>event.result),['decoded','unavailable']);
    assert.equal(finishes[1].reason,'playback');
  }finally{verifier.stop();}
});

async function replayHarness(diagnostics=createPlaybackDiagnostics()){
  const file=new URL('../desktop/observed-media.cjs',import.meta.url),localRequire=createRequire(file);
  const requests:Request[]=[];
  class Request extends EventEmitter{
    aborted=false;
    setHeader(){}
    end(){}
    abort(){if(!this.aborted){this.aborted=true;this.emit('abort');}}
  }
  const {createObservedMedia}=runInThisContext(`(function(require,module){${readFileSync(file,'utf8')};return module.exports;})`)(
    (id:string)=>id==='./source-network.cjs'?{...localRequire(id),createPinnedProxy:()=>({credentials:{},async start(){},stop(){}})}:localRequire(id),{exports:{}},
  );
  const media=createObservedMedia({diagnostics,validateUrl:(value:string)=>{try{return new URL(value);}catch{return null;}},
    network:{request(){const request=new Request();requests.push(request);return request;}},
    sessions:{fromPartition:()=>({setPermissionRequestHandler(){},setPermissionCheckHandler(){},webRequest:{onBeforeRequest(){}},
      async closeAllConnections(){},async clearAuthCache(){},async clearStorageData(){}})}});
  const traceId=targetTraceId(target);
  if(!diagnostics.snapshot().traces.length)diagnostics.begin('capture',traceId).finish({url:'https://media.example/manifest.m3u8'});
  const capability=await media.register({url:'https://media.example/manifest.m3u8',userAgent:'Fixture'},traceId);
  const output=()=>Object.assign(new EventEmitter(),{headersSent:false,status:0,bytes:0,ended:false,destroyed:false,
    writeHead(status:number){this.status=status;this.headersSent=true;},write(bytes:Buffer){this.bytes+=bytes.length;return true;},
    end(){this.ended=true;this.emit('finish');},destroy(){this.destroyed=true;}});
  function read(){const response=output();media.read(capability,'https://media.example/segment.ts?secret=token',undefined,response);return response;}
  function incoming(statusCode:number,type='video/mp2t'){
    const stream=Object.assign(new PassThrough(),{statusCode,headers:{'content-type':type}});
    requests.at(-1)?.emit('response',stream);return stream;
  }
  return {media,diagnostics,requests,traceId,capability,read,incoming};
}

test('successful replay reads preserve capture ownership and the next failing request within the event cap',async()=>{
  const capture=observerHarness();
  const operation=capture.slot.observe(capture.main.url,'probe',undefined,undefined,targetTraceId(target));assert.ok(operation);
  const details=capture.request(1);
  capture.emit('onHeadersReceived',{...details,statusCode:200,responseHeaders:{'content-type':['application/vnd.apple.mpegurl']}});
  await drain();
  assert.equal((await operation.promise).url,capture.media);
  const replay=await replayHarness(capture.diagnostics);
  try{
    for(let index=0;index<70;index++){
      const response=replay.read();replay.incoming(200).end(Buffer.alloc(188));
      await new Promise(resolve=>setImmediate(resolve));assert.equal(response.status,200);
    }
    const failed=replay.read();replay.requests.at(-1)?.emit('error',new Error('net::ERR_CONNECTION_RESET'));
    assert.equal(failed.status,502);
    const events=replay.diagnostics.snapshot().traces[0].events;
    assert.ok(events.length<=64);
    assert.ok(events.some((event:{event:string;phase:string})=>event.phase==='capture'&&event.event==='selected'));
    assert.ok(events.some((event:{result?:string})=>event.result==='captured'));
    const error=events.findLast((event:{event:string})=>event.event==='error');assert.ok(error);
    assert.ok(events.some((event:{event:string;requestId?:string})=>event.event==='request'&&event.requestId===error.requestId));
    assert.equal(events.at(-1).result,'failed');
  }finally{replay.media.stop();capture.slot.stop();}
});

test('preempting an observer probe records deferred without changing its producer result',async()=>{
  const h=observerHarness();
  const operation=h.slot.observe(h.main.url,'probe',undefined,undefined,targetTraceId(target));assert.ok(operation);
  try{
    assert.equal(h.slot.preemptProbe(),true);
    assert.deepEqual(await operation.promise,{deferred:true});
    assert.equal(h.diagnostics.snapshot().traces[0].events.at(-1).result,'deferred');
  }finally{h.slot.stop();}
});

test('captured-media replay preserves upstream HTTP and connection failures in the capture trace',async()=>{
  const h=await replayHarness();
  try{
    const http=h.read();h.incoming(503).end(Buffer.from('Unavailable'));await new Promise(resolve=>setImmediate(resolve));
    assert.equal(http.status,503);assert.equal(http.ended,true);
    const connection=h.read();h.requests.at(-1)?.emit('error',new Error('net::ERR_CONNECTION_RESET'));
    assert.equal(connection.status,502);assert.equal(connection.ended,true);
    const trace=h.diagnostics.snapshot().traces[0];
    assert.equal(h.diagnostics.snapshot().traces.length,1);
    const replay=trace.events.filter((event:{phase:string})=>event.phase==='replay');
    assert.deepEqual(replay.map((event:{event:string})=>event.event),['start','request','response','completed','finish','start','request','error','finish']);
    assert.equal(replay[2].status,503);
    assert.equal(replay[4].result,'failed');assert.equal(replay[4].reason,'upstream-http');assert.equal(replay[4].status,503);
    assert.equal(replay[7].error,'connection');assert.equal(replay[8].status,502);assert.equal(replay[8].reason,'upstream');
    assert.ok(!JSON.stringify(trace).includes('secret'));
  }finally{h.media.stop();}
});

test('wrapped replay conversion failures and cleanup retain their own terminal states without video proof',async()=>{
  const h=await replayHarness();
  try{
    const invalid=h.read();
    const finished=once(invalid,'finish',{signal:AbortSignal.timeout(5000)});
    h.incoming(200,'image/png').end(Buffer.from([137,80,78,71,13,10,26,10]));
    await finished;
    assert.equal(invalid.status,422);
    const cancelled=h.read();h.media.close(h.capability);
    assert.equal(h.requests.at(-1)?.aborted,true);assert.equal(cancelled.status,502);
    const before=JSON.stringify(h.diagnostics.snapshot());
    h.requests.at(-1)?.emit('error',new Error('https://secret.example/late'));
    assert.equal(JSON.stringify(h.diagnostics.snapshot()),before);
    const finishes=h.diagnostics.snapshot().traces[0].events.filter((event:{event:string;phase:string})=>event.event==='finish'&&event.phase==='replay');
    assert.deepEqual(finishes.map((event:{result:string})=>event.result),['conversion-failed','cancelled']);
    assert.equal(finishes[0].status,422);
    assert.ok(finishes.every((event:{result:string})=>event.result!=='decoded'));
  }finally{h.media.stop();}
});
