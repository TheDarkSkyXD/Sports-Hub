import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createRequire} from 'node:module';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {build} from 'esbuild';

const root=resolve('.'),directory=resolve('.desktop-runtime/recovered-feed-continuity');
await mkdir(directory,{recursive:true});
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
  '-t','100','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-movflags','+faststart',resolve(directory,'video.mp4'),
],{windowsHide:true,timeout:30000});
await build({stdin:{contents:`
  import React from 'react';import {createRoot} from 'react-dom/client';
  import {BrowserProviderPlayer} from './components/browser-provider-player';
  createRoot(document.getElementById('root')).render(<BrowserProviderPlayer gameId="100" focused={false} audible={false}
    volume={0} defaultQuality="auto" playing={true} onPlayingChange={()=>{}} onAudibleChange={()=>{}} onVolumeChange={()=>{}}/>);
`,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},outfile:resolve(directory,'fixture.js'),logLevel:'silent'});
const manifest=JSON.parse(await readFile(resolve('.desktop-runtime/rust-collector-addon/active.json'),'utf8'));
const addon=process.argv.find(arg=>arg.startsWith('--addon='))?.slice(8)??resolve('.desktop-runtime/rust-collector-addon',manifest.filename);

async function verify(root,directory,addon){
  const req=process.mainModule.require.bind(process.mainModule),{BrowserWindow,session}=req('electron');
  const {NativePipeline}=req(addon),fs=req('node:fs/promises'),{randomUUID}=req('node:crypto');
  const main=BrowserWindow.getAllWindows().find(w=>/^http:\/\/127\.0\.0\.1:\d+\/$/.test(w.webContents.getURL()));
  if(!main)throw new Error('The shared Electron room must be ready');
  const mainId=main.webContents.id,mainUrl=main.webContents.getURL();
  const initial=Date.now(),proof={kind:'advancing-video',version:1,startupMs:3000,observedMs:2100,mediaAdvanceMs:2100,presentedFrames:50};
  const team=name=>({name,short:name,abbreviation:name,color:'112233',score:null});
  const game={id:'100',league:'nfl',name:'Away at Home',date:new Date(initial).toISOString(),home:team('Home'),away:team('Away'),
    status:'in',lifecycle:'live',detail:'Q1',redzone:false,partitions:['nfl']};
  const database=directory+'/state-'+randomUUID()+'.sqlite';
  const pipeline=new NativePipeline(database,JSON.stringify({now:initial,
    sources:[{id:'fixture',url:'https://fixture.example/list',family:'fixture'}],schedules:[{id:'nfl',league:'nfl',path:'',group:null}],
    fixtureOperations:['readSchedule','readHtml','parseListings','enrichObservation','compatiblePlayers','probeCandidate']}));
  const evidence=[],changes=[],presentations=[];
  let sequence=0;
  function step(input){
    const at=Date.now(),batch=JSON.parse(pipeline.step(JSON.stringify(input),at)),replies=[...batch.replies];
    for(const effect of batch.launch){
      let result;
      switch(effect.kind){
        case 'schedule':result={games:[game],league:'nfl',at};break;
        case 'listing':result=[{outcome:'parsed',at,observations:[{id:'event',sourceId:'fixture',url:'https://fixture.example/game',
          title:game.name,league:'nfl',teams:['Away','Home'],kickoff:initial,observedAt:at,rawTime:'',parserVersion:3}]}];break;
        case 'detail':result={body:'<main>fixture</main>',observation:effect.observation};break;
        case 'resolve':result={players:['one','two'].map((id,index)=>({id,label:id,locator:{provider:'gooz',playerId:String(index+1)}}))};break;
        case 'verify':result={kind:'playable',proof};break;
        case 'flush-probes':case 'close-schedule':result=null;break;
        default:throw new Error('Unexpected fixture effect '+effect.kind);
      }
      replies.push(...step({kind:'complete',token:effect.token,result}));
    }
    return replies;
  }
  const command=value=>{const id=++sequence;return step({kind:'command',requestId:id,value}).find(reply=>reply.requestId===id)?.value;};
  step({kind:'refresh',requestId:++sequence,force:true});
  const inventory=command({kind:'sources'});
  if(!inventory?.snapshot?.games.some(game=>game.workingChoiceCount===2)){
    command({kind:'stop'});
    throw new Error('The native fixture must publish two playable candidates before rendering: '+JSON.stringify(inventory));
  }
  const own=session.fromPartition('recovered-continuity-'+randomUUID(),{cache:false});
  const video=await fs.readFile(directory+'/video.mp4'),styles=await fs.readFile(root+'/app/globals.css','utf8');
  own.protocol.handle('http',async request=>{
    const url=new URL(request.url);
    if(url.pathname==='/')return new Response('<!doctype html><title>Recovered feed continuity</title><style>'+styles+'</style><style>body{margin:0}.provider-player,.provider-surface{position:absolute;inset:0;width:640px;height:360px}.provider-controls{top:360px}</style><div id="root"></div><script src="/fixture.js"></script>',{headers:{'content-type':'text/html'}});
    if(url.pathname==='/fixture.js')return new Response(await fs.readFile(directory+'/fixture.js'),{headers:{'content-type':'text/javascript'}});
    if(url.pathname==='/interrupted.mp4')return new Response('',{status:503});
    if(url.pathname.startsWith('/api/stream/media/'))return new Response(video,{headers:{'content-type':'video/mp4'}});
    if(url.pathname.endsWith('/presentation')){
      const candidate=url.searchParams.get('candidate'),generation=Number(url.searchParams.get('generation'));
      presentations.push({candidate,generation,at:Date.now()});
      return Response.json({kind:'progressive',url:'/api/stream/media/'+'a'.repeat(48)});
    }
    if(url.pathname==='/api/playback'){
      if(request.method==='DELETE'){command({kind:'close',sessionId:url.searchParams.get('session')});return new Response(null,{status:204});}
      const body=await request.json(),reply=command(body);
      if(body.kind==='playback-evidence')evidence.push({candidate:body.candidateId,generation:body.generation,at:Date.now(),proof:body.evidence});
      if(reply?.kind==='error')return Response.json({error:reply.message,disposition:reply.disposition},{status:reply.status});
      if(reply?.kind==='ok')return new Response(null,{status:204});
      if(reply?.kind==='playback')return Response.json(reply.playback);
      if(reply?.kind==='session'){changes.push({candidate:reply.session.candidateId,generation:reply.session.generation,display:reply.display});return Response.json(reply);}
      throw new Error('Unexpected playback reply '+JSON.stringify(reply));
    }
    return new Response('',{status:404});
  });
  const host=new BrowserWindow({show:false,width:680,height:450,webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,
    backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}});
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(predicate,timeout,message)=>{const deadline=Date.now()+timeout;while(Date.now()<deadline){if(await predicate())return;await wait(100);}throw new Error(message);};
  const interrupt=()=>host.webContents.executeJavaScript(`(()=>{
    const video=document.querySelector('video');
    video.play=()=>Promise.reject(new DOMException('Fixture resume failed','NotSupportedError'));
    video.pause();
  })()`);
  const sample=()=>host.webContents.executeJavaScript('(()=>{const v=document.querySelector("video");return v?{time:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,paused:v.paused}:null})()');
  try{
    await host.loadURL('http://127.0.0.1:9000/');host.showInactive();
    await until(()=>evidence.some(value=>value.generation===0),10000,'The initial video did not decode');
    await host.webContents.executeJavaScript('document.querySelector("video").src="/interrupted.mp4"');
    await until(()=>evidence.filter(value=>value.generation===0).length>=2,10000,'The temporary resource failure did not resume locally');
    if(presentations.length!==1||changes.length)throw new Error('Local recovery must preserve the selected generation');
    const localRecovery=await sample();
    await interrupt();
    await until(()=>evidence.some(value=>value.generation===1),10000,'The first interruption did not recover');
    const refreshed=presentations.find(value=>value.generation===1);
    if(refreshed?.candidate!=='one')throw new Error('The first recovery must retain its source');
    const before=await sample();
    await until(()=>evidence.filter(value=>value.generation===1).length>=2,68000,'Sustained video did not publish its next real decoded proof');
    const stable=await sample();
    if(!stable||stable.time-before.time<55||stable.frames-before.frames<1000)throw new Error('The same recovered video must advance for a real minute');
    await interrupt();
    await until(()=>evidence.some(value=>value.generation===2),10000,'The second interruption did not recover');
    const after=await sample(),last=presentations.at(-1);
    return {presentations,evidence,changes,localRecovery,before,stable,after,selected:last.candidate,
      sharedIntact:!main.isDestroyed()&&main.webContents.id===mainId&&main.webContents.getURL()===mainUrl};
  }catch(error){
    await fs.writeFile(directory+'/failure.json',JSON.stringify({evidence,changes,presentations,
      renderer:await host.webContents.executeJavaScript('({text:document.body.innerText,hidden:document.hidden,videos:Array.from(document.querySelectorAll("video"),v=>({time:v.currentTime,ready:v.readyState,error:v.error?.code??null}))})')},null,2));
    throw error;
  }finally{host.destroy();own.protocol.unhandle('http');command({kind:'stop'});}
}
const [target]=await(await fetch('http://127.0.0.1:9331/json/list')).json();assert.ok(target);
const socket=new WebSocket(target.webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolveResult,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Recovered continuity fixture timed out')),100000);
    socket.addEventListener('message',event=>{const reply=JSON.parse(event.data);if(reply.id!==1)return;clearTimeout(timer);if(reply.error||reply.result.exceptionDetails)reject(new Error(JSON.stringify(reply.error??reply.result.exceptionDetails)));else resolveResult(reply.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(root)},${JSON.stringify(directory)},${JSON.stringify(addon)})`,awaitPromise:true,returnByValue:true}}));
  });
  const name=process.argv.some(arg=>arg.startsWith('--addon='))?'baseline':'current';
  await writeFile(directory+'/'+name+'.json',JSON.stringify(result,null,2));console.log(JSON.stringify(result));
  assert.deepEqual(result.presentations.map(value=>value.candidate),['one','one','one'],
    'A separate interruption after sustained healthy playback must recover on the same feed');
  assert.equal(result.sharedIntact,true);
}finally{socket.close();}
