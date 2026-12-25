import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import * as checker from '../lib/playback/probe.ts';

test('production preparation keeps successful resources, preserves failures, and awaits cancelled cleanup',async t=>{
  assert.ok('configuredPrepareCandidate' in checker);
  assert.equal(typeof checker.configuredPrepareCandidate,'function');
  assert.ok('configuredReleaseVerification' in checker);
  assert.equal(typeof checker.configuredReleaseVerification,'function');
  const target={sessionId:'00000000-0000-4000-8000-000000000001',gameId:'nfl-1',candidateId:'one',generation:0};
  const requests:string[]=[];
  let mode:'ready'|'deferred'|'invalid'|'held'='ready';
  const entered=Promise.withResolvers<void>(),cleanupStarted=Promise.withResolvers<void>(),cleanup=Promise.withResolvers<void>();
  const server=createServer(async(request,response)=>{
    const url=new URL(request.url??'','http://localhost');
    requests.push(`${request.method} ${url.pathname}`);
    if(url.pathname==='/api/internal/revoke-verification'){
      assert.equal(request.headers['x-sunday-control-token'],'fixture');
      if(mode==='held'){cleanupStarted.resolve();await cleanup.promise;}
      response.writeHead(204);response.end();return;
    }
    assert.equal(url.pathname,'/api/stream/nfl-1/presentation');
    assert.equal(url.searchParams.get('intent'),'prepare');
    assert.equal(url.searchParams.get('session'),target.sessionId);
    assert.equal(url.searchParams.get('candidate'),'one');
    assert.equal(url.searchParams.get('generation'),'0');
    response.setHeader('Content-Type','application/json');
    if(mode==='held'){entered.resolve();return;}
    if(mode==='deferred')response.writeHead(503);
    response.end(JSON.stringify(mode==='deferred'?{outcome:{kind:'deferred',reason:'upstream',phase:'ownership',retryAfterMs:45000}}:
      mode==='invalid'?{kind:'playable'}:{kind:'prepared'}));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  for(const [key,value] of Object.entries({SUNDAY_ROOM_APP_ORIGIN:`http://127.0.0.1:${address.port}`,SUNDAY_ROOM_CONTROL_TOKEN:'fixture'})){
    const old=process.env[key];process.env[key]=value;
    t.after(()=>{if(old===undefined)delete process.env[key];else process.env[key]=old;});
  }
  try{
    const prepare=checker.configuredPrepareCandidate,release=checker.configuredReleaseVerification;
    assert.deepEqual(await prepare(candidateLocator(),new AbortController().signal,()=>{},target),{kind:'prepared'});
    assert.equal(requests.length,1,'successful preparation remains retained for decoding');
    await release(target);assert.equal(requests.length,2);
    mode='deferred';
    assert.deepEqual(await prepare(candidateLocator(),new AbortController().signal,()=>{},target),
      {kind:'deferred',reason:'upstream',phase:'ownership',retryAfterMs:45000});
    assert.equal(requests.at(-1),'POST /api/internal/revoke-verification');
    mode='invalid';
    assert.deepEqual(await prepare(candidateLocator(),new AbortController().signal,()=>{},target),
      {kind:'deferred',reason:'unverified',phase:'resolution',retryAfterMs:30000});
    mode='held';const controller=new AbortController();let settled=false;
    const pending=prepare(candidateLocator(),controller.signal,()=>{},target).then(result=>{settled=true;return result;});
    await entered.promise;controller.abort();await cleanupStarted.promise;
    await new Promise<void>(resolve=>setImmediate(resolve));
    assert.equal(settled,false,'cancelled preparation still owns resources until revoke responds');
    cleanup.resolve();
    assert.deepEqual(await pending,{kind:'deferred',reason:'cancelled',phase:'resolution',retryAfterMs:30000});
  }finally{
    cleanup.resolve();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

function candidateLocator(){return {provider:'gooz' as const,playerId:'57069'};}
