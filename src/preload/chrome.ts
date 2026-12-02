// ---------------------------------------------------------------------------
// PRELOAD (chrome window) — exposes the restricted `window.zena` bridge to the
// React renderer. contextIsolation is ON, nodeIntegration is OFF: only the
// vetted functions below cross into the page world. No Node APIs leak out.
// ---------------------------------------------------------------------------

import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type ChromeApi, type ChromeState } from '../shared/ipc';
import type { ZenaSettings } from '../shared/types';

const api: ChromeApi = {
  getState: () => ipcRenderer.invoke(IPC.GET_STATE) as Promise<ChromeState>,
  newTab: (url?: string) => ipcRenderer.send(IPC.TAB_NEW, typeof url === 'string' ? url : undefined),
  closeTab: (id: number) => ipcRenderer.send(IPC.TAB_CLOSE, Number.isInteger(id) ? id : -1),
  activateTab: (id: number) => ipcRenderer.send(IPC.TAB_ACTIVATE, Number.isInteger(id) ? id : -1),
  navigate: (url: string) => ipcRenderer.send(IPC.NAVIGATE, String(url ?? '').slice(0, 2048)),
  back: () => ipcRenderer.send(IPC.NAV_BACK),
  forward: () => ipcRenderer.send(IPC.NAV_FORWARD),
  reload: () => ipcRenderer.send(IPC.NAV_RELOAD),
  stop: () => ipcRenderer.send(IPC.STOP),
  setContentBounds: (top: number) =>
    ipcRenderer.send(IPC.SET_CONTENT_BOUNDS, Number.isFinite(top) ? top : 96),
  getSettings: () => ipcRenderer.invoke(IPC.SETTINGS_GET) as Promise<ZenaSettings>,
  saveSettings: (patch: Partial<ZenaSettings>) =>
    ipcRenderer.invoke(IPC.SETTINGS_SET, patch) as Promise<ZenaSettings>,
  probeBackend: () => ipcRenderer.invoke(IPC.PROBE_BACKEND) as Promise<boolean>,
  backendStatus: () => ipcRenderer.invoke(IPC.BACKEND_STATUS),
  retryBackend: () => ipcRenderer.invoke(IPC.BACKEND_RETRY) as Promise<boolean>,
  browserStatus: () => ipcRenderer.invoke(IPC.BROWSER_STATUS),
  setBrowserEngine: (engine: 'zena' | 'coccoc') => ipcRenderer.invoke(IPC.BROWSER_ENGINE, engine),
  getAiModels: () => ipcRenderer.invoke(IPC.AI_MODELS_GET),
  patchAiModel: (id, patch) => ipcRenderer.invoke(IPC.AI_MODEL_PATCH, String(id), patch),
  testAiModel: (id) => ipcRenderer.invoke(IPC.AI_MODEL_TEST, String(id)),
  putAiRouting: (patch) => ipcRenderer.invoke(IPC.AI_ROUTING_PUT, patch),
  runAiBenchmark: (task) => ipcRenderer.invoke(IPC.AI_BENCH_RUN, task),
  aiBenchmarkStatus: () => ipcRenderer.invoke(IPC.AI_BENCH_STATUS),
  aiBenchmarkResults: () => ipcRenderer.invoke(IPC.AI_BENCH_RESULTS),
  openExternal: (url: string) => ipcRenderer.send(IPC.OPEN_EXTERNAL, String(url ?? '').slice(0, 2048)),

  onChromeState: (cb: (state: ChromeState) => void) => {
    const listener = (_e: IpcRendererEvent, state: ChromeState) => cb(state);
    ipcRenderer.on(IPC.TABS_CHANGED, listener);
    return () => ipcRenderer.removeListener(IPC.TABS_CHANGED, listener);
  },
  onSettingsChanged: (cb: (settings: ZenaSettings) => void) => {
    const listener = (_e: IpcRendererEvent, settings: ZenaSettings) => cb(settings);
    ipcRenderer.on(IPC.SETTINGS_CHANGED, listener);
    return () => ipcRenderer.removeListener(IPC.SETTINGS_CHANGED, listener);
  },
};

contextBridge.exposeInMainWorld('zena', api);
