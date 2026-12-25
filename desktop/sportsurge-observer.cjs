const { BrowserWindow, session, webFrameMain } = require('electron');
const { randomUUID, randomBytes, timingSafeEqual } = require('node:crypto');
const http = require('node:http');
const { createObservedMedia } = require('./observed-media.cjs');
const { createPlaybackVerifier } = require('./playback-verifier.cjs');
const {createSourcePageReader}=require('./source-page-reader.cjs');
const {playerDocument,selectedFrameUrl}=require('./player-document.cjs');
const {createIsolatedPlayers}=require('./isolated-player.cjs');
const {createPlaybackDiagnostics}=require('./playback-diagnostics.cjs');
const {publicUrl,publicNetworkUrl,pinnedAddress,sourceRequestAllowed,createNetworkBudget,createPinnedProxy}=require('./source-network.cjs');
const { eventUrl:streameastEventUrl,serverUrl:streameastServerUrl,publishedFreePlayer,CATEGORIES:STREAMEAST_CATEGORIES } = require('./streameast-catalog.cjs');
const verificationPolicy=require('../lib/playback/verification-policy.json');

const OBSERVE_MS = 20000;
const PLAYLIST_GRACE_MS = 2000;
const OBSERVER_SLOTS = verificationPolicy.concurrency;
const incomplete = (phase, reason) => ({kind:'incomplete',phase,reason,retryAfterMs:30000});
const noFeed = (phase, reason) => ({kind:'no-feed',phase,reason});
const {nativePlayback}=require('../native/collector/bridge.cjs');
const observedMediaKind=(url,contentType)=>nativePlayback().observedMediaKind(url,contentType)??null;
const observedPlayerFailure=state=>nativePlayback().observedPlayerFailure(state)??null;
const embeddedPlayerKind=(event,server)=>nativePlayback().embeddedPlayerKind(event,server)??null;

function liveFramesInSubtree(mainFrame) {
  return mainFrame.framesInSubtree.filter(frame => frame && !frame.isDestroyed());
}

const {selectedPlayerEvidence}=require('./player-evidence.cjs');

function offlinePlayerFrame(source, frames, embeddedEventUrl) {
  if (typeof source !== 'string' || (embeddedEventUrl != null && typeof embeddedEventUrl !== 'string')) return null;
  const playerPath = nativePlayback().offlinePlayerPath(source, embeddedEventUrl ?? null);
  if (!playerPath) return null;
  const dudestream = embeddedEventUrl?.startsWith('https://dudestream1.com/');
  const players = frames.filter(frame => {
    try {
      if (!nativePlayback().isOfflinePlayerFrame(playerPath, frame.url)) return false;
      return !embeddedEventUrl || (dudestream ? belongsToDudestreamPage(frame,source,embeddedEventUrl) :
        belongsToEmbeddedServer(frame,source));
    }
    catch { return false; }
  });
  return players.length === 1 ? players[0] : null;
}

function activatePublishedJwVideo(page = document, computedStyle = getComputedStyle) {
  const videos = page.querySelectorAll('video');
  const buttons = page.querySelectorAll('.jw-icon-playback[role="button"][aria-label="Play"]');
  if (videos.length !== 1 || buttons.length !== 1) return false;
  const video = videos[0];
  if (!video.paused) return false;
  const rect = video.getBoundingClientRect(), style = computedStyle(video);
  if (rect.width < 240 || rect.height < 135 || style.display === 'none' || style.visibility === 'hidden') return false;
  video.muted = true;
  buttons[0].click();
  void video.play().catch(() => {});
  return true;
}

function belongsToEmbeddedServer(frame,serverUrl) {
  try {
    for(let current=frame;current;current=current.parent){
      if(current.isDestroyed())return false;
      if(current.url===serverUrl)return true;
    }
  } catch { return false; }
  return false;
}

function belongsToDudestreamPage(frame,serverUrl,eventUrl) {
  try {
    for(let current=frame;current;current=current.parent){
      if(current.isDestroyed())return false;
      if(current.url===serverUrl)return current.parent?.url===eventUrl&&!current.parent.isDestroyed();
    }
  } catch {}
  return false;
}

function belongsToSelectedStreameastPlayer(frame,current) {
  if(!current.selection?.playerUrl||!current.selection.playerFrame||!frame)return false;
  try {
    const main=current.window.webContents.mainFrame;
    if(current.selection.playerFrame===main)return frame===main&&main.url===current.selection.playerUrl;
    let root=frame;
    while(root.parent&&root.parent!==main)root=root.parent;
    return root===current.selection.playerFrame&&root.parent===main&&
      root.url===current.selection.playerUrl&&main.framesInSubtree.includes(root);
  } catch{return false;}
}

// A server page classified as its own free player needs no frame walk; the isolated player still proves decoded video.
function selectedInlinePlayer(current) {
  try {
    const main=current.window.webContents.mainFrame,url=current.selection?.playerUrl;
    if(!url||current.selection.playerFrame!==main||main.url!==url||!playerDocument(url))return null;
    return {url,referer:url};
  } catch{return null;}
}

function selectedWikisportJwFrame(current,frames) {
  try {
    const selection=current?.selection;
    if(selection?.kind!=='streameast-server'||
      !selection.playerUrl||!selection.playerFrame||
      current.url!==`${selection.eventUrl}${selection.serverId}`)return null;
    const rootUrl=publicUrl(selection.playerUrl);
    if(!rootUrl||rootUrl.origin!=='https://wikisport.info'||rootUrl.port||rootUrl.search||
      !/^\/ch\/[1-9]\d{0,3}\.php$/.test(rootUrl.pathname))return null;
    const main=current.window?.webContents?.mainFrame;
    const root=selection.playerFrame;
    if(!main||main.url!==current.url||root.isDestroyed()||root.parent!==main||
      root.url!==selection.playerUrl||!frames.includes(root)||!main.framesInSubtree.includes(root))return null;
    const players=frames.filter(frame=>{
      if(frame.parent!==root)return false;
      const url=publicUrl(frame.url);
      return !!url&&url.origin==='https://xstream.st'&&!url.port&&
        url.pathname==='/fslivepro.php'&&url.searchParams.size===1&&
        /^[-_a-zA-Z0-9]{1,40}$/.test(url.searchParams.get('stream')||'');
    });
    if(players.length!==1)return null;
    const player=players[0];
    if(player.isDestroyed()||!main.framesInSubtree.includes(player)||
      !belongsToSelectedStreameastPlayer(player,current))return null;
    return player;
  } catch { return null; }
}

function allowsSelectedStreameastNavigation(frame,target,current) {
  try {
    if(frame.parent!==current.window.webContents.mainFrame)return true;
    return target===current.selection?.playerUrl &&
      (!current.selection.playerFrame||frame===current.selection.playerFrame);
  } catch{return false;}
}

function recognizedDlivePixelTransport(evidence) {
  return evidence?.loaderConfigured === true && typeof evidence.playerUrl === 'string' &&
    typeof evidence.frameUrl === 'string' && typeof evidence.jwSource === 'string' &&
    typeof evidence.observedUrl === 'string' && nativePlayback().recognizedDlivePixelTransport(evidence);
}

function aianimalvibesPlayer(value) {
  return typeof value === 'string' && value.startsWith('https://ch.aianimalvibes.com/') &&
    nativePlayback().isPlayerDocument(value);
}

function createNavigationPolicy(value,allowStreameastServer=false) {
  const initial = new URL(value);
  const event = ['https://streameast.ga','https://v2.streameast.ga'].includes(initial.origin) &&
    !initial.search && !initial.hash &&
    Object.keys(STREAMEAST_CATEGORIES).some(league=>streameastEventUrl(
      `https://v2.streameast.ga${allowStreameastServer?initial.pathname.replace(/\d{1,4}$/,''):initial.pathname}`,league));
  const canonical = event ? `https://v2.streameast.ga${initial.pathname}` : null;
  const mygoodstreamShort = initial.origin === 'https://mygoodstream.pw' &&
    /^\/short\/[A-Za-z0-9]{8,32}$/.test(initial.pathname);
  const providerRedirect = !initial.search && !initial.hash && !initial.port ?
    initial.origin === 'https://dudestream1.com' && /^\/[a-z0-9]{4,32}$/.test(initial.pathname)
      ? target => target.origin === initial.origin && /^\/(?:nfl|cfb)[1-9]\d{0,2}\/$/.test(target.pathname) :
    mygoodstreamShort
      ? target => target.origin === 'https://v2.mygoodstream.pw' && /^\/watch\/[a-f0-9]{24}$/.test(target.pathname) :
    initial.origin === 'https://shd247.world' && /^\/live-go-streaming-[0-9]+\.html$/.test(initial.pathname)
      ? target => /^https:\/\/streamhd247\.[a-z]{2,12}$/.test(target.origin) && target.pathname === initial.pathname :
    // A server may add the directory slash to a feed page before serving it.
    !event && !initial.pathname.endsWith('/')
      ? target => target.origin === initial.origin && target.pathname === `${initial.pathname}/` : null : null;
  let current = value;
  let phase = value === canonical ? 'canonical' : 'initial';
  return target => {
    if (target === current) return true;
    const url = publicUrl(target);
    if (!url || url.port) return false;
    if (providerRedirect) {
      if (mygoodstreamShort && phase === 'canonical' && !url.search &&
        url.origin === 'https://v2.mygoodstream.pw' &&
        url.pathname === new URL(current).pathname.slice('/watch'.length)) {
        current = target;
        phase = 'complete';
        return true;
      }
      if (phase !== 'initial' || url.search || !providerRedirect(url)) return false;
      current = target;
      phase = mygoodstreamShort ? 'canonical' : 'complete';
      return true;
    }
    if (!event) return false;
    const handoff = url.origin === 'https://auth.streamea.st' && url.pathname === '/SsoHandoff.php' &&
      [...url.searchParams.keys()].sort().join(',') === 'h,p' &&
      url.searchParams.get('h') === 'v2.streameast.ga' && url.searchParams.get('p') === initial.pathname;
    const connect = url.origin === 'https://v2.streameast.ga' && url.pathname === '/connect.php' &&
      [...url.searchParams.keys()].join(',') === 'redirect' && url.searchParams.get('redirect') === initial.pathname;
    if ((phase === 'initial' || phase === 'canonical') && handoff) phase = 'handoff';
    else if (phase === 'handoff' && connect) phase = 'connect';
    else if (phase === 'initial' && target === canonical) phase = 'canonical';
    else if ((phase === 'handoff' || phase === 'connect') && target === canonical) phase = 'complete';
    else return false;
    current = target;
    return true;
  };
}

function authorized(value, expected) {
  if (typeof value !== 'string') return false;
  const left = Buffer.from(value);
  const right = Buffer.from(expected);
  return left.length === right.length && timingSafeEqual(left,right);
}

function createObserverSlot(index, resolveAddress = pinnedAddress, diagnostics=createPlaybackDiagnostics()) {
  const debug = (...parts) => { if (process.env.SUNDAY_ROOM_OBSERVER_DEBUG === '1') console.error('[observer]',index,...parts); };
  const partition = `sportsurge-observer-${index}-${randomUUID()}`;
  const sourceSession = session.fromPartition(partition,{cache:false});
  sourceSession.setPermissionRequestHandler((_contents,_permission,callback) => callback(false));
  sourceSession.setPermissionCheckHandler(() => false);
  sourceSession.on('will-download',event => event.preventDefault());
  let active;
  const proxy=createPinnedProxy({session:sourceSession,getBudget:()=>active?.network,pinAddress:resolveAddress});
  const requests = new Map();
  const owners = new Map();

  function endActive(current,result) {
    if (active !== current) return;
    current.diagnostics.finish(result);
    active = undefined;
    debug('finished',result?.kind || (result ? 'media found' : 'canceled'));
    requests.clear();
    owners.clear();
    clearTimeout(current.timer);
    clearTimeout(current.fallbackTimer);
    clearInterval(current.playerTimer);
    for (const timer of current.probeTimers) clearTimeout(timer);
    current.network.close();
    if (!current.window.isDestroyed()) current.window.destroy();
    current.resolve(result);
  }

  async function selectedDocument(current,early=false){
    const inline=selectedInlinePlayer(current);
    if(inline)return inline;
    try{
      const main=current.window.webContents.mainFrame,edges=[];
      let frame=main;
      for(let depth=0;depth<8;depth++){
        const url=frame.url,evidence=await frame.executeJavaScript(`(${selectedPlayerEvidence.toString()})()`);
        if(active!==current||frame.isDestroyed()||frame.url!==url)return null;
        if(current.window.webContents.mainFrame!==main)return null;
        const frames=liveFramesInSubtree(main);
        if(!frames.includes(frame))return null;
        if(evidence?.kind==='media'){
          const chain=[main,...edges.map(edge=>edge.child)];
          const documentFrame=chain.findLast(item=>playerDocument(item.url));
          if(!documentFrame||current.selection&&!belongsToSelectedStreameastPlayer(frame,current)||
            current.embeddedEventUrl&&!belongsToEmbeddedServer(frame,current.url))return null;
          for(const edge of edges){
            const selected=await edge.parent.executeJavaScript(`(${selectedPlayerEvidence.toString()})()`);
            if(selected?.kind!=='frame'||selected.url!==edge.src)return null;
          }
          if(active!==current||frame.isDestroyed()||frame.url!==url||current.window.webContents.mainFrame!==main)return null;
          const currentFrames=liveFramesInSubtree(main);
          if(!currentFrames.includes(frame))return null;
          if(!edges.every(edge=>!edge.parent.isDestroyed()&&!edge.child.isDestroyed()&&edge.child.parent===edge.parent&&
            edge.parent.url===edge.parentUrl&&edge.child.url===edge.url&&currentFrames.includes(edge.parent)&&
            currentFrames.filter(child=>child.parent===edge.parent&&child.url===edge.url).length===1))return null;
          if(early&&evidence.sources?.length!==0){
            const pending=current.pendingPlaylist;
            if(pending?.frame!==frame||pending.url!==url){
              current.pendingPlaylist={frame,url,at:Date.now()};
              return null;
            }
            if(Date.now()-pending.at<PLAYLIST_GRACE_MS)return null;
          }
          const referer=documentFrame.parent?.url||current.embeddedEventUrl||current.url;
          return publicUrl(referer)?{url:documentFrame.url,referer}:null;
        }
        if(evidence?.kind!=='frame')return null;
        const children=frames.filter(child=>child.parent===frame&&selectedFrameUrl(evidence.url,child.url));
        if(children.length!==1)return null;
        edges.push({parent:frame,child:children[0],parentUrl:url,url:children[0].url,src:evidence.url});frame=children[0];
      }
    }catch{}
    return null;
  }

  // Ends a capture that ran out of time or budget. A known player page still on screen goes to the isolated player,
  // which plays streams the observer cannot read itself, such as ones that fetch large disguised segments.
  async function endCapture(current,limit){
    if(active!==current)return;
    clearTimeout(current.timer);
    const result=incomplete(current.mediaObserved?'ownership':'capture',limit??(current.unrecognizedPlayer?'unrecognized-player':'deadline'));
    current.fallbackTimer=setTimeout(()=>endActive(current,result),1000);
    const player=await selectedDocument(current)??current.unrecognizedDocument;
    endActive(current,{...result,...(player?{player}:{})});
  }

  sourceSession.webRequest.onBeforeRequest((details,callback) => {
    const current = active;
    if(current?.selection && details.resourceType==='subFrame'){
      let parent='';
      try {parent=details.frame?.parent?.url||'';}catch{}
      if(!current.selection.playerUrl||parent===current.url && details.url!==current.selection.playerUrl){
        callback({cancel:true});
        return;
      }
    }
    if(current?.embeddedEventUrl && details.resourceType==='subFrame'){
      let parent='';
      try { parent=details.frame?.parent?.url||''; } catch {}
      if(parent===current.embeddedEventUrl && details.url!==current.url){
        callback({cancel:true});
        return;
      }
    }
    const url = publicNetworkUrl(details.url);
    const localPdfObject = details.resourceType === 'object' &&
      details.url.startsWith('data:application/pdf;base64,') && details.url.length <= 1024 &&
      typeof details.initiatorOrigin === 'string' &&
      publicUrl(`${details.initiatorOrigin}/`)?.origin === details.initiatorOrigin;
    if (!current || !url && !localPdfObject ||
      (details.url.startsWith('wss://') && details.resourceType !== 'webSocket') ||
      ['image','font','ping','cspReport'].includes(details.resourceType) ||
      (details.resourceType === 'mainFrame' && !current.navigation(details.url)) ||
      url && !sourceRequestAllowed(details,current.url) || !current.network.request()) {
      if (current && details.resourceType === 'mainFrame' && url) debug('main frame rejected',url.origin,url.pathname);
      callback({ cancel: true });
      return;
    }
    if(details.webContentsId===undefined||details.webContentsId===current.window.webContents.id){
      owners.set(details.id,current);
      current.diagnostics.network('request',details);
    }
    callback({ cancel: false });
  });
  sourceSession.webRequest.onBeforeSendHeaders((details,callback) => {
    const current = active;
    const header = name => Object.entries(details.requestHeaders).find(([key]) => key.toLowerCase() === name)?.[1];
    const referer = header('referer');
    const userAgent = header('user-agent');
    if (current && owners.get(details.id)===current && publicUrl(details.url) &&
      (details.webContentsId === undefined || details.webContentsId === current.window.webContents.id)) requests.set(details.id,{
      operation:current,url:details.url,frame:details.frame,initiatorOrigin:details.initiatorOrigin,
      referer:referer || details.referrer || details.frame?.url,userAgent,
      requestReferer:referer,origin:header('origin'),mediaCookie:header('cookie'),
    });
    callback({ requestHeaders: details.requestHeaders });
  });
  sourceSession.webRequest.onHeadersReceived((details,callback) => {
    const candidate = requests.get(details.id);
    requests.delete(details.id);
    const owner=owners.get(details.id);
    if(owner===active)owner?.diagnostics.network('response',details);
    const contentType = Object.entries(details.responseHeaders || {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1]?.[0] || '';
    const kind=observedMediaKind(details.url,contentType);
    const isHls = kind==='hls';
    const failedManifest=active&&active.purpose!=='playback'&&isHls&&details.statusCode>=400&&details.statusCode<=599;
    if (active && candidate?.operation===active && (details.statusCode >= 200 && details.statusCode < 300 || failedManifest) && kind) {
      const current = active;
      current.mediaObserved = true;
      if(current.selection&&!belongsToSelectedStreameastPlayer(candidate.frame,current)){
        callback({cancel:false});
        return;
      }
      if(current.embeddedEventUrl && !belongsToEmbeddedServer(candidate.frame,current.url)){
        callback({cancel:false});
        return;
      }
      let refererUrl;
      try {
        const value = new URL(candidate.referer);
        value.hash = '';
        refererUrl = publicUrl(value.href);
      } catch {}
      if (refererUrl && typeof candidate.userAgent === 'string' &&
        /^[\x20-\x7e]{1,512}$/.test(candidate.userAgent)) {
        const frame = candidate.frame;
        const origin = candidate.initiatorOrigin;
        if (!frame && (!origin || origin !== refererUrl.origin)) {
          callback({ cancel: false });
          return;
        }
        const key = `${candidate.url}\n${refererUrl.href}\n${origin || ''}`;
        if (!current.probeKeys.has(key) && current.probeKeys.size < 8) {
          current.probeKeys.add(key);
          // A player's declared source may redirect before it returns media, e.g. to a session playlist.
          const requested=[candidate.url];
          while(requested.length<4&&current.redirects.has(requested.at(-1)))requested.push(current.redirects.get(requested.at(-1)));
          const probe = async () => {
            if (active !== current) return;
            let subtree;
            try { subtree = liveFramesInSubtree(current.window.webContents.mainFrame); }
            catch { endActive(current,incomplete('ownership','frame-detached')); return; }
            const frames = frame ? subtree.includes(frame) && !frame.isDestroyed() ? [frame] : [] :
              subtree.filter(item => {
                if (item.isDestroyed()) return false;
                try { return new URL(item.url).origin === origin; } catch { return false; }
              });
            const urls = frames.map(item => item.url);
            const results=await Promise.allSettled(frames.map(async item=>{
              const ancestry=[];
              for(let child=item;child.parent;child=child.parent){
                const parent=child.parent,childUrl=child.url,parentUrl=parent.url;
                if(parent.isDestroyed())return null;
                if(subtree.filter(sibling=>sibling.parent===parent&&sibling.url===childUrl).length!==1)return null;
                const evidence=await parent.executeJavaScript(`(${selectedPlayerEvidence.toString()})()`);
                if(evidence?.kind!=='frame'||!selectedFrameUrl(evidence.url,childUrl))return null;
                ancestry.push({child,parent,childUrl,parentUrl});
              }
              const evidence=await item.executeJavaScript(`(${selectedPlayerEvidence.toString()})()`);
              if(!ancestry.every(edge=>!edge.child.isDestroyed()&&!edge.parent.isDestroyed()&&
                edge.child.parent===edge.parent&&edge.child.url===edge.childUrl&&edge.parent.url===edge.parentUrl))return null;
              if(evidence?.kind!=='media'||!Array.isArray(evidence.sources))return null;
              current.unrecognizedPlayer=evidence.sources.length===0;
              // Ad scripts can later navigate the player frame away; keep the document that held the player while it played.
              if(current.unrecognizedPlayer&&!current.unrecognizedDocument)
                void selectedDocument(current).then(player=>{if(player)current.unrecognizedDocument??=player;});
              const pixel=recognizedDlivePixelTransport({playerUrl:current.selection?.playerUrl,
                frameUrl:item.url,jwSource:evidence.jwSource,observedUrl:candidate.url,loaderConfigured:evidence.loaderConfigured});
              return requested.some(url=>evidence.sources.includes(url))||pixel?{transport:pixel?'dlive-pixel-gzip-ts':undefined}:null;
            }));
            if (active !== current) return;
            if(results.length&&results.every(result=>result.status==='rejected')){
              endActive(current,incomplete('ownership','script-failed'));return;
            }
            const visible = frames.filter((frame,index) => results[index]?.status === 'fulfilled' && results[index].value &&
              !frames[index].isDestroyed() && frames[index].url === urls[index] &&
              current.window.webContents.mainFrame.framesInSubtree.includes(frames[index]) &&
              (!current.selection || belongsToSelectedStreameastPlayer(frames[index],current)) &&
              (!current.embeddedEventUrl || belongsToEmbeddedServer(frames[index],current.url)));
            if (visible.length === 1) {
              const playerFrame = visible[0];
              const playerUrl = playerFrame.url;
              const evidence=results[frames.indexOf(playerFrame)];
              const transport=evidence.status==='fulfilled'?evidence.value?.transport:undefined;
              let stillOwned = false;
              try {
                stillOwned = active === current && !playerFrame.isDestroyed() && playerFrame.url === playerUrl &&
                  current.window.webContents.mainFrame.framesInSubtree.includes(playerFrame) &&
                  (!current.selection || belongsToSelectedStreameastPlayer(playerFrame,current)) &&
                  (!current.embeddedEventUrl || belongsToEmbeddedServer(playerFrame,current.url));
              } catch {}
              if (!stillOwned) return;
              current.diagnostics.selected({...details,frame:playerFrame});
              if(failedManifest){endActive(current,incomplete('capture','upstream-http'));return;}
              endActive(current,{ url: candidate.url, referer: refererUrl.href,
                ...(kind!=='hls'?{kind}:{}),
                ...(playerDocument(playerUrl)?{player:{url:playerUrl,referer:playerFrame.parent?.url||current.embeddedEventUrl||current.url}}:{}),
                userAgent: candidate.userAgent,requestReferer:candidate.requestReferer,origin:candidate.origin,
                ...(typeof candidate.mediaCookie === 'string' && /^[\x20-\x7e]{1,8192}$/.test(candidate.mediaCookie)
                  ? {mediaCookie:candidate.mediaCookie} : {}),
                ...(transport ? {transport} : {}) });
              return;
            }
            if (Date.now()+500 < current.deadline) {
              const timer = setTimeout(() => { current.probeTimers.delete(timer); runProbe(); },500);
              current.probeTimers.add(timer);
            }
          };
          const runProbe = () => {
            current.inspections++;
            void probe().catch(error => {
              debug('media probe failed',error?.message);
              endActive(current,incomplete('ownership','script-failed'));
            }).finally(()=>{current.inspections--;});
          };
          runProbe();
        }
      }
    }
    callback({ cancel: false });
  });
  sourceSession.webRequest.onBeforeRedirect?.(details=>{
    const owner=owners.get(details.id);
    if(owner!==active||!owner)return;
    owner.diagnostics.network('redirect',details);
    if(owner.redirects.size<64)owner.redirects.set(details.redirectURL,details.url);
  });
  for(const [method,event] of [['onCompleted','completed'],['onErrorOccurred','error']])
    sourceSession.webRequest[method]?.(details=>{
      const owner=owners.get(details.id);
      if(owner===active)owner?.diagnostics.network(event,details);
      owners.delete(details.id);requests.delete(details.id);
    });
  function observe(url,purpose,embedding,selection,traceId) {
    const embeddedEventUrl=embedding?.url;
    if (active) return null;
    const window = new BrowserWindow({ show: false, height: 1080, webPreferences: {
      partition, contextIsolation: true, sandbox: true,
      nodeIntegration: false, webSecurity: true, disableDialogs: true, backgroundThrottling: false,
    } });
    window.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    window.webContents.setAudioMuted(true);
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const navigation = createNavigationPolicy(embeddedEventUrl||url,!!selection);
    for (const name of ['will-navigate','will-redirect']) window.webContents.on(name,(event,target) => {
      if (event.isMainFrame !== false && !navigation(event.url || target)) {
        const blocked = publicUrl(event.url || target);
        debug('navigation rejected',blocked?.origin,blocked?.pathname);
        event.preventDefault();
      }
    });
    if(selection)window.webContents.on('will-frame-navigate',event=>{
      if(event.isMainFrame||!event.frame)return;
      if(!current||!allowsSelectedStreameastNavigation(event.frame,event.url,current))event.preventDefault();
    });
    window.webContents.on('login',(event,_details,authInfo,callback) => {
      debug('login',authInfo.isProxy,authInfo.host);
      if (!authInfo.isProxy || authInfo.host !== '127.0.0.1') return;
      event.preventDefault();
      callback(proxy.credentials.username,proxy.credentials.password);
    });
    let current;
    const promise = new Promise(resolve => {
      current = { window, url, embeddedEventUrl, selection, navigation, purpose, resolve,
        inspections:0,selectionConfirmed:!selection&&!embeddedEventUrl,
        diagnostics:diagnostics.begin('capture',traceId),
        frameLimit:nativePlayback().observerFrameLimit(url,embedding?.kind==='nfl'),
        deadline: Date.now()+OBSERVE_MS, probeKeys: new Set(), probeTimers: new Set(), redirects: new Map(),
        timer: setTimeout(() => void endCapture(current),OBSERVE_MS) };
      current.network=createNetworkBudget({frames:current.frameLimit,onLimit:reason=>void endCapture(current,reason)});
      active = current;
      if(purpose==='verification')window.webContents.on('did-fail-load',(_event,_code,description,failedUrl,mainFrame)=>{
        if(active!==current||!mainFrame||failedUrl!==(embeddedEventUrl||url)||description==='ERR_ABORTED'||
          current.mediaObserved||current.playerActivated||current.inspections||current.unrecognizedDocument)return;
        endActive(current,incomplete('capture','player-network-error'));
      });
      current.playerTimer = setInterval(() => {
        if (active !== current) return;
        const verifying=current.purpose==='verification';
        const canInspect=()=>verifying
          ? current.selectionConfirmed&&current.inspections===0
          : current.purpose==='playback'&&!current.selection&&!current.embeddedEventUrl&&!current.mediaObserved;
        if(canInspect()&&!current.playerInspecting){
          current.playerInspecting=true;
          void selectedDocument(current,verifying).then(player=>{
            if(active===current&&canInspect()&&player)
              endActive(current,{...incomplete('capture','unverified'),player});
          }).finally(()=>{current.playerInspecting=false;});
        }
        if(current.playerActivated)return;
        let frames;
        try { frames = liveFramesInSubtree(window.webContents.mainFrame); }
        catch { endActive(current,incomplete('ownership','frame-detached')); return; }
        const offline = offlinePlayerFrame(current.url,frames,current.embeddedEventUrl);
        if (offline && !offline.isDestroyed()) {
          const frame = offline, url = frame.url;
          void frame.executeJavaScript(`({title:document.title,readyState:document.readyState,
            hasVideo:!!document.querySelector('video'),
            status:document.querySelector('.banner-container .status-text, .banner-container .status-badge span')?.textContent.trim() || '',
            description:document.querySelector('.banner-container .description, .banner-container .overlay-msg')?.textContent.trim() || '',
            errorVisible:(()=>{const error=document.querySelector('.error-state');if(!error)return false;
              const rect=error.getBoundingClientRect(),style=getComputedStyle(error);
              return rect.width>0&&rect.height>0&&style.display!=='none'&&style.visibility!=='hidden';})(),
            errorHeading:document.querySelector('.error-state > h2')?.textContent.trim() || '',
            errorDescription:document.querySelector('.error-state > p')?.textContent.trim() || ''})`).then(state => {
            if (active !== current || frame.isDestroyed() || frame.url !== url ||
              !current.window.webContents.mainFrame.framesInSubtree.includes(frame) ||
              current.embeddedEventUrl && !belongsToEmbeddedServer(frame,current.url)) return;
            const failure=observedPlayerFailure(state);
            if (failure) {
              if (failure==='offline') {
                debug('player explicitly offline');
                endActive(current,noFeed('activation','offline'));
              } else {
                debug('player network error');
                endActive(current,incomplete('activation','player-network-error'));
              }
            }
          }).catch(() => {});
          if (!current.playerActivating) {
            current.playerActivating = true;
            void frame.executeJavaScript(`(${activatePublishedJwVideo.toString()})()`)
              .then(activated => {
                if (active !== current) return;
                if (frame.isDestroyed() || frame.url !== url ||
                  !current.window.webContents.mainFrame.framesInSubtree.includes(frame) ||
                  current.embeddedEventUrl && !belongsToEmbeddedServer(frame,current.url)) {
                  current.playerActivating = false;
                  return;
                }
                if (activated) { current.playerActivated = true; debug('activated published SD0 player'); }
                else current.playerActivating = false;
              }).catch(() => { if (active === current) current.playerActivating = false; });
          }
        }
        const selectedJw=selectedWikisportJwFrame(current,frames);
        if(selectedJw&&!current.playerActivating) {
          const frame=selectedJw, url=frame.url;
          current.playerActivating=true;
          void frame.executeJavaScript(`(() => location.href===${JSON.stringify(url)}&&
            (${activatePublishedJwVideo.toString()})())()`)
            .then(activated=>{
              if(active!==current)return;
              let stillSelected=false;
              try {stillSelected=!frame.isDestroyed()&&frame.url===url&&
                selectedWikisportJwFrame(current,liveFramesInSubtree(window.webContents.mainFrame))===frame;}
              catch {}
              if(activated&&stillSelected) {
                current.playerActivated=true;
                debug('activated selected Wikisport JW player');
              } else current.playerActivating=false;
            }).catch(()=>{if(active===current)current.playerActivating=false;});
        }
        const aianimalvibesFrames = frames.filter(frame => aianimalvibesPlayer(frame.url));
        if (aianimalvibesFrames.length > 1) return;
        const player = aianimalvibesFrames[0] || frames.find(frame => {
          try { return new URL(frame.url).hostname === 'nfl.earnsphere.site'; }
          catch { return false; }
        });
        if (!player || player.isDestroyed()) return;
        const aianimalvibes = aianimalvibesFrames.length === 1;
        const expectedUrl = JSON.stringify(player.url);
        void player.executeJavaScript(`(() => {
          if (${aianimalvibes} && location.href !== ${expectedUrl}) return false;
          if (${aianimalvibes} &&
            (document.querySelectorAll('video').length !== 1 ||
              document.querySelectorAll('button[aria-label="playpause"]').length !== 1)) return false;
          const video = document.querySelector('video');
          const button = document.querySelector('button[aria-label="playpause"]');
          if ((!${aianimalvibes} && document.title !== 'LIVE NFL') || !video || !button || !video.paused) return false;
          const rect = video.getBoundingClientRect();
          if (rect.width < 240 || rect.height < 135) return false;
          if (${aianimalvibes}) {
            const videoStyle = getComputedStyle(video);
            if (videoStyle.display === 'none' || videoStyle.visibility === 'hidden') return false;
          }
          video.muted = true;
          button.click();
          void video.play().catch(() => {});
          return true;
        })()`).then(activated => {
          if (activated && active === current) { current.playerActivated = true; debug('activated named player'); }
        }).catch(() => {});
      },500);
      window.webContents.on('frame-created',() => {
        if (active !== current) return;
        let frames;
        try { frames = window.webContents.mainFrame.framesInSubtree.length; }
        catch { endActive(current,incomplete('ownership','frame-detached')); return; }
        current.network.frames(frames);
      });
      if(selection)window.webContents.on('did-frame-navigate',(_event,navigatedUrl,_code,_status,isMainFrame,processId,routingId)=>{
        if(active!==current||isMainFrame||!current.selection.playerUrl||
          navigatedUrl!==current.selection.playerUrl)return;
        const frame=webFrameMain.fromId(processId,routingId);
        try {
          const main=window.webContents.mainFrame;
          if(!frame||frame.parent!==main||current.selection.playerFrame||
            liveFramesInSubtree(main).filter(item=>item.parent===main&&item.url===navigatedUrl).length!==1){
            endActive(current,incomplete('ownership','ambiguous-player'));return;
          }
          current.selection.playerFrame=frame;
        } catch {endActive(current,incomplete('ownership','frame-detached'));}
      });
      const confirmSelection=valid=>{
        if(active!==current)return;
        if(!valid||window.webContents.getURL()!==(embeddedEventUrl||url)){
          endActive(current,incomplete('ownership','selection-changed'));
          return;
        }
        current.selectionConfirmed=true;
      };
      if(selection)window.webContents.on('dom-ready',()=>{
        if(active!==current||window.webContents.getURL()!==url||current.selection.playerUrl)return;
        void window.webContents.mainFrame.executeJavaScript('document.documentElement.outerHTML').then(html=>{
          if(active!==current||window.webContents.getURL()!==url)return;
          const event={id:selection.sourceEventId,url:selection.eventUrl};
          const player=publishedFreePlayer(html,event,url);
          if(player.kind!=='page'){endActive(current,incomplete('ownership','unrecognized-player'));return;}
          current.selection.playerUrl=player.url;
          if(player.url===url){
            current.selection.playerFrame=window.webContents.mainFrame;
            return window.webContents.mainFrame.executeJavaScript(`(() => {
              if(location.href!==${JSON.stringify(url)})return false;
              const roots=document.querySelectorAll('#se-player-root.se-player');
              if(roots.length!==1||roots[0].querySelector('iframe'))return false;
              for(const frame of document.querySelectorAll('iframe'))frame.remove();
              return true;
            })()`).then(confirmSelection);
          }
          const expected=JSON.stringify(player.url),page=JSON.stringify(url);
          return window.webContents.mainFrame.executeJavaScript(`(() => {
            if(location.href!==${page})return false;
            const roots=document.querySelectorAll('#se-player-root.se-player');
            if(roots.length!==1)return false;
            const frames=roots[0].querySelectorAll(':scope > iframe[src]');
            if(frames.length!==1||frames[0].src!==${expected})return false;
            for(const frame of document.querySelectorAll('iframe'))if(frame!==frames[0])frame.remove();
            const selected=frames[0].cloneNode(false);
            frames[0].replaceWith(selected);
            return true;
          })()`).then(confirmSelection);
        }).catch(()=>{if(active===current)endActive(current,incomplete('ownership','script-failed'));});
      });
      if(embeddedEventUrl)window.webContents.on('dom-ready',()=>{
        if(active!==current||window.webContents.getURL()!==embeddedEventUrl)return;
        const selectedUrl=JSON.stringify(url),eventUrl=JSON.stringify(embeddedEventUrl);
        const isNfl=embedding.kind==='nfl';
        const isDudestream=embedding.kind==='dudestream';
        const isPiratecat=embedding.kind==='piratecat';
        const isTrend8=embedding.kind==='trend';
        const isSportsbite=embedding.kind==='sportsbite';
        void window.webContents.executeJavaScript(`(() => {
          if(location.href!==${eventUrl})return false;
          if(${isPiratecat}){
            if(typeof window.openPreview!=='function')return false;
            window.openPreview(${selectedUrl});
            const overlays=document.querySelectorAll('#pcPrevOv');
            if(overlays.length!==1)return false;
            const bodies=overlays[0].querySelectorAll('.pcPrev-body');
            if(bodies.length!==1)return false;
            const frames=bodies[0].querySelectorAll('iframe');
            if(frames.length!==1||frames[0].getAttribute('src')!==${selectedUrl})return false;
            for(const frame of document.querySelectorAll('iframe'))if(frame!==frames[0])frame.remove();
            return true;
          }
          if(${isSportsbite}){
            for(const frame of document.querySelectorAll('iframe'))frame.remove();
            const frame=document.createElement('iframe');
            frame.src=${selectedUrl};frame.width='800';frame.height='450';frame.allowFullscreen=true;
            document.body.prepend(frame);
            return true;
          }
          if(${isNfl}){
            if(document.querySelector('.home__team-fixture-matche.fixture-active')?.href!==${eventUrl})return false;
          }else if(!${isTrend8}){
            const canonical=document.querySelector('link[rel="canonical"]')?.href;
            if(!canonical)return false;
            if(${isDudestream}&&canonical!==${eventUrl})return false;
            const canonicalUrl=new URL(canonical),eventUrl=new URL(${eventUrl});
            if(!['http:','https:'].includes(canonicalUrl.protocol)||canonicalUrl.hostname!==eventUrl.hostname||
              canonicalUrl.pathname!==eventUrl.pathname||canonicalUrl.search||canonicalUrl.hash)return false;
          }
          const templates=[],mounted=[];
          for(const script of document.querySelectorAll(${isNfl?"'.theatre1 script[type=\"text/template\"]'":"'script[type=\"text/template\"]'"})){
            const frames=new DOMParser().parseFromString(script.textContent,'text/html').querySelectorAll('iframe[src]');
            if(frames.length===1&&frames[0].getAttribute('src')===${selectedUrl})templates.push(frames[0].getAttribute('src'));
          }
          for(const frame of document.querySelectorAll(${isNfl?"'.theatre1 iframe[src]'":"'iframe[src]'"})){
            if(frame.getAttribute('src')===${selectedUrl})mounted.push(frame.getAttribute('src'));
          }
          if(${isNfl}?templates.length>1||mounted.length>1||templates.length+mounted.length===0:
            templates.length+mounted.length!==1)return false;
          for(const frame of document.querySelectorAll('iframe'))frame.remove();
          const frame=document.createElement('iframe');
          frame.src=templates[0]||mounted[0];frame.width='800';frame.height='450';frame.allowFullscreen=true;
          document.body.prepend(frame);
          return true;
        })()`).then(confirmSelection).catch(()=>{
          if(active===current)endActive(current,incomplete('ownership','script-failed'));
        });
      });
      window.on('closed',() => { if (active === current) { debug('window closed'); endActive(current,incomplete('capture','window-closed')); } });
    });
    return { promise, cancel: () => endActive(current,null),
      start: () => { if (active === current) void window.loadURL(embeddedEventUrl||url).catch(() => {}); } };
  }

  const start=()=>proxy.start();
  function stop() {
    if (active) endActive(active,null);
    proxy.stop();
  }
  return { start, stop, observe, busy: () => !!active,
    preemptProbe: () => {
      if (!active || active.purpose === 'playback') return false;
      endActive(active,{ deferred:true });
      return true;
    } };
}

function createSportsurgeObserver({ controlToken, port = 0, resolveAddress = pinnedAddress,diagnostics=createPlaybackDiagnostics() }) {
  const slots = Array.from({ length: OBSERVER_SLOTS },(_,index) => createObserverSlot(index,resolveAddress,diagnostics));
  const media = createObservedMedia({ pinAddress:resolveAddress,validateUrl:publicUrl,diagnostics });
  let appOrigin;
  const players=createIsolatedPlayers({diagnostics,pinAddress:resolveAddress,authorizeTarget:async target=>{
    if(!appOrigin)return false;
    try{return (await fetch(`${appOrigin}/api/internal/player`,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(45_000),
      headers:{'Content-Type':'application/json','x-sunday-control-token':controlToken},body:JSON.stringify(target)})).status===204;}catch{return false;}
  }});
  const verifier=createPlaybackVerifier({diagnostics,registerHost:window=>players.registerHost(window,appOrigin,'verification')});
  const sourcePages=createSourcePageReader({BrowserWindow,session,resolveAddress});
  const service = http.createServer(async (request,response) => {
    const release = request.method === 'DELETE' && /^\/(media|player|verify)\/([a-f0-9-]{36})$/.exec(request.url || '');
    if (!release && (request.method !== 'POST' || !['/observe','/media','/verify','/source-page','/player','/diagnostics'].includes(request.url))) { response.writeHead(404); response.end(); return; }
    if (!authorized(request.headers['x-sunday-control-token'],controlToken)) { response.writeHead(401); response.end(); return; }
    if (release) {
      if(release[1]==='media')media.close(release[2]);
      else if(release[1]==='player')await players.revoke(release[2]);
      else await verifier.revoke(release[2],0);
      response.writeHead(204); response.end(); return;
    }
    let operation;
    let closed = false;
    const onClose = () => { closed = true; operation?.cancel(); };
    response.once('close',onClose);
    let body = '';
    try {
      for await (const chunk of request) {
        body += chunk.toString('utf8');
        if (Buffer.byteLength(body) > 4096) { response.writeHead(413); response.end(); return; }
      }
      const input = JSON.parse(body);
      if(request.url==='/diagnostics'){
        response.off('close',onClose);
        response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
        response.end(JSON.stringify(diagnostics.snapshot()));return;
      }
      if(request.url==='/player'){
        const capability=await players.offer(input);
        if(closed){players.revoke(capability);return;}
        response.off('close',onClose);response.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
        response.end(JSON.stringify({capability}));return;
      }
      if(request.url==='/source-page') {
        if(!input||typeof input.url!=='string'||Object.keys(input).some(key=>key!=='url')) {response.writeHead(400);response.end();return;}
        const controller=new AbortController();
        operation={cancel:()=>controller.abort()};
        const result=await sourcePages.read(input.url,controller.signal);
        response.off('close',onClose);
        if(closed)return;
        response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
        response.end(JSON.stringify(result));
        return;
      }
      if(request.url==='/verify'){
        if(!input||typeof input.sessionId!=='string'||!/^[a-f0-9-]{36}$/i.test(input.sessionId)||
          typeof input.gameId!=='string'||input.gameId.length<1||input.gameId.length>100||
          typeof input.candidateId!=='string'||input.candidateId.length<1||input.candidateId.length>100||
          input.generation!==0||input.gameDay!==undefined&&!Number.isSafeInteger(input.gameDay)){
          response.writeHead(400);response.end();return;}
        operation=verifier.verify(input,AbortSignal.timeout(65_000));
        if(!operation){response.writeHead(429);response.end();return;}
        const result=await operation.result;
        response.off('close',onClose);
        if(closed)return;
        response.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});
        response.end(JSON.stringify(result));
        return;
      }
      if (request.url === '/media') {
        media.read(input?.capability,input?.url,input?.range,response);
        return;
      }
      const url = typeof input?.url === 'string' && publicUrl(input.url);
      const purpose = input?.purpose === undefined ? 'playback' : input.purpose;
      const embeddedEvent = input?.embeddedEventUrl === undefined ? undefined :
        typeof input.embeddedEventUrl === 'string' && publicUrl(input.embeddedEventUrl);
      const kind=embeddedEvent && url && input.embeddedEventUrl===embeddedEvent.href && input.url===url.href
        ? embeddedPlayerKind(embeddedEvent.href,url.href) : null;
      const embedding=kind?{url:embeddedEvent.href,kind}:undefined;
      const rawSelection=input?.selection;
      let selection;
      if(rawSelection?.kind==='streameast-server'&&
        typeof rawSelection.eventUrl==='string'&&typeof rawSelection.sourceEventId==='string'&&
        typeof rawSelection.serverId==='string'){
        const match=/^([a-z0-9-]+):(\d{1,12})$/.exec(rawSelection.sourceEventId);
        const league=match?.[1];
        const sourceEvent={id:rawSelection.sourceEventId,url:rawSelection.eventUrl,league};
        const original=league&&streameastEventUrl(rawSelection.eventUrl,league);
        const server=original&&streameastServerUrl(`${original}${rawSelection.serverId}`,sourceEvent);
        if(original===rawSelection.eventUrl&&server?.url===url?.href&&server.id===rawSelection.serverId)
          selection={kind:'streameast-server',eventUrl:original,sourceEventId:sourceEvent.id,
            serverId:server.id};
      }
      if (!url || purpose !== 'probe' && purpose !== 'playback' && purpose !== 'verification' ||
        input?.traceId!==undefined&&(typeof input.traceId!=='string'||!/^[a-f0-9]{64}$/.test(input.traceId)) ||
        input?.embeddedEventUrl !== undefined && !embedding ||
        rawSelection!==undefined && !selection || selection && embedding) {
        response.writeHead(400); response.end(); return;
      }
      const traceId=input.traceId??randomBytes(32).toString('hex');
      for (const slot of slots) {
        operation = slot.observe(url.href,purpose,embedding,selection,traceId);
        if (operation) break;
      }
      if (!operation && purpose === 'playback') {
        const victim = slots.find(slot => slot.preemptProbe());
        if (victim) operation = victim.observe(url.href,purpose,embedding,selection,traceId);
      }
      if (!operation) { response.writeHead(429); response.end(); return; }
      await resolveAddress((embeddedEvent||url).hostname,() => !closed);
      if (closed) return;
      operation.start();
      const result = await operation.promise;
      response.off('close',onClose);
      if (closed) return;
      if (result?.deferred) { response.writeHead(503); response.end(); return; }
      if (result?.kind === 'incomplete' || result?.kind === 'no-feed') {
        response.writeHead(result.kind === 'incomplete' ? 503 : 404,
          {'content-type':'application/json','cache-control':'no-store'});
        response.end(JSON.stringify(result));
        return;
      }
      if (result === null) { response.writeHead(404); response.end(); return; }
      const capability = await media.register(result,traceId);
      if (!capability) { response.writeHead(503); response.end(); return; }
      if (response.destroyed) { media.close(capability); return; }
      response.writeHead(200,{ 'content-type':'application/json', 'cache-control':'no-store' });
      response.end(JSON.stringify({url:result.url,referer:result.referer,userAgent:result.userAgent,capability,
        ...(['progressive','dash','flv','mpegts'].includes(result.kind)?{kind:result.kind}:{}),
        ...(result.player?{player:result.player}:{}),
        ...(result.transport ? {transport:result.transport} : {})}));
    } catch {
      operation?.cancel();
      if (!response.headersSent) response.writeHead(400);
      response.end();
    }
  });

  async function start() {
    try {
      for (const slot of slots) await slot.start();
      await new Promise((resolve,reject) => {
        service.once('error',reject);
        service.listen(port,'127.0.0.1',resolve);
      });
      return `http://127.0.0.1:${service.address().port}`;
    } catch (error) { stop(); throw error; }
  }
  function stop() {
    const cleanup=players.stop();
    verifier.stop();
    sourcePages.stop();
    media.stop();
    if (service.listening) service.close();
    for (const slot of slots) slot.stop();
    return cleanup;
  }
  return { start, stop,players,diagnosticsSnapshot:()=>diagnostics.snapshot(),configureVerifier(value){appOrigin=value;verifier.configure(value);} };
}

module.exports = { createSportsurgeObserver, embeddedPlayerKind, selectedInlinePlayer, createNavigationPolicy, publicNetworkUrl, observedPlayerFailure, offlinePlayerFrame, activatePublishedJwVideo, aianimalvibesPlayer, belongsToSelectedStreameastPlayer, selectedWikisportJwFrame, allowsSelectedStreameastNavigation, recognizedDlivePixelTransport, selectedPlayerEvidence,observedMediaKind };
