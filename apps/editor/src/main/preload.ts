import { contextBridge, ipcRenderer } from 'electron';
import type { PocketBridge } from '../shared/api.js';

const bridge: PocketBridge = {
  chooseProject: () => ipcRenderer.invoke('project:choose'),
  loadProject: (dir) => ipcRenderer.invoke('project:load', dir),
  initialProject: () => ipcRenderer.invoke('project:initial'),
  writeFiles: (writes) => ipcRenderer.invoke('project:write', writes),
  assetUrl: (path) => `ps-asset://project/${path.split('/').map(encodeURIComponent).join('/')}`,
};

contextBridge.exposeInMainWorld('pocket', bridge);
