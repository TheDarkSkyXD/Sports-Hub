import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createFootballCoordinator} from '../lib/football/runtime/composition.ts';
import {CommandSchema,type Game} from '../lib/football/shared.ts';

const now=Date.parse('2026-10-22T18:00:00Z');
const team=(name:string)=>({name,short:name,abbreviation:name,color:'112233',score:null});
const proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50} as const;
async function fixture(count=3){
  const directory=mkdtempSync(join(tmpdir(),'rust-session-next-'));
  const game:Game={id:'100',league:'nfl',name:'Away at Home',date:new Date(now).toISOString(),
    home:team('Home'),away:team('Away'),status:'in',lifecycle:'live',detail:'Q1',redzone:false,partitions:['nfl']};
  const coordinator=createFootballCoordinator(join(directory,'state.sqlite'),{
    now:()=>now,schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],
    readSchedule:async()=>({games:[game],league:'nfl',at:now}),readHtml:async()=>'<main>fixture</main>',
    parseListings:()=>({outcome:'parsed',observations:[{id:'event',sourceId:'fixture',url:'https://fixture.example/game',
      title:game.name,league:'nfl',teams:['Away','Home'],kickoff:now,observedAt:now,rawTime:'',parserVersion:3}]}),
    enrichObservation:value=>value,
    compatiblePlayers:()=>['one','two','three'].slice(0,count).map((id,index)=>({id,label:id,locator:{provider:'gooz',playerId:String(index+1)}})),
    probeCandidate:async()=>({kind:'playable',proof}),
  });
  await coordinator.refresh();
  for(let turn=0;turn<200;turn++){
    const reply=await coordinator.command({kind:'sources'});
    if(reply.kind==='sources'&&reply.snapshot.games[0]?.workingChoiceCount===count)break;
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  const opened=await coordinator.command({kind:'open',gameId:game.id,manual:false});
  assert.ok(opened.kind==='playback',JSON.stringify(opened));
  return {coordinator,playback:opened.playback,
    send:(generation:number,extra:Record<string,unknown>={})=>coordinator.command(CommandSchema.parse({
      kind:'session',sessionId:opened.playback.session.id,generation,...extra,
    })),
    async close(){await coordinator.stop();rmSync(directory,{recursive:true,force:true});}};
}

test('the next intent survives the command boundary and rejects competing mutations',()=>{
  const input={kind:'session',sessionId:'00000000-0000-4000-8000-000000000001',generation:0,next:true};
  assert.deepEqual(CommandSchema.parse(input),{...input,failure:false,retry:false});
  for(const extra of [{candidateId:'one'},{failure:true},{retry:true},{retry:true,deferred:{reason:'capacity'}}]){
    assert.equal(CommandSchema.safeParse({...input,...extra}).success,false);
  }
});

test('next selects and wraps in native rank order without trusting renderer candidate order',async()=>{
  const h=await fixture();
  try{
    assert.equal(h.playback.canSwitch,true);
    const ids=h.playback.candidates.map(row=>row.id);
    let index=ids.indexOf(h.playback.session.candidateId);
    for(let generation=0;generation<ids.length;generation++){
      const reply=await h.send(generation,{next:true});
      assert.ok(reply.kind==='session',JSON.stringify(reply));
      index=(index+1)%ids.length;
      assert.equal(reply.session.candidateId,ids[index]);
      assert.equal(reply.session.generation,generation+1);
    }
    const stale=await h.send(0,{next:true});
    assert.ok(stale.kind==='error');assert.equal(stale.status,409);
    const inventory=await h.coordinator.command({kind:'sources'});assert.ok(inventory.kind==='sources');
    assert.equal(inventory.snapshot.games[0].workingChoiceCount,3);
  }finally{await h.close();}
});

test('next with a single playable choice does not create a new generation',async()=>{
  const h=await fixture(1);
  try{
    assert.equal(h.playback.canSwitch,false);
    const reply=await h.send(0,{next:true});assert.ok(reply.kind==='session');
    assert.equal(reply.session.candidateId,h.playback.session.candidateId);
    assert.equal(reply.session.generation,0);
  }finally{await h.close();}
});
