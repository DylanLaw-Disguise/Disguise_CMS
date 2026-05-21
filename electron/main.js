'use strict';

process.env.DISGUISE_CMS_ELECTRON = '1';

const { app, BrowserWindow, ipcMain, shell, Menu, Tray, nativeImage, dialog } = require('electron');
const path = require('path');

let win          = null;
let tray         = null;
let serverPort   = 3500;
let serverRunning = false;
let serverModule = null;

// ─── Window ───────────────────────────────────────────────────────────────────

function createWindow() {
  win = new BrowserWindow({
    width: 460,
    height: 600,
    resizable: false,
    maximizable: false,
    title: 'Disguise CMS',
    backgroundColor: '#0e0f11',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  win.setMenu(null);
  win.loadFile(path.join(__dirname, '../app-window/index.html'));

  win.on('close', e => {
    if (tray) { e.preventDefault(); win.hide(); }
  });

  win.on('closed', () => { win = null; });
}

// ─── Tray ─────────────────────────────────────────────────────────────────────

function createTray() {
  const iconDataUrl = 'data:image/png;base64,' +
    'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAb0lEQVQ4jc2S' +
    'QQqAMAxE0+L9L6wHEMGm2SSkIHQXaF8fQ4hERUREpGmaZmbWe+/XEsABAEmS' +
    'JLmuq6oCAFJKCCGglIIxBs45rLVQSmGtBWMMxhistaC1RikFpRS01iilAIBS' +
    'CkopAEAp5QMA+AEd4CIBHnQKSwAAAABJRU5ErkJggg==';

  tray = new Tray(nativeImage.createFromDataURL(iconDataUrl));
  tray.setToolTip('Disguise CMS');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open',         click: () => win ? win.show() : createWindow() },
    { label: 'Launch Web UI', click: () => shell.openExternal(`http://localhost:${serverPort}`) },
    { type: 'separator' },
    { label: 'Quit',         click: () => { tray = null; app.exit(0); } },
  ]));
  tray.on('double-click', () => win ? win.show() : createWindow());
}

// ─── App lifecycle ────────────────────────────────────────────────────────────

app.whenReady().then(() => {
  process.env.DISGUISE_CMS_USERDATA = app.getPath('userData');
  serverModule = require('../server');

  serverModule.events.on('started', ({ port, networkIps }) => {
    serverRunning = true;
    serverPort    = port;
    if (win && !win.isDestroyed()) {
      win.webContents.send('server-started', { port, networkIps });
    }
  });

  serverModule.events.on('stopped', () => {
    serverRunning = false;
    if (win && !win.isDestroyed()) {
      win.webContents.send('server-stopped');
    }
  });

  serverModule.events.on('error', ({ message, code }) => {
    if (win && !win.isDestroyed()) {
      win.webContents.send('server-error', { message, code });
    }
  });

  createWindow();
  createTray();
});

app.on('window-all-closed', () => { /* stay alive in tray */ });
app.on('activate', () => { if (!win) createWindow(); });

// ─── IPC ─────────────────────────────────────────────────────────────────────

// Renderer requests initial config to pre-fill the form
ipcMain.handle('get-config', () => serverModule.getConfig());

// Renderer saves config + starts server
ipcMain.handle('start-server', (_, { port, nasPath, directorIp, directorPort }) => {
  const cfg = serverModule.getConfig();
  cfg.serverPort   = port        || cfg.serverPort;
  cfg.nasPath      = nasPath     !== undefined ? nasPath      : cfg.nasPath;
  cfg.directorIp   = directorIp  !== undefined ? directorIp  : cfg.directorIp;
  cfg.directorPort = directorPort || cfg.directorPort;
  serverModule.saveConfig(cfg);

  if (serverRunning) {
    serverRunning = false;
    serverModule.restart(cfg.serverPort);
  } else {
    serverModule.start(cfg.serverPort);
  }
  return { ok: true };
});

// Native folder picker (runs before server starts, so can't use /api/browse)
ipcMain.handle('pick-folder', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Select NAS Storage Folder',
    properties: ['openDirectory'],
  });
  return result.canceled ? null : result.filePaths[0];
});

ipcMain.handle('pick-background-image', async () => {
  const result = await dialog.showOpenDialog(win, {
    title: 'Select Background Image',
    filters: [{ name: 'Images', extensions: ['jpg','jpeg','png','webp','gif'] }],
    properties: ['openFile'],
  });
  if (result.canceled) return null;
  const cfg = serverModule.getConfig();
  cfg.backgroundImagePath = result.filePaths[0];
  serverModule.saveConfig(cfg);
  return result.filePaths[0];
});

ipcMain.handle('stop-server', () => {
  if (serverRunning) {
    serverRunning = false;
    serverModule.stop();
  }
  return { ok: true };
});

ipcMain.handle('get-autostart', () => app.getLoginItemSettings().openAtLogin);

ipcMain.handle('set-autostart', (_, enable) => {
  app.setLoginItemSettings({ openAtLogin: enable });
  return { ok: true };
});

ipcMain.on('launch-web-ui', () => shell.openExternal(`http://localhost:${serverPort}`));
ipcMain.on('window-minimize', () => win && win.minimize());
ipcMain.on('window-hide',     () => win && win.hide());
ipcMain.on('app-quit',        () => { tray = null; app.exit(0); });
