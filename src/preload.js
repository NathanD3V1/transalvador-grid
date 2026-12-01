const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('multiView', {
  memory: () => ipcRenderer.invoke('grid:memory'),
  applyGrid: (count) => ipcRenderer.invoke('grid:apply', count),
  reloadAll: () => ipcRenderer.invoke('grid:reload-all'),
  clearAll: () => ipcRenderer.invoke('grid:clear-all'),
  toggleFullscreen: () => ipcRenderer.invoke('grid:fullscreen'),
  reload: (index) => ipcRenderer.invoke('panel:reload', index),
  back: (index) => ipcRenderer.invoke('panel:back', index),
  forward: (index) => ipcRenderer.invoke('panel:forward', index),
  home: (index) => ipcRenderer.invoke('panel:home', index),
  maximize: (index) => ipcRenderer.invoke('panel:maximize', index),
  restoreGrid: () => ipcRenderer.invoke('panel:restore'),
  clearSession: (index) => ipcRenderer.invoke('panel:clear-session', index),
  setName: (index, name) => ipcRenderer.invoke('panel:name', index, name),
  setPanelRects: (rects) => ipcRenderer.invoke('grid:set-rects', rects),
  setLayoutMode: (mode) => ipcRenderer.invoke('grid:layout-mode', mode),
  setLocked: (locked) => ipcRenderer.invoke('grid:locked', locked),
  onStatus: (callback) => ipcRenderer.on('grid:status', (_event, status) => callback(status))
});
