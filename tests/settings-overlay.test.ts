import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import test from 'node:test';

const require=createRequire(import.meta.url);
const {createSettingsOverlay}=require('../desktop/settings-overlay.cjs');
const {createPlayerChrome}=require('../desktop/player-chrome.cjs');
const origin='http://127.0.0.1:3187';
const snapshot={tab:'general',spoilers:false,showGameDayHeader:false,volume:70,defaultQuality:'auto',
  retention:{minutes:1440,available:true},selected:[],games:[]};

function fixture(){
  class Contents extends EventEmitter{
    mainFrame={url:origin+'/'};session={};closed=false;sent:{channel:string;value:unknown}[]=[];focuses=0;
    isDestroyed(){return this.closed;}
    send(channel:string,value:unknown){this.sent.push({channel,value});}
    focus(){this.focuses++;}
    setWindowOpenHandler(){}
    loadURL(url:string){this.mainFrame.url=url;return navigation;}
    close(){this.closed=true;this.emit('destroyed');}
  }
  let loaded=()=>{};
  const navigation=new Promise<void>(resolve=>{loaded=resolve;});
  class View{
    webContents=new Contents();visible=false;bounds={x:0,y:0,width:0,height:0};background='';
    setVisible(value:boolean){this.visible=value;}
    getVisible(){return this.visible;}
    setBounds(value:typeof this.bounds){this.bounds=value;}
    setBackgroundColor(value:string){this.background=value;}
  }
  const contents=new Contents();
  const window=Object.assign(new EventEmitter(),{webContents:contents,closed:false,
    size:{x:0,y:0,width:1200,height:800},isDestroyed(){return this.closed;},
    getContentBounds(){return this.size;},
    contentView:{children:[] as object[],addChildView(view:object){this.children=this.children.filter(item=>item!==view);this.children.push(view);},
      removeChildView(view:object){this.children=this.children.filter(item=>item!==view);}}});
  const handlers=new Map<string,(event:object,value?:unknown)=>Promise<unknown>|unknown>();
  const ipcMain={handle(channel:string,handler:(event:object,value?:unknown)=>Promise<unknown>|unknown){handlers.set(channel,handler);},
    removeHandler(channel:string){handlers.delete(channel);}};
  const views:View[]=[];
  let registrations=0;
  const controller=createSettingsOverlay({window,origin,ipcMain,createView:()=>{const view=new View();views.push(view);return view;},
    registerUi:()=>{registrations++;return()=>{registrations--;};}});
  const hostEvent={sender:contents,senderFrame:contents.mainFrame};
  const event=()=>({sender:views[0].webContents,senderFrame:views[0].webContents.mainFrame});
  const invoke=(channel:string,value?:unknown,from=hostEvent)=>Promise.resolve().then(()=>handlers.get('sunday-settings:'+channel)?.(from,value));
  const open=()=>invoke('publish',snapshot);
  const finish=async()=>{loaded();await navigation;await Promise.resolve();};
  return {window,contents,views,handlers,controller,event,invoke,open,finish,registrations:()=>registrations};
}

test('Settings stays above late players and controls without hiding or muting the player',async()=>{
  const h=fixture();
  assert.equal(h.views.length,0);
  await h.open();
  const view=h.views[0];assert.equal(view.visible,false);
  await h.invoke('ready',undefined,h.event());assert.equal(view.visible,false);
  await h.finish();assert.equal(view.visible,true);assert.equal(view.background,'#00000000');
  const player={visible:true,muted:false};h.window.contentView.addChildView(player);
  const chrome=createPlayerChrome({createView:()=>{throw new Error('No controls needed');},ipcMain:{},isCurrent:()=>false,act:()=>{}});
  chrome.raise({window:h.window});
  assert.equal(h.window.contentView.children.at(-1),view);
  assert.deepEqual(player,{visible:true,muted:false});
  h.window.size={x:25,y:30,width:980,height:650};h.window.emit('resize');
  assert.deepEqual(view.bounds,{x:0,y:0,width:980,height:650});
  await h.invoke('publish',null);
  assert.equal(view.visible,false);assert.equal(h.contents.focuses,1);
  await h.open();assert.equal(h.views.length,1);assert.equal(view.visible,true);
  h.controller.destroy();assert.equal(view.webContents.closed,true);assert.equal(h.handlers.size,0);assert.equal(h.registrations(),0);
});

test('closing during navigation or a late ready handshake cannot reveal a closed Settings view',async()=>{
  const h=fixture();await h.open();await h.invoke('publish',null);await h.finish();
  assert.equal(await h.invoke('ready',undefined,h.event()),null);assert.equal(h.views[0].visible,false);
  await h.open();assert.equal(h.views[0].visible,true);
  h.contents.emit('did-start-navigation',{},origin+'/',false,true);
  assert.equal(h.views[0].visible,false);
  await assert.rejects(h.invoke('ready',undefined,h.event()));h.controller.destroy();
});

test('Settings accepts exact local main-frame senders and binds actions and replies to each opening',async()=>{
  const h=fixture();await h.open();await h.finish();
  const ready=await h.invoke('ready',undefined,h.event()) as {binding:string};
  const action={kind:'set-retention',minutes:30};
  const pending=h.invoke('dispatch',{binding:ready.binding,action},h.event());
  await new Promise(resolve=>setImmediate(resolve));
  const request=h.contents.sent.at(-1)?.value as {id:string;binding:string;action:unknown};
  assert.deepEqual(request.action,action);
  await h.invoke('reply',{id:request.id,binding:ready.binding,result:{kind:'applied'}});
  assert.deepEqual(await pending,{kind:'applied'});
  await assert.rejects(h.invoke('dispatch',{binding:ready.binding,action:{kind:'set-volume',volume:200}},h.event()));
  await assert.rejects(h.invoke('dispatch',{binding:ready.binding,action},{sender:h.views[0].webContents,senderFrame:{url:origin+'/room-settings'}}));
  h.views[0].webContents.mainFrame.url=origin+'/room-settings?other=true';
  await assert.rejects(h.invoke('ready',undefined,h.event()));
  h.views[0].webContents.mainFrame.url=origin+'/room-settings';
  const stale=h.invoke('dispatch',{binding:ready.binding,action},h.event());
  const rejected=assert.rejects(stale);
  await new Promise(resolve=>setImmediate(resolve));await h.invoke('publish',null);await rejected;await h.open();
  await assert.rejects(h.invoke('dispatch',{binding:ready.binding,action},h.event()));
  await assert.rejects(h.invoke('publish',{...snapshot,unexpected:true}));
  h.controller.destroy();
});
