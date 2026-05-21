'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getConfig:           ()    => ipcRenderer.invoke('get-config'),
  startServer:         (cfg) => ipcRenderer.invoke('start-server', cfg),
  pickFolder:          ()    => ipcRenderer.invoke('pick-folder'),
  pickBackgroundImage: ()    => ipcRenderer.invoke('pick-background-image'),
  launchWebUI:         ()    => ipcRenderer.send('launch-web-ui'),
  minimize:            ()    => ipcRenderer.send('window-minimize'),
  hide:                ()    => ipcRenderer.send('window-hide'),
  quit:                ()    => ipcRenderer.send('app-quit'),
  stopServer:          ()    => ipcRenderer.invoke('stop-server'),
  getAutostart:        ()    => ipcRenderer.invoke('get-autostart'),
  setAutostart:        (on)  => ipcRenderer.invoke('set-autostart', on),
  onStarted:           (cb)  => ipcRenderer.on('server-started', (_, d) => cb(d)),
  onStopped:           (cb)  => ipcRenderer.on('server-stopped', () => cb()),
  onError:             (cb)  => ipcRenderer.on('server-error',   (_, d) => cb(d)),
});
