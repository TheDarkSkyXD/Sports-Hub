const {nativePlayback}=require('../native/collector/bridge.cjs');

function playerDocument(value){
  return typeof value==='string'&&nativePlayback().isPlayerDocument(value)?new URL(value):null;
}

// Player pages that stream from one server which drops sessions past a per-address limit.
const LIMITED_SERVERS=[{server:'ehgembxe.cfd',sessions:2,origins:['https://flyembed.sbs','https://mygoodtv.cfd']}];
function limitedPlayerServer(value){
  const origin=playerDocument(value)?.origin;
  return LIMITED_SERVERS.find(item=>item.origins.includes(origin))??null;
}

// StreamEast signs a fresh browser in by redirecting through its auth host and back to the same server page.
function playerHandoff(value,playerUrl){
  const player=playerDocument(playerUrl);
  if(player?.origin!=='https://v2.streameast.ga')return false;
  let url;try{url=new URL(value);}catch{return false;}
  if(url.port||url.username||url.password||url.hash||url.href!==value)return false;
  const keys=[...url.searchParams.keys()];
  if(url.origin==='https://auth.streamea.st'&&url.pathname==='/SsoHandoff.php')
    return keys.join(',')==='h,p'&&url.searchParams.get('h')===player.hostname&&url.searchParams.get('p')===player.pathname;
  if(url.origin===player.origin&&url.pathname==='/connect.php')
    return keys.join(',')==='redirect'&&url.searchParams.get('redirect')===player.pathname;
  return false;
}

// A selected player iframe may move within its own origin after loading, e.g. to a tokenized playlist page,
// or redirect from one known player document to another.
function selectedFrameUrl(selected,actual){
  return typeof selected==='string'&&typeof actual==='string'&&nativePlayback().selectedFrameUrl(selected,actual);
}

// StreamEast server pages are full site pages; below desktop width they push the player out of a small view.
function needsDesktopViewport(value){
  return playerDocument(value)?.origin==='https://v2.streameast.ga';
}

module.exports={playerDocument,playerHandoff,needsDesktopViewport,selectedFrameUrl,limitedPlayerServer};
