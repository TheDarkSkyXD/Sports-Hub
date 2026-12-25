function selectedPlayerEvidence(page=document,computedStyle=getComputedStyle,controls,presentation) {
  const roots=Array.from(page.querySelectorAll('#player, .player, .jwplayer, .video-js, [data-player]:not(script)'));
  // A page that loaded Clappr builds its player shortly after; isolating anything else first would hide it for good.
  if(controls?.isolate&&typeof window.Clappr?.Player==='function'&&!roots.some(root=>root.matches('[data-player]')))return null;
  const elements=[...new Set(roots.length?roots.flatMap(root=>[
    ...(root.matches('video, iframe')?[root]:[]),...root.querySelectorAll('video, iframe'),
  ]):page.querySelectorAll('video, iframe'))];
  const clips=value=>['hidden','clip','scroll','auto'].includes(value);
  const visible=elements.filter(element=>{
    // Chat widgets sit beside the player at player size; they never own the video.
    if(element.tagName==='IFRAME'&&(!/^https?:\/\//i.test(element.src||'')||
      /^https:\/\/(?:st\.chatango\.com\/|www\.youtube\.com\/live_chat\?)/i.test(element.src)))return false;
    if(!element.isConnected||!element.checkVisibility({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true}))return false;
    const rect=element.getBoundingClientRect();
    let {left,right,top,bottom}=rect;
    for(let node=element;node;node=node.parentElement){
      const style=computedStyle(node);
      if(style.display==='none'||style.visibility==='hidden'||style.visibility==='collapse'||Number(style.opacity)===0)return false;
      if(node!==element&&node!==page.documentElement&&(clips(style.overflowX)||clips(style.overflowY))){
        const root=page.documentElement;
        const rootStyle=node===page.body&&root?.tagName==='HTML'?computedStyle(root):null;
        const viewportOverflow=rootStyle?.overflowX==='visible'&&rootStyle.overflowY==='visible'
          &&(!rootStyle.contain||rootStyle.contain==='none')&&(!style.contain||style.contain==='none');
        const clip=viewportOverflow?{left:0,top:0,right:root.clientWidth,bottom:root.clientHeight}:node.getBoundingClientRect();
        if(clips(style.overflowX)){left=Math.max(left,clip.left);right=Math.min(right,clip.right);}
        if(clips(style.overflowY)){top=Math.max(top,clip.top);bottom=Math.min(bottom,clip.bottom);}
      }
      if(right-left<240||bottom-top<135)return false;
    }
    return true;
  });
  // Display-ad frames beside a player do not request fullscreen; a player frame does.
  const players=visible.length>1?visible.filter(element=>element.tagName!=='IFRAME'||element.allowFullscreen||
    /(?:^|;)\s*fullscreen\b/i.test(element.allow)):visible;
  if(players.length!==1)return null;
  const element=players[0];
  // A click-to-start player waits with an empty video under its own Play button. Press it once, like a viewer would,
  // and keep the page whole until the video starts so the button and the player's setup stay reachable.
  const waiting=element.tagName==='VIDEO'&&element.readyState===0&&!element.currentSrc&&!element.getAttribute('src')&&
    !element.querySelectorAll('source[src]').length&&typeof window.Clappr?.Player!=='function';
  const pressed=Symbol.for('sunday.playButtonActivation');
  const start=controls&&!controls.command&&controls.playing!==false&&(controls.playing===true||controls.resume===true)&&
    !element[pressed]&&page.readyState!=='loading';
  if(start&&controls.jwPlayer){
    if(location.href===controls.jwPlayer&&element.tagName==='VIDEO'&&element.paused&&!element.ended&&
      typeof window.jwplayer==='function'){
      const player=window.jwplayer();
      if(player?.getContainer?.()?.contains(element)&&player.getState?.()==='idle'&&typeof player.play==='function'){
        element[pressed]=true;
        player.play(true);
      }
    }
  }else if(start&&waiting){
    const rect=element.getBoundingClientRect();
    const button=page.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2)?.closest('button, [role="button"]');
    if(button&&!button.disabled&&/^play$/i.test((button.getAttribute('aria-label')||button.textContent).trim())){
      element[pressed]=true;
      button.click();
    }
  }
  if(controls&&!controls.command&&element.tagName==='VIDEO'&&!element.ended&&page.pictureInPictureElement!==element&&
    element.readyState===0&&element.videoWidth===0&&element.videoHeight===0&&!element.currentSrc&&
    !element.getAttribute('src')&&!element.querySelectorAll('source[src]').length&&typeof window.Clappr?.Player==='function'){
    const root=element.closest('[data-player]');
    const media=root?.querySelectorAll('video, iframe');
    const posters=root?.querySelectorAll('.player-poster[data-poster] .play-wrapper[data-poster]');
    const activation=Symbol.for('sunday.clapprPosterActivation');
    if(media?.length===1&&media[0]===element&&posters?.length===1&&posters[0].closest('[data-player]')===root&&
      !element[activation]?.activated&&posters[0].isConnected){
      const poster=posters[0],previous=element[activation];
      const posterVisible=poster.checkVisibility({checkOpacity:true,checkVisibilityCSS:true,contentVisibilityAuto:true});
      let verified=posterVisible;
      if(!verified&&previous?.root===root&&previous.poster===poster&&previous.isolatedAncestor){
        const ancestors=[];
        for(let node=poster;node;node=node.parentElement)ancestors.push(node);
        verified=ancestors.includes(previous.isolatedAncestor)&&ancestors.every(node=>{
          const style=computedStyle(node);
          return (style.display!=='none'||node===previous.isolatedAncestor)&&style.visibility!=='hidden'&&
            style.visibility!=='collapse'&&Number(style.opacity)!==0&&style.contentVisibility!=='hidden';
        });
      }
      if(verified){
        const state=posterVisible?{root,poster,activated:false,isolatedAncestor:null}:previous;
        element[activation]=state;
        if(controls.isolate&&posterVisible){
          const ancestors=new Set();
          for(let node=element;node;node=node.parentElement)ancestors.add(node);
          for(let node=poster;node?.parentElement;node=node.parentElement){
            if(ancestors.has(node.parentElement)){state.isolatedAncestor=node;break;}
          }
        }
        if(controls.playing!==false&&(controls.playing===true||controls.resume===true)){
          state.activated=true;
          poster.click();
        }
      }
    }
  }
  if(controls?.isolate&&!waiting){
    page.documentElement.inert=true;
    if(element.tagName==='VIDEO')element.controls=false;
    for(let node=element;node?.parentElement;node=node.parentElement){
      for(const sibling of node.parentElement.children)if(sibling!==node&&sibling.tagName!=='SCRIPT'&&sibling.tagName!=='STYLE')
        sibling.style.setProperty('display','none','important');
      // A container sized by the player collapses once the player is fixed; it must not clip what it held.
      node.parentElement.style.setProperty('overflow','visible','important');
    }
    for(const [name,value] of Object.entries({position:'fixed',inset:'0',width:'100vw',height:'100vh',margin:'0',zIndex:'2147483647',objectFit:'contain'}))
      element.style.setProperty(name.replace(/[A-Z]/g,letter=>`-${letter.toLowerCase()}`),value,'important');
  }
  if(controls&&element.tagName==='VIDEO'){
    if(controls.command&&presentation)return Promise.resolve(presentation(element,page,window,controls.command)).then(value=>({kind:'control',...value}));
    if(typeof controls.volume==='number')element.volume=controls.volume;
    if(typeof controls.audible==='boolean')element.muted=!controls.audible;
    if((controls.playing===true||controls.resume===true&&!element.ended&&page.pictureInPictureElement!==element)&&element.paused)void element.play().catch(()=>{});
    else if(controls.playing===false&&!element.paused)element.pause();
    const quality=element.getVideoPlaybackQuality?.();
    return {kind:'video',time:element.currentTime,frames:quality?quality.totalVideoFrames-quality.droppedVideoFrames:0,
      width:element.videoWidth,height:element.videoHeight,playing:!element.paused&&!element.seeking&&element.readyState>=2,
      ended:element.ended,seeking:element.seeking,
      ...(presentation?{presentation:presentation(element,page,window)}:{})};
  }
  const address=value=>{
    try{const url=new URL(value,page.baseURI);return url.protocol==='https:'?url.href:null;}catch{return null;}
  };
  if(element.tagName==='IFRAME')return {kind:'frame',url:address(element.src)};
  const sources=new Set();
  const add=value=>{if(typeof value==='string'&&value){const url=address(value);if(url)sources.add(url);}};
  add(element.currentSrc||element.src);
  let jwSource=null,loaderConfigured=false;
  if(typeof window.jwplayer==='function'){
    try{
      const player=window.jwplayer(),container=player?.getContainer?.();
      const config=player?.getConfig?.(),item=player?.getPlaylistItem?.();
      if(container?.contains(element)){
        add(item?.file);
        if(typeof config?.file==='string'&&config.file===item?.file){
          jwSource=address(config.file);
          loaderConfigured=typeof LiveLoader==='function'&&config?.hlsjsConfig?.loader===LiveLoader;
        }
      }
    }catch{}
  }
  // Pages keep their hls.js instance under any global name; only plain data properties are read, so no getter runs.
  for(const key of Object.keys(window)){
    try{
      const value=Object.getOwnPropertyDescriptor(window,key)?.value;
      if(value?.media===element)add(value.url);
    }catch{}
  }
  if(typeof window.flowplayer==='function'){
    try{const root=element.closest('.flowplayer');if(root)add(window.flowplayer(root)?.video?.src);}catch{}
  }
  let adaptive=window.player;
  try{if(typeof player!=='undefined')adaptive=player;}catch{}
  try{if(adaptive?.getMediaElement?.()===element)add(adaptive.getAssetUri?.());}catch{}
  const clappr=adaptive?.core?.activePlayback;
  if(clappr?.el===element||clappr?.el?.contains(element))add(adaptive.options?.source);
  if(typeof window.videojs?.getPlayers==='function'){
    for(const player of Object.values(window.videojs.getPlayers()).slice(0,16)){
      try{if(player?.el?.()?.contains(element))add(player.currentSource?.()?.src);}catch{}
    }
  }
  return {kind:'media',sources:[...sources],jwSource,loaderConfigured};
}

module.exports={selectedPlayerEvidence};
