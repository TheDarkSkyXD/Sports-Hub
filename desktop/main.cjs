require('./closed-stdio.cjs');
const { app, autoUpdater, BrowserWindow, WebContentsView, Menu, clipboard, dialog, ipcMain, shell, powerMonitor, Notification, session } = require('electron');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');
const { localServerPort } = require('./port.cjs');
const { createLocalServer } = require('./local-server.cjs');
const { createSportsurgeCollector } = require('./sportsurge-collector.cjs');
const { createSportsurgeObserver } = require('./sportsurge-observer.cjs');
const { createStreameastCollector } = require('./streameast-collector.cjs');
const { CH, createUpdateService, selectUpdateFeedUrl, defaultUpdateFeedUrl } = require('./update.cjs');
const { DesktopNsisUpdater } = require('./nsis-updater.cjs');
const {createSettingsOverlay}=require('./settings-overlay.cjs');
const {installSessionSecurity,allowedProjectLink,registerTrustedUi,feedLinkRequest,openFeedLink}=require('./security.cjs');

app.commandLine.appendSwitch('ignore-connections-limit','127.0.0.1,localhost');
installSessionSecurity({app,session});

app.setName('Sunday Room');
const appId = app.isPackaged ? 'com.sundayroom.desktop' : 'com.sundayroom.desktop.dev';
if (process.platform === 'win32') app.setAppUserModelId(appId);

// The version the installer will carry, read from the manifest. On an unpackaged run
// `app.getVersion()` returns Electron's own version, which is not what a user should read
// in the update panel.
function packagedVersion() {
  try { return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version; }
  catch { return '0.0.0'; }
}

// electron-updater skips every check when the app is not packaged unless
// `forceDevUpdateConfig` is set. Setting it and then pointing the feed at the same URL is
// what lets a development build exercise the real updater; without it every check silently
// returns without a request, which looks like "up to date" rather than an error.
function configureDevelopmentUpdater(updater, feedUrl) {
  updater.forceDevUpdateConfig=true;
  updater.setFeedURL({ provider:'generic', url:feedUrl });
}

// A release found while the app is in the background has to reach the person, not just the
// window. The in-app popup only helps if they happen to be looking at it, and a window
// behind something else is not looking, so a system notification carries it. Skipped when
// the window already has focus, because then the popup is in front of them already.
let announcedVersion = null;
function announceUpdate(version) {
  if (announcedVersion === version || !Notification.isSupported()) return;
  announcedVersion = version;
  if (win && !win.isDestroyed() && win.isFocused()) return;
  try {
    const notification = new Notification({
      title: `Sunday Room ${version} is available`,
      body: 'Open Sunday Room to install it, or check Room settings to see what changed.',
      silent: true,
    });
    notification.on('click', () => {
      if (!win || win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });
    notification.show();
  } catch (error) {
    // A notification is a courtesy. Failing to raise one must not take down the updater.
    try {
      fs.mkdirSync(logDir,{recursive:true});
      fs.appendFileSync(path.join(logDir,'updates.log'),`update: could not announce ${version}: ${String(error)}\n`);
    } catch {}
  }
}
const root = app.isPackaged ? path.join(process.resourcesPath,'server') : path.resolve(__dirname,'..');
const serverMode = app.isPackaged ? 'packaged' : process.argv.includes('--dev') || process.env.SUNDAY_ROOM_FORCE_DEV === '1' ? 'dev' : 'compiled';
const logDir = app.isPackaged ? path.join(app.getPath('userData'),'logs') : path.join(root,'.desktop-runtime');
let win;
let localServer;
let localServerReady = false;
let origin;
let sportsurgeCollector;
let sportsurgeObserver;
let streameastCollector;
let update;
let settingsOverlay;
const controlToken = randomUUID();
let runtimeStop = { kind: 'running' };
let mainFrameFailed = false;
let reloadingMainFrame = false;
const singleInstance = app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
app.on('second-instance',() => {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
});

function trusted(event) {
  if(settingsOverlay?.trusted(event))return true;
  if (!win || win.isDestroyed()) return false;
  if (event.sender !== win.webContents) return false;
  if (event.senderFrame !== win.webContents.mainFrame) return false;
  try { return new URL(event.senderFrame.url).origin === origin; } catch { return false; }
}

function restoreMainFrame(replaced = false) {
  if (reloadingMainFrame || !win || win.isDestroyed() || runtimeStop.kind !== 'running') return;
  if (!mainFrameFailed) {
    // The dev server can exit after sending HTML but before serving the room scripts.
    if (replaced && serverMode === 'dev') win.webContents.reload();
    return;
  }
  mainFrameFailed = false;
  reloadingMainFrame = true;
  void win.loadURL(origin).catch(() => { mainFrameFailed = true; }).finally(() => { reloadingMainFrame = false; });
}

async function startServer(observerOrigin) {
  const port = await localServerPort();
  origin = `http://127.0.0.1:${port}`;
  localServer = createLocalServer({
    root, origin, port, userData:app.getPath('userData'), controlToken, observerOrigin, mode:serverMode, logDir,
    onReady:() => {
      sportsurgeCollector?.requestSweep();
      streameastCollector?.requestSweep();
      restoreMainFrame(localServerReady);
    },
    onHealthy:restoreMainFrame,
  });
  await localServer.start();
  localServerReady = true;
}

app.whenReady().then(async () => {
  if (!singleInstance) return;
  let observerOrigin;
  try {
    sportsurgeObserver=createSportsurgeObserver({controlToken});
    observerOrigin=await sportsurgeObserver.start();
  } catch (error) {
    sportsurgeObserver?.stop();
    sportsurgeObserver=undefined;
    try {
      fs.mkdirSync(logDir,{recursive:true});
      fs.appendFileSync(path.join(logDir,'startup.log'),`Sportsurge observer unavailable: ${error}\n`);
    } catch {}
  }
  await startServer(observerOrigin);
  sportsurgeObserver?.configureVerifier?.(origin);
  sportsurgeCollector=createSportsurgeCollector({origin,controlToken});
  sportsurgeCollector.start();
  streameastCollector=createStreameastCollector({origin,controlToken});
  streameastCollector.start();
  win = new BrowserWindow({
    title:'Sunday Room',width:1500,height:1060,minWidth:900,minHeight:650,
    backgroundColor:'#101114',autoHideMenuBar:true,show:true,
    icon:path.join(__dirname,'icons','sunday-room.png'),
    webPreferences:{preload:path.join(__dirname,'preload.cjs'),contextIsolation:true,sandbox:true,nodeIntegration:false,webSecurity:true,disableDialogs:true,backgroundThrottling:false},
  });
  if (process.platform === 'win32') {
    const quote = value => `"${value}"`;
    win.setAppDetails({
      appId,
      appIconPath: process.execPath,
      relaunchCommand: app.isPackaged ? quote(process.execPath) : `${quote(process.execPath)} ${quote(path.join(__dirname, 'main.cjs'))}${serverMode === 'dev' ? ' --dev' : ''}`,
      relaunchDisplayName: 'Sunday Room',
    });
  }
  win.show();
  win.focus();
  const feedLinkFailure=()=>{
    if(win&&!win.isDestroyed())void dialog.showMessageBox(win,{type:'error',message:'This feed link is unavailable.',detail:'The source may have changed. Try again later.'});
  };
  function configureUiLinks(contents){
  contents.setWindowOpenHandler(({url}) => {
    if(allowedProjectLink(url,[defaultUpdateFeedUrl,update?.snapshot().source?.url]))void shell.openExternal(url).catch(()=>{});
    else void openFeedLink(url,origin,address=>shell.openExternal(address)).catch(feedLinkFailure);
    return {action:'deny'};
  });
  contents.on('context-menu',(_event,params)=>{
    const items=[];
    if(feedLinkRequest(params.linkURL,origin))items.push({id:'copy-feed-link',label:'Copy feed link',
      click:()=>void openFeedLink(params.linkURL,origin,address=>clipboard.writeText(address)).catch(feedLinkFailure)});
    if(params.selectionText.trim()){
      if(items.length)items.push({type:'separator'});
      items.push({role:'copy'});
    }
    if(items.length)Menu.buildFromTemplate(items).popup({window:win});
  });
  }
  configureUiLinks(win.webContents);
  settingsOverlay=createSettingsOverlay({window:win,origin,ipcMain,registerUi:registerTrustedUi,configureContents:configureUiLinks,
    createView:webPreferences=>new WebContentsView({webPreferences})});
  win.webContents.on('will-navigate',(event,url) => { if (new URL(url).origin !== origin) event.preventDefault(); });
  win.webContents.on('did-fail-load',(_event,code,_description,url,isMainFrame) => {
    if (isMainFrame && code !== -3 && url === `${origin}/`) mainFrameFailed = true;
  });
  win.on('close', event => {
    if (update?.snapshot().state?.kind === 'installing' && runtimeStop.kind !== 'exiting') event.preventDefault();
  });
  sportsurgeObserver?.players.registerHost(win,origin,'viewing');
  win.once('closed',registerTrustedUi(win.webContents,origin));
  for(const action of ['mount','update','control','release'])ipcMain.handle(`sunday-player:${action}`,async(event,value)=>{
    if(!sportsurgeObserver)throw new Error('Player is unavailable');
    try{const result=await sportsurgeObserver.players[action](event,value);return action==='control'?result:{kind:'ready'};}
    catch(error){if(error.name==='PlayerCapacityError')return {kind:'capacity'};throw new Error('Player is unavailable');}
  });
  win.on('closed',() => { win=undefined; app.quit(); });
  powerMonitor.on('resume',() => { if (runtimeStop.kind === 'running') { void localServer?.checkNow(); sportsurgeCollector?.requestSweep(); streameastCollector?.requestSweep(); } });
  const updater=new DesktopNsisUpdater();
  const currentVersion=app.isPackaged?app.getVersion():packagedVersion();
  // An unpackaged Electron process reports Electron's version to NsisUpdater.
  if (!app.isPackaged) updater.currentVersion=new updater.currentVersion.constructor(currentVersion);
  // Nothing downloads until a person asks. `autoDownload=false` is what keeps a check from
  // pulling 120 MB the moment the app opens.
  updater.autoDownload=false;
  updater.disableDifferentialDownload=true;
  // A downloaded update installs on quit, so closing the app after a download still lands
  // it. The explicit Install button is not the only path.
  updater.autoInstallOnAppQuit=true;
  updater.logger={...console,info:()=>{},debug:()=>{}};
  // electron-updater declares this but never sets it. Without it the installer runs
  // without `/D=`, and `desktop/installer.nsh` cannot restore the install directory, so
  // the next launch looks like a fresh install.
  updater.installDirectory=path.dirname(process.execPath);
  const feedUrl=selectUpdateFeedUrl(app.isPackaged,process.env.SUNDAY_ROOM_UPDATE_SOURCE);
  if (!app.isPackaged) configureDevelopmentUpdater(updater,feedUrl);
  else updater.setFeedURL({ provider:'generic', url:feedUrl });
  update=createUpdateService({
    currentVersion,userDataDir:app.getPath('userData'),
    isPackaged:app.isPackaged,platform:process.platform,updater,trusted,feedUrl,
    prepareInstall: async () => {
      settingsOverlay?.dismiss();
      await waitForUpdateScreen();
      await stopApplicationWork();
    },
    broadcast:status=>{
      if (win && !win.isDestroyed()) win.webContents.send(CH.status,status);
      settingsOverlay?.broadcast(CH.status,status);
      if (status.state.kind === 'available' && status.state.release) announceUpdate(status.state.release.version);
    },
    log:message=>{ try { fs.mkdirSync(logDir,{recursive:true}); fs.appendFileSync(path.join(logDir,'updates.log'),`${message}\n`); } catch {} },
  });
  ipcMain.handle(CH.get,update.invoke('get'));
  ipcMain.handle(CH.check,update.invoke('check'));
  ipcMain.handle(CH.download,update.invoke('download'));
  ipcMain.handle(CH.install,update.invoke('install'));
  ipcMain.handle(CH.setSource,update.invoke('setSource'));
  ipcMain.handle(CH.setPreferences,update.invoke('setPreferences'));
  update.start();
  await win.loadURL(origin).catch(() => { mainFrameFailed = true; });
}).catch(async error => {
  if (runtimeStop.kind !== 'running') return;
  try {
    fs.mkdirSync(logDir,{recursive:true});
    fs.appendFileSync(path.join(logDir,'startup.log'),String(error)+'\n');
  } catch {}
  try { dialog.showErrorBox('Sunday Room could not start',String(error)); } catch {}
  try { await stopApplicationWork(); }
  catch (cleanupError) {
    try { fs.appendFileSync(path.join(logDir,'startup.log'),`Shutdown failed: ${cleanupError}\n`); } catch {}
  }
  runtimeStop = { kind: 'exiting' };
  app.exit(1);
});
app.on('window-all-closed',() => app.quit());
async function stopPipeline() {
  if (!localServerReady) return;
  try {
    await fetch(`${origin}/api/internal/pipeline`,{
      method:'POST',headers:{'x-sunday-control-token':controlToken},signal:AbortSignal.timeout(5000),
    });
  } catch {}
}

async function waitForUpdateScreen() {
  if (!win || win.isDestroyed()) throw new Error('The update window is unavailable.');
  let timeout;
  try {
    await Promise.race([
      win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
        const deadline = performance.now() + 2000;
        const frame = () => {
          const dialog = document.querySelector('dialog.update-screen[open][data-update-state="installing"]');
          if (dialog) {
            requestAnimationFrame(() => requestAnimationFrame(resolve));
          } else if (performance.now() >= deadline) {
            reject(new Error('The update screen did not appear.'));
          } else {
            requestAnimationFrame(frame);
          }
        };
        frame();
      })`),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error('The update screen did not appear.')), 2500);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function stopApplicationWork() {
  if (runtimeStop.kind === 'stopped') return Promise.resolve();
  if (runtimeStop.kind === 'stopping') return runtimeStop.done;
  const done = Promise.resolve().then(async () => {
    const failures = [];
    for (const [name, action] of [
      ['local server admission', () => localServer?.beginStop()],
      ['Sportsurge collector', () => sportsurgeCollector?.stop()],
      ['StreamEast collector', () => streameastCollector?.stop()],
      ['pipeline', () => stopPipeline()],
      ['Sportsurge observer', () => sportsurgeObserver?.stop()],
      ['local server', () => localServer?.stop()],
    ]) {
      try { await action(); }
      catch (error) { failures.push({ name, error }); }
    }
    if (failures.length) throw new AggregateError(failures.map(item => item.error),
      `Desktop cleanup failed: ${failures.map(item => `${item.name}: ${String(item.error)}`).join('; ')}`);
  });
  runtimeStop = { kind: 'stopping', done };
  void done.then(
    () => { runtimeStop = { kind: 'stopped' }; },
    () => { runtimeStop = { kind: 'failed' }; },
  );
  return done;
}
app.on('before-quit',event => {
  if (runtimeStop.kind === 'exiting') return;
  if (update?.snapshot().state?.kind === 'installing') {
    event.preventDefault();
    return;
  }
  if (runtimeStop.kind === 'stopped') {
    runtimeStop = { kind: 'exiting' };
    return;
  }
  event.preventDefault();
  if (runtimeStop.kind === 'stopping') return;
  void stopApplicationWork().then(() => app.quit(), error => {
    try {
      fs.mkdirSync(logDir,{recursive:true});
      fs.appendFileSync(path.join(logDir,'startup.log'),`Shutdown failed: ${String(error)}\n`);
    } catch {}
    runtimeStop = { kind: 'exiting' };
    app.exit(1);
  });
});
autoUpdater.on('before-quit-for-update', () => {
  if (runtimeStop.kind === 'stopped') runtimeStop = { kind: 'exiting' };
});
app.on('will-quit', () => {settingsOverlay?.destroy();update?.stop();});
