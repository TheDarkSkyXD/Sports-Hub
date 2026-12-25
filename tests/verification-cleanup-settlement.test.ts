import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {test} from 'node:test';
import {configuredProbeCandidate,configuredReleaseVerification} from '../lib/playback/probe.ts';
import {revokeVerificationTarget} from '../lib/stream-server.ts';

for(const operation of ['probe','revoke'] as const)test(`${operation} waits for verification cleanup to settle`,async t=>{
  const cleanup=Promise.withResolvers<void>();
  const requested=Promise.withResolvers<void>();
  const requests:string[]=[];
  const server=createServer(async(request,response)=>{
    requests.push(`${request.method} ${request.url}`);
    if(request.url==='/verify'){
      response.setHeader('content-type','application/json');
      response.end(JSON.stringify({kind:'deferred',reason:'timeout',retryAfterMs:30000}));
      return;
    }
    requested.resolve();
    await cleanup.promise;
    response.writeHead(204);response.end();
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const origin=`http://127.0.0.1:${address.port}`;
  for(const [key,value] of Object.entries({SUNDAY_ROOM_APP_ORIGIN:origin,SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN:origin,SUNDAY_ROOM_CONTROL_TOKEN:'fixture'})){
    const previous=process.env[key];process.env[key]=value;
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
  }
  const target={sessionId:'00000000-0000-4000-8000-000000000001',gameId:'100',candidateId:'one',generation:0};
  let settled=false;
  const result=Promise.resolve(operation==='probe'?
    configuredProbeCandidate({provider:'gooz',playerId:'1'},new AbortController().signal,()=>{},target):
    revokeVerificationTarget(target.sessionId,target.generation)).then(value=>{settled=true;return value;});
  try{
    await Promise.race([requested.promise,new Promise(resolve=>setTimeout(resolve,100))]);
    assert.equal(settled,false,'cleanup still owns the verification slot');
    cleanup.resolve();
    await result;
    assert.equal(settled,true);
    assert.ok(requests.includes(operation==='probe'?'POST /api/internal/revoke-verification':`DELETE /verify/${target.sessionId}`));
  }finally{
    cleanup.resolve();await result;
    server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));
  }
});

for(const operation of ['retained-preparation','desktop-player'] as const)test(`${operation} cleanup rejects an unacknowledged release`,async t=>{
  const server=createServer((_request,response)=>{response.writeHead(503);response.end();});
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  for(const [key,value] of Object.entries({SUNDAY_ROOM_APP_ORIGIN:`http://127.0.0.1:${address.port}`,
    SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN:`http://127.0.0.1:${address.port}`,SUNDAY_ROOM_CONTROL_TOKEN:'fixture'})){
    const previous=process.env[key];process.env[key]=value;
    t.after(()=>{if(previous===undefined)delete process.env[key];else process.env[key]=previous;});
  }
  const target={sessionId:'00000000-0000-4000-8000-000000000001',gameId:'100',candidateId:'one',generation:0};
  try{
    await assert.rejects(operation==='retained-preparation'?configuredReleaseVerification(target):revokeVerificationTarget(target.sessionId,0));
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
