// ---------------------------------------------------------------------------
// IPC CONTRACT
// Single source of truth for channel names and the preload→renderer API shape.
// Both preload scripts, the main controllers and the React renderer import
// these constants, so a channel rename can never drift out of sync.
// ---------------------------------------------------------------------------

import type { AiIntent, AiRequest, AiResponse, BrowserTabState, ZenaSettings } from './types';

export const IPC = {
  // renderer (chrome) → main
  TAB_NEW: 'zena:tab:new',
  TAB_CLOSE: 'zena:tab:close',
  TAB_ACTIVATE: 'zena:tab:activate',
  NAVIGATE: 'zena:navigate',
  NAV_BACK: 'zena:nav:back',
  NAV_FORWARD: 'zena:nav:forward',
  NAV_RELOAD: 'zena:nav:reload',
  STOP: 'zena:nav:stop',
  SET_CONTENT_BOUNDS: 'zena:content-bounds',
  SETTINGS_GET: 'zena:settings:get',
  SETTINGS_SET: 'zena:settings:set',
  PROBE_BACKEND: 'zena:probe-backend',
  BACKEND_STATUS: 'zena:backend-status',
  BACKEND_RETRY: 'zena:backend-retry',
  OPEN_EXTERNAL: 'zena:open-external',

  // main → renderer (chrome)
  TABS_CHANGED: 'zena:tabs-changed',
  SETTINGS_CHANGED: 'zena:settings-changed',

  // renderer (chrome) → main (request/reply)
  GET_STATE: 'zena:get-state',
  BROWSER_STATUS: 'zena:browser-status',
  BROWSER_ENGINE: 'zena:browser-engine',

  // renderer (chrome) → main → backend admin API (Phase 9 settings UI)
  AI_MODELS_GET: 'zena:ai:models-get',
  AI_MODEL_PATCH: 'zena:ai:model-patch',
  AI_MODEL_TEST: 'zena:ai:model-test',
  AI_ROUTING_PUT: 'zena:ai:routing-put',
  AI_BENCH_RUN: 'zena:ai:bench-run',
  AI_BENCH_STATUS: 'zena:ai:bench-status',
  AI_BENCH_RESULTS: 'zena:ai:bench-results',

  // page overlay (tab preload) → main
  OVERLAY_ASK: 'zena:overlay:ask',
  // main → page overlay: native context-menu asked the page to capture its
  // current selection and run an AI request with the given intent.
  OVERLAY_CAPTURE: 'zena:overlay:capture',
} as const;

/** Main → overlay: capture-current-selection directive (from native menu). */
export interface OverlayCapturePayload {
  intent: AiIntent;
}

/** State snapshot pushed to the chrome renderer whenever tabs change. */
export interface ChromeState {
  tabs: BrowserTabState[];
  activeTabId: number | null;
}

/** Payload the page overlay sends with each AI request. */
export interface OverlayAskPayload {
  requestId: number;
  request: AiRequest;
}

/** Result pushed back to the page overlay (invoke reply or menu push). */
export interface OverlayPushPayload {
  requestId: number;
  intent: AiIntent;
  response: AiResponse;
}

/**
 * API surface exposed on `window.zena` by preload/chrome.ts.
 * This is the ONLY bridge the React renderer may use — no Node APIs.
 * (The tab overlay lives entirely inside preload/overlay.ts and needs no
 * bridge: the page's own scripts must never reach the AI plumbing.)
 */
export interface ChromeApi {
  /** Initial snapshot (tab list is pushed live afterwards). */
  getState(): Promise<ChromeState>;
  newTab(url?: string): void;
  closeTab(id: number): void;
  activateTab(id: number): void;
  navigate(url: string): void;
  back(): void;
  forward(): void;
  reload(): void;
  stop(): void;
  /** Report the pixel height of the chrome bars so main can size tab views. */
  setContentBounds(top: number): void;
  getSettings(): Promise<ZenaSettings>;
  saveSettings(patch: Partial<ZenaSettings>): Promise<ZenaSettings>;
  /** Quick liveness check of the configured AI backend. */
  probeBackend(): Promise<boolean>;
  /** Lifecycle status of the embedded AI backend (never exposes secrets). */
  backendStatus(): Promise<{ running: boolean; owned: boolean; error: string; url: string }>;
  /** Restart / re-probe the embedded backend on demand. */
  retryBackend(): Promise<boolean>;
  /** Which browser engine is active (Zena or Cốc Cốc) + why. */
  browserStatus(): Promise<unknown>;
  /** Switch engine at runtime (also persisted). */
  setBrowserEngine(engine: 'zena' | 'coccoc'): Promise<unknown>;
  /** Model registry + health + policies for the AI settings panel. */
  getAiModels(): Promise<unknown>;
  /** enabled/pinned model mutations (validated ids server-side too). */
  patchAiModel(id: string, patch: { enabled?: boolean; pinned?: boolean }): Promise<unknown>;
  testAiModel(id: string): Promise<unknown>;
  putAiRouting(patch: Record<string, unknown>): Promise<unknown>;
  runAiBenchmark(task?: string): Promise<unknown>;
  aiBenchmarkStatus(): Promise<unknown>;
  aiBenchmarkResults(): Promise<unknown>;
  openExternal(url: string): void;
  onChromeState(cb: (state: ChromeState) => void): () => void;
  onSettingsChanged(cb: (settings: ZenaSettings) => void): () => void;
}

declare global {
  interface Window {
    /** Chrome UI bridge (renderer window only). */
    zena?: ChromeApi;
  }
}
