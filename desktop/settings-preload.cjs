const {contextBridge,ipcRenderer}=require('electron');

contextBridge.exposeInMainWorld('sundaySettings',Object.freeze({
  ready:()=>ipcRenderer.invoke('sunday-settings:ready'),
  dispatch:value=>ipcRenderer.invoke('sunday-settings:dispatch',value),
  subscribe:listener=>{
    if(typeof listener!=='function')return ()=>{};
    const wrapped=(_event,value)=>listener(value);
    ipcRenderer.on('sunday-settings:state',wrapped);
    return()=>ipcRenderer.removeListener('sunday-settings:state',wrapped);
  },
}));

contextBridge.exposeInMainWorld('sundayDesktop',Object.freeze({
  get:()=>ipcRenderer.invoke('sunday-update:get'),
  check:(manual=true)=>ipcRenderer.invoke('sunday-update:check',manual===true),
  download:()=>ipcRenderer.invoke('sunday-update:download'),
  install:()=>ipcRenderer.invoke('sunday-update:install'),
  setSource:url=>ipcRenderer.invoke('sunday-update:set-source',String(url??'')),
  setPreferences:value=>ipcRenderer.invoke('sunday-update:set-preferences',{
    ...(typeof value?.autoCheckEnabled==='boolean'?{autoCheckEnabled:value.autoCheckEnabled}:{}),
    ...(['hourly','daily','weekly'].includes(value?.checkFrequency)?{checkFrequency:value.checkFrequency}:{}),
  }),
  subscribe:listener=>{
    if(typeof listener!=='function')return ()=>{};
    const wrapped=(_event,value)=>listener(value);
    ipcRenderer.on('sunday-update:status',wrapped);
    return()=>ipcRenderer.removeListener('sunday-update:status',wrapped);
  },
}));
