import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {promisify} from 'node:util';
import {build} from 'esbuild';
import {resource} from '../lib/playback/providers/public-page.ts';
import {registeredResource,revokeSession,rewritePlaylist} from '../lib/stream-relay.ts';

const root=resolve('.'),directory=resolve('.desktop-runtime/player-loop-fix/segment-continuity');
await mkdir(directory,{recursive:true});
await promisify(execFile)(createRequire(import.meta.url)('ffmpeg-static'),[
  '-hide_banner','-loglevel','error','-y','-f','lavfi','-i','testsrc2=size=320x180:rate=24',
  '-t','32','-c:v','libx264','-preset','ultrafast','-pix_fmt','yuv420p','-g','48','-sc_threshold','0',
  '-f','hls','-hls_time','2','-hls_list_size','0','-hls_segment_filename',resolve(directory,'segment-%02d.ts'),resolve(directory,'all.m3u8'),
],{windowsHide:true,timeout:30000});
await build({stdin:{contents:`
  import React from 'react';import{createRoot}from'react-dom/client';import{GamePlayer}from'./components/game-player';
  window.failures=[];window.proofs=[];
  createRoot(document.getElementById('root')).render(<GamePlayer feed={{url:location.origin+'/live.m3u8',label:'Live segment rotation'}}
    focused={false} audible={false} volume={0} defaultQuality="auto" playing={true} onPlayingChange={()=>{}} onAudibleChange={()=>{}}
    onVolumeChange={()=>{}} onFatal={(_url,reason,phase)=>window.failures.push({reason,phase})} onDecoded={(_url,proof)=>window.proofs.push(proof)}/>);
`,resolveDir:root,loader:'tsx'},bundle:true,platform:'browser',format:'iife',jsx:'automatic',
  define:{'process.env.NODE_ENV':'"production"'},outfile:resolve(directory,'fixture.js'),logLevel:'silent'});

const owner={sessionId:randomUUID(),candidateId:'continuity-fixture',generation:0,gameId:'continuity-fixture'};
const playlistUrl='https://lb5.strmd.st/secure/'+'a'.repeat(32)+'/ingest/stream/streamedespnuhd/1/playlist.m3u8';
const source=resource(new URL(playlistUrl),new URL('https://embed.st/'),'playlist',async()=>new Response('unused'));
const manifest=(start,credential,length=12)=>['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:2',`#EXT-X-MEDIA-SEQUENCE:${start}`,
  ...Array.from({length},(_,offset)=>['#EXTINF:2.000000,',`/b/c79a563a/m/${credential.repeat(122)}${String(start+offset).padStart(6,'0')}.ts`]).flat(),''].join('\n');
let input;
try{
  const before=rewritePlaylist(manifest(0,'A'),source,owner),after=rewritePlaylist(manifest(1,'B',15),source,owner);
  const paths=[...new Set([...before.matchAll(/media\/([a-f0-9]{48})/g),...after.matchAll(/media\/([a-f0-9]{48})/g)].map(match=>match[1]))];
  input={before,after,segments:Object.fromEntries(paths.map(token=>{
    const record=registeredResource(token);assert.ok(record);
    return [token,Number(/(\d{6})\.ts$/.exec(record.resource.identity)?.[1])];
  }))};
}finally{revokeSession(owner.sessionId);}
if(process.argv.includes('--bundle-only')){console.log('Renderer and relay fixtures prepared');process.exit(0);}

async function verify(root,directory,input){
  const require=process.mainModule.require.bind(process.mainModule),{BrowserWindow,session}=process.mainModule.require('electron');
  const fs=require('node:fs/promises'),{join}=require('node:path'),{randomUUID}=require('node:crypto');
  const own=session.fromPartition('hls-continuity-'+randomUUID(),{cache:false});let rotated=false,requests=0;
  own.protocol.handle('http',async request=>{
    const path=new URL(request.url).pathname;
    if(path==='/')return new Response('<!doctype html><style>html,body,#root,.native-player,video{height:100%;width:100%;margin:0}</style><div id="root"></div><script src="/fixture.js"></script>',{headers:{'content-type':'text/html'}});
    if(path==='/fixture.js')return new Response(await fs.readFile(join(directory,'fixture.js')),{headers:{'content-type':'text/javascript'}});
    if(path==='/generated/hls.worker.js')return new Response(await fs.readFile(join(root,'public/generated/hls.worker.js')),{headers:{'content-type':'text/javascript'}});
    if(path==='/rotate'){rotated=true;return new Response(null,{status:204});}
    if(path==='/live.m3u8'){requests++;return new Response(rotated?input.after:input.before,{headers:{'content-type':'application/vnd.apple.mpegurl','cache-control':'no-store'}});}
    const token=path.split('/').at(-1),index=input.segments[token];
    if(index!==undefined)return new Response(await fs.readFile(join(directory,`segment-${String(index).padStart(2,'0')}.ts`)),{headers:{'content-type':'video/mp2t'}});
    return new Response(null,{status:404});
  });
  const host=new BrowserWindow({show:false,width:640,height:360,webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,autoplayPolicy:'no-user-gesture-required'}});
  const sample=()=>host.webContents.executeJavaScript(`(()=>{const v=document.querySelector('video');return {time:v?.currentTime??0,frames:v?.getVideoPlaybackQuality().totalVideoFrames??0,failures:window.failures,proofs:window.proofs};})()`);
  const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  try{
    await host.loadURL('http://127.0.0.1:9000/');let before;const deadline=Date.now()+15000;
    while(Date.now()<deadline){before=await sample();if(before.proofs?.length)break;await wait(100);}
    if(!before?.proofs?.length)throw new Error('The real HLS player did not decode the initial feed');
    const count=requests;await host.webContents.executeJavaScript("fetch('/rotate')");
    const updated=Date.now()+5000;while(requests===count&&Date.now()<updated)await wait(50);
    if(requests===count)throw new Error('HLS did not refresh the playlist');
    await wait(6000);return {before,after:await sample(),requests};
  }finally{host.destroy();own.protocol.unhandle('http');}
}
const [target]=await(await fetch('http://127.0.0.1:9331/json/list')).json();assert.ok(target);
const socket=new WebSocket(target.webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    socket.addEventListener('message',event=>{const reply=JSON.parse(event.data);if(reply.id!==1)return;
      if(reply.error||reply.result?.exceptionDetails)reject(new Error(JSON.stringify(reply.error??reply.result.exceptionDetails)));
      else resolve(reply.result.result.value);
    });
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})(${JSON.stringify(root)},${JSON.stringify(directory)},${JSON.stringify(input)})`,awaitPromise:true,returnByValue:true}}));
  });
  await writeFile(resolve(directory,'result.json'),JSON.stringify(result,null,2));
  assert.deepEqual(result.after.failures,[],'An overlapping segment address refresh must not fail the playing feed');
  assert.ok(result.after.time-result.before.time>=5,'Playback must continue across the refreshed playlist');
  assert.ok(result.after.frames-result.before.frames>=100,'Decoded frames must continue across the refreshed playlist');
  console.log(JSON.stringify(result));
}finally{socket.close();}
