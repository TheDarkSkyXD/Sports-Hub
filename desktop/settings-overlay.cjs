const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {SettingsSnapshotSchema,SettingsDispatchSchema,SettingsReplySchema}=require('../lib/desktop-settings-contract.cjs');
const {registerWindowOverlay,raiseWindowOverlay}=require('./window-ui.cjs');

function createSettingsOverlay({window,origin,ipcMain,createView,registerUi,configureContents}){
  const host=window.webContents,url=`${origin}/room-settings`,pending=new Map();
  let entry=null,current=null,stopped=false;
  const unavailable=()=>new Error('Room settings are unavailable.');
  function hostSender(event){
    if(stopped||window.isDestroyed()||host.isDestroyed()||event.sender!==host||event.senderFrame!==host.mainFrame||host.mainFrame.url!==`${origin}/`)throw unavailable();
  }
  function trusted(event){
    return !stopped&&!!entry&&!!current&&entry.loaded&&entry.ready&&!window.isDestroyed()&&!entry.contents.isDestroyed()&&
      event.sender===entry.contents&&event.senderFrame===entry.contents.mainFrame&&event.senderFrame.url===url;
  }
  function send(){if(entry?.loaded&&!entry.contents.isDestroyed())entry.contents.send('sunday-settings:state',current);}
  function display(){
    if(!entry||window.isDestroyed())return;
    const visible=!stopped&&!!current&&entry.loaded&&entry.ready;
    entry.view.setVisible(visible);
    if(visible)raiseWindowOverlay(window);
  }
  function resize(){
    if(!entry||window.isDestroyed())return;
    const {width,height}=window.getContentBounds();entry.view.setBounds({x:0,y:0,width,height});
  }
  function cancelPending(){
    for(const request of pending.values()){clearTimeout(request.timer);request.reject(unavailable());}
    pending.clear();
  }
  function close(restoreFocus=true){
    const wasOpen=!!current;current=null;cancelPending();display();send();
    if(wasOpen&&restoreFocus&&!window.isDestroyed()&&!host.isDestroyed())host.focus();
  }
  function disposeView(){
    const previous=entry;if(!previous)return;
    entry=null;previous.unregisterOrder();previous.unregisterUi();
    if(!window.isDestroyed())window.contentView.removeChildView(previous.view);
    if(!previous.contents.isDestroyed())previous.contents.close();
  }
  function create(){
    const view=createView({session:host.session,preload:path.join(__dirname,'settings-preload.cjs'),sandbox:true,contextIsolation:true,
      nodeIntegration:false,webSecurity:true,disableDialogs:true,backgroundThrottling:true});
    const contents=view.webContents;
    const next={view,contents,loaded:false,ready:false,unregisterOrder:registerWindowOverlay(window,view),unregisterUi:registerUi(contents,origin)};
    entry=next;view.setBackgroundColor('#00000000');view.setVisible(false);resize();
    contents.setWindowOpenHandler(()=>({action:'deny'}));
    configureContents?.(contents);
    for(const name of ['will-navigate','will-redirect','will-frame-navigate'])contents.on(name,(event,destination)=>{
      if(event.isMainFrame!==false&&(event.url||destination)!==url)event.preventDefault();
    });
    contents.on('will-attach-webview',event=>event.preventDefault());
    contents.on('did-start-navigation',(_event,_url,inPlace,main)=>{
      if(main&&!inPlace&&entry===next){next.loaded=false;next.ready=false;display();cancelPending();}
    });
    const loaded=()=>{
      if(stopped||entry!==next||contents.isDestroyed()||contents.mainFrame.url!==url||next.loaded)return;
      next.loaded=true;send();display();if(current&&next.ready)contents.focus();
    };
    contents.on('did-finish-load',loaded);
    const failed=()=>{if(entry===next){close();disposeView();host.send('sunday-settings:action',{kind:'unavailable'});}};
    contents.on('render-process-gone',failed);contents.once('destroyed',failed);
    window.contentView.addChildView(view);
    void contents.loadURL(url).then(loaded).catch(failed);
  }
  const handlers={
    publish(event,input){
      hostSender(event);
      if(input===null){close();return;}
      if(JSON.stringify(input)?.length>1024*1024)throw unavailable();
      const parsed=SettingsSnapshotSchema.safeParse(input);if(!parsed.success)throw unavailable();
      const opening=!current;
      if(opening)current={binding:randomUUID(),settings:parsed.data};else current={...current,settings:parsed.data};
      if(!entry)create();
      send();display();if(opening&&entry.loaded&&entry.ready)entry.contents.focus();
    },
    ready(event){
      if(stopped||!entry||event.sender!==entry.contents||event.senderFrame!==entry.contents.mainFrame||event.senderFrame.url!==url)throw unavailable();
      entry.ready=true;display();if(current&&entry.loaded)entry.contents.focus();return current;
    },
    dispatch(event,input){
      if(!trusted(event))throw unavailable();
      const parsed=SettingsDispatchSchema.safeParse(input);
      if(!parsed.success||parsed.data.binding!==current.binding||pending.size>=32)throw unavailable();
      const id=randomUUID(),binding=current.binding;
      return new Promise((resolve,reject)=>{
        const timer=setTimeout(()=>{pending.delete(id);reject(unavailable());},20000);timer.unref?.();
        pending.set(id,{binding,resolve,reject,timer});
        host.send('sunday-settings:action',{id,binding,action:parsed.data.action});
      });
    },
    reply(event,input){
      hostSender(event);const parsed=SettingsReplySchema.safeParse(input);if(!parsed.success)throw unavailable();
      const request=pending.get(parsed.data.id);
      if(!request||request.binding!==parsed.data.binding||current?.binding!==request.binding)throw unavailable();
      clearTimeout(request.timer);pending.delete(parsed.data.id);request.resolve(parsed.data.result);
    },
  };
  for(const [name,handler] of Object.entries(handlers))ipcMain.handle(`sunday-settings:${name}`,handler);
  const navigated=(_event,_url,inPlace,main)=>{if(main&&!inPlace){close(false);disposeView();}};
  function destroy(){
    if(stopped)return;close(false);stopped=true;disposeView();
    window.removeListener('resize',resize);window.removeListener('closed',destroy);host.removeListener('did-start-navigation',navigated);
    for(const name of Object.keys(handlers))ipcMain.removeHandler(`sunday-settings:${name}`);
  }
  window.on('resize',resize);window.once('closed',destroy);host.on('did-start-navigation',navigated);
  return {trusted,destroy,dismiss:()=>{close();if(!host.isDestroyed())host.send('sunday-settings:action',{kind:'closed'});},
    broadcast:(channel,value)=>{if(current&&entry?.loaded&&entry.ready&&!entry.contents.isDestroyed())entry.contents.send(channel,value);}};
}

module.exports={createSettingsOverlay};
