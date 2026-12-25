const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('sundaySettingsHost',Object.freeze({
  publish:value=>ipcRenderer.invoke('sunday-settings:publish',value),
  reply:value=>ipcRenderer.invoke('sunday-settings:reply',value),
  subscribe:listener=>{
    if(typeof listener!=='function')return ()=>{};
    const wrapped=(_event,value)=>listener(value);
    ipcRenderer.on('sunday-settings:action',wrapped);
    return()=>ipcRenderer.removeListener('sunday-settings:action',wrapped);
  },
}));

contextBridge.exposeInMainWorld('sundayPlayer',Object.freeze({
  mount:value=>ipcRenderer.invoke('sunday-player:mount',value),
  update:value=>ipcRenderer.invoke('sunday-player:update',value),
  control:value=>ipcRenderer.invoke('sunday-player:control',value),
  release:value=>ipcRenderer.invoke('sunday-player:release',value),
  subscribe:listener=>{
    if(typeof listener!=='function')return ()=>{};
    const wrapped=(_event,value)=>listener(value);
    ipcRenderer.on('sunday-player:state',wrapped);
    return ()=>ipcRenderer.removeListener('sunday-player:state',wrapped);
  },
}));

// These literals are duplicated in `desktop/update.cjs` because a sandboxed preload
// cannot require a sibling module. A typo cannot ship: `tests/packaged-desktop.mjs`
// calls the bridge end to end against the packaged app.
const CH = Object.freeze({
  status: 'sunday-update:status',
  get: 'sunday-update:get',
  check: 'sunday-update:check',
  download: 'sunday-update:download',
  install: 'sunday-update:install',
  setSource: 'sunday-update:set-source',
  setPreferences: 'sunday-update:set-preferences',
});

// The renderer never sees an Electron object, an IpcRendererEvent, or a Node error.
// Commands resolve with the resulting `UpdateStatus`; bad news is `state.kind` of
// `'failed'`. A rejection carries `error.name` of `'untrusted-sender'` or
// `'invalid-argument'` and nothing else â€” those are facts about the call, not about
// the update. The listener identity stays here, so the caller gets back its own
// unsubscribe closure and never holds the wrapper it is paired with.
contextBridge.exposeInMainWorld('sundayDesktop', Object.freeze({
  get: () => ipcRenderer.invoke(CH.get),
  setSource: (url) => ipcRenderer.invoke(CH.setSource, String(url ?? '')),
  // Only the two schedule fields, and only as their own types. The renderer never gets to
  // name a command here, so this cannot be used to reach anything else.
  setPreferences: (value) => ipcRenderer.invoke(CH.setPreferences, {
    ...(typeof value?.autoCheckEnabled === 'boolean' ? { autoCheckEnabled: value.autoCheckEnabled } : {}),
    ...(value?.checkFrequency === 'hourly' || value?.checkFrequency === 'daily' || value?.checkFrequency === 'weekly'
      ? { checkFrequency: value.checkFrequency } : {}),
  }),
  // `true` marks a manual check, which the main process rate-limits separately from the
  // automatic one. Omitting it made every manual check fail argument validation.
  check: (manual = true) => ipcRenderer.invoke(CH.check, manual === true),
  download: () => ipcRenderer.invoke(CH.download),
  install: () => ipcRenderer.invoke(CH.install),
  subscribe: (listener) => {
    if (typeof listener !== 'function') return () => {};
    const wrapped = (_event, status) => {
      // One throwing subscriber must not take down the main process publish loop.
      try { listener(status); } catch {}
    };
    ipcRenderer.on(CH.status, wrapped);
    return () => { ipcRenderer.removeListener(CH.status, wrapped); };
  },
}));
