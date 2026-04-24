'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getConfig:      ()       => ipcRenderer.invoke('get-config'),
  startServer:    (cfg)    => ipcRenderer.invoke('start-server', cfg),
  pickFolder:     ()       => ipcRenderer.invoke('pick-folder'),
  launchWebUI:    ()       => ipcRenderer.send('launch-web-ui'),
  minimize:       ()       => ipcRenderer.send('window-minimize'),
  hide:           ()       => ipcRenderer.send('window-hide'),
  quit:           ()       => ipcRenderer.send('app-quit'),
  onStarted:      (cb)     => ipcRenderer.on('server-started', (_, d) => cb(d)),
  onError:        (cb)     => ipcRenderer.on('server-error',   (_, d) => cb(d)),
});
