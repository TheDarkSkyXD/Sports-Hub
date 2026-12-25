import assert from 'node:assert/strict';
import {test,type TestContext} from 'node:test';
import {createServer} from 'node:http';
import {offerIsolatedPlayer} from '../lib/stream-server.ts';
import {ProviderCapacityError,ProviderDeferredError} from '../lib/playback/provider.ts';

function environment(t:TestContext){
  const previous={origin:process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN,token:process.env.SUNDAY_ROOM_CONTROL_TOKEN};
  process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN='http://127.0.0.1:9000';
  process.env.SUNDAY_ROOM_CONTROL_TOKEN='fixture';
  t.after(()=>{
    for(const [key,value] of [['SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN',previous.origin],['SUNDAY_ROOM_CONTROL_TOKEN',previous.token]])
      if(value===undefined)delete process.env[key];else process.env[key]=value;
  });
}
const target={sessionId:'00000000-0000-4000-8000-000000000001',gameId:'100',candidateId:'one',generation:0};
const player={url:'https://embed.st/embed/basketball/fixture/1',referer:'https://ppv.st/events/fixture'};

for(const [status,reason] of [[400,'unverified'],[403,'unverified'],[410,'unverified'],[429,'capacity'],[500,'upstream'],[503,'upstream']] as const)
  test(`player offer HTTP ${status} preserves ${reason} instead of conflating local service failures`,async t=>{
    environment(t);t.mock.method(globalThis,'fetch',async()=>new Response(null,{status}));
    await assert.rejects(()=>offerIsolatedPlayer(target,player),error=>{
      assert.ok(error instanceof ProviderDeferredError);
      assert.equal(error instanceof ProviderCapacityError,status===429);
      if(status!==429)assert.equal(error.reason,reason);
      return true;
    });
  });

test('a player offer connection failure remains temporary upstream trouble',async t=>{
  environment(t);t.mock.method(globalThis,'fetch',async()=>{throw new TypeError('fetch failed');});
  await assert.rejects(()=>offerIsolatedPlayer(target,player),error=>{
    assert.ok(error instanceof ProviderDeferredError);assert.equal(error.reason,'upstream');return true;
  });
});

test('isolated registration can finish within its remaining playback budget after three seconds',async t=>{
  environment(t);
  const server=createServer((_request,response)=>{
    const timer=setTimeout(()=>{response.setHeader('content-type','application/json');response.end(JSON.stringify({capability:target.sessionId}));},3200);
    response.on('close',()=>clearTimeout(timer));
  });
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  process.env.SUNDAY_ROOM_SPORTSURGE_OBSERVER_ORIGIN=`http://127.0.0.1:${address.port}`;
  try{
    const offered=await offerIsolatedPlayer(target,player,Date.now()+5000);
    assert.equal(offered.capability,target.sessionId);
  }finally{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));}
});
