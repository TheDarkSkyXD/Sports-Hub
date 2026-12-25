import assert from 'node:assert/strict';

// Real pages put chat and ad frames beside the player and keep hls.js under their own global names.
async function verify(){
  const mainRequire=process.mainModule.require.bind(process.mainModule);
  const {BrowserWindow,session,app}=mainRequire('electron');
  const {randomUUID}=mainRequire('node:crypto');
  const {selectedPlayerEvidence}=mainRequire(app.getAppPath()+'/player-evidence.cjs');
  const own=session.fromPartition('player-recognition-'+randomUUID(),{cache:false});
  const frame=(src,attributes='')=>`<iframe src="${src}" ${attributes} style="width:640px;height:360px;border:0"></iframe>`;
  const pages={
    chat:frame('https://fixture.invalid/frame','allowfullscreen')+frame('https://st.chatango.com/h5/gz/r.html'),
    ad:frame('https://fixture.invalid/frame','allowfullscreen')+frame('https://fixture.invalid/ads.htm'),
    script:'<script data-player="jw"></script><div>'+frame('https://fixture.invalid/frame','allowfullscreen')+'</div>',
    hls:`<video style="width:640px;height:360px"></video>
      <script>window.P2P_HLS={media:document.querySelector('video'),url:'https://fixture.invalid/live.m3u8'};</script>`,
  };
  own.protocol.handle('https',request=>{
    const name=new URL(request.url).pathname.slice(1);
    return new Response(`<!doctype html><body style="margin:0">${pages[name]??'Fixture'}</body>`,{headers:{'content-type':'text/html'}});
  });
  const window=new BrowserWindow({show:false,useContentSize:true,width:1300,height:800,
    webPreferences:{session:own,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  try{
    const results={};
    for(const name of Object.keys(pages)){
      await window.loadURL('https://fixture.invalid/'+name);
      results[name]=await window.webContents.executeJavaScript(`(${selectedPlayerEvidence.toString()})()`,true);
    }
    return results;
  }finally{window.destroy();own.protocol.unhandle('https');}
}

const targets=await(await fetch('http://127.0.0.1:9331/json/list')).json();
const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
try{
  await new Promise((resolve,reject)=>{socket.addEventListener('open',resolve,{once:true});socket.addEventListener('error',reject,{once:true});});
  const result=await new Promise((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('Player recognition verification timed out')),20000);
    socket.addEventListener('message',event=>{const message=JSON.parse(event.data);if(message.id!==1)return;clearTimeout(timer);
      if(message.error||message.result.exceptionDetails)reject(new Error(JSON.stringify(message.error??message.result.exceptionDetails)));
      else resolve(message.result.result.value);});
    socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression:`(${verify.toString()})()`,awaitPromise:true,returnByValue:true}}));
  });
  const player={kind:'frame',url:'https://fixture.invalid/frame'};
  assert.deepEqual(result.chat,player,'A chat widget beside the player must not hide the player');
  assert.deepEqual(result.ad,player,'An ad frame that cannot go fullscreen must not hide the player');
  assert.deepEqual(result.script,player,'A script tag naming a player is not the player root');
  assert.deepEqual(result.hls?.sources,['https://fixture.invalid/live.m3u8'],'hls.js bound to the video must report its source under any global name');
  console.log('player recognition verified');
}finally{socket.close();}
