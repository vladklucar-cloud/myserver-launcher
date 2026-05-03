// preload.js — безпечний міст між renderer та main процесами
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('launcher', {
  minimize:       () => ipcRenderer.send('window-minimize'),
  maximize:       () => ipcRenderer.send('window-maximize'),
  close:          () => ipcRenderer.send('window-close'),

  authMicrosoft:  ()       => ipcRenderer.invoke('auth-microsoft'),
  authOffline:    (name)   => ipcRenderer.invoke('auth-offline', name),
  installMods:    (opts)   => ipcRenderer.invoke('install-mods', opts),
  launchGame:     (opts)   => ipcRenderer.invoke('launch-game', opts),

  onInstallStatus: (cb) => ipcRenderer.on('install-status', (_, d) => cb(d)),
  onGameLog:       (cb) => ipcRenderer.on('game-log',       (_, d) => cb(d)),
  onGameProgress:  (cb) => ipcRenderer.on('game-progress',  (_, d) => cb(d)),
  onGameClosed:    (cb) => ipcRenderer.on('game-closed',    (_, d) => cb(d)),
});
