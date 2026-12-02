// ---------------------------------------------------------------------------
// BrowserController — central coordinator of the main process.
//
// Owns: the BrowserWindow (React chrome), one WebContentsView per tab,
// navigation + lifecycle events, the native context menu, and all IPC
// registration. Delegates business calls to services (AIService,
// SettingsService). Every per-tab event listener is tracked and removed when
// the tab closes, so switching/closing tabs cannot leak listeners.
// ---------------------------------------------------------------------------

import {
  BrowserWindow,
  Menu,
  MenuItemConstructorOptions,
  WebContentsView,
  dialog,
  ipcMain,
  shell,
} from 'electron';
import { join } from 'node:path';

import {
  IPC,
  type ChromeState,
  type OverlayAskPayload,
  type OverlayCapturePayload,
  type OverlayPushPayload,
} from '../../shared/ipc';
import {
  isExternalProtocolUrl,
  isNavigableUrl,
  normalizeInputUrl,
  sanitizeAiRequest,
  type AiIntent,
  type BrowserTabState,
} from '../../shared/types';
import { AIService } from '../services/ai.service';
import { BackendService } from '../services/backend.service';
import { BrowserModeService } from '../services/browser-mode.service';
import { SettingsService } from '../services/settings.service';
import { BROWSER_UA } from '../../shared/constants';

interface TabRecord {
  id: number;
  view: WebContentsView;
  url: string;
  title: string;
  isLoading: boolean;
}

/**
 * Popup windows must be real windows (window.open() returns null when the
 * handler denies, which breaks Google/Facebook/Microsoft sign-in), and they
 * must carry the tab preload so the Smart Selection overlay + hotkeys keep
 * working inside them.
 */
const POPUP_WINDOW_OPTIONS: Electron.BrowserWindowConstructorOptions = {
  show: false,
  width: 900,
  height: 700,
  autoHideMenuBar: true,
  title: 'Pop-up',
  webPreferences: {
    preload: join(__dirname, '../preload/overlay.js'),
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: false,
  },
};

export class BrowserController {
  private window: BrowserWindow | null = null;
  private tabs = new Map<number, TabRecord>();
  private nextTabId = 1;
  private activeTabId: number | null = null;
  private contentTop = 96; // px reserved for chrome bars until renderer reports
  private ipcRegistered = false;
  /** Pop-up windows we adopted (keyed by their webContents id). */
  private popups = new Map<number, { win: BrowserWindow; tab: TabRecord }>();
  /** Sign-in pages we already offered the system-browser fallback for. */
  private signinOfferedUrls = new Set<string>();

  // ---- lifecycle ----------------------------------------------------------

  createWindow(): void {
    this.window = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 720,
      minHeight: 480,
      backgroundColor: '#14151a',
      autoHideMenuBar: true,
      title: 'Zena',
      webPreferences: {
        preload: join(__dirname, '../preload/chrome.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false, // preload only imports ipc; DOM stays isolated
      },
    });

    // Chrome window must never navigate away from the app shell.
    this.window.webContents.on('will-navigate', (e) => {
      e.preventDefault();
    });
    this.window.webContents.setWindowOpenHandler(({ url }) => {
      if (isNavigableUrl(url)) this.openTab(url);
      return { action: 'deny' };
    });

    // Chrome-window shortcuts (tab strip lives below the page hotkeys which
    // are handled by the overlay preload inside each tab).
    this.window.webContents.on('before-input-event', (_e, input) => {
      if (input.type !== 'key-down' || input.isAutoRepeat) return;
      // Packaged app behaves like a shipped browser: no DevTools (and its
      // "Extend Electron with an agent" promo) for end users. Dev keeps it.
      if (!process.env.ELECTRON_RENDERER_URL && this.isDevToolsShortcut(input)) {
        _e.preventDefault();
        return;
      }
      if (!input.control) return;
      const k = input.key.toLowerCase();
      if (k === 't') {
        _e.preventDefault();
        this.openTab();
      } else if (k === 'w') {
        _e.preventDefault();
        if (this.activeTabId != null) this.closeTab(this.activeTabId);
      } else if (input.alt && k === 'arrowleft') {
        this.withActive((w) => w.goBack());
      } else if (input.alt && k === 'arrowright') {
        this.withActive((w) => w.goForward());
      }
    });

    if (process.env.ELECTRON_RENDERER_URL) {
      this.window.loadURL(process.env.ELECTRON_RENDERER_URL);
    } else {
      this.window.loadFile(join(__dirname, '../renderer/index.html'));
    }

    this.window.on('resize', () => this.layoutActiveView());
    this.window.on('closed', () => {
      this.window = null;
      // Close adopted pop-ups first so nothing outlives the browser window.
      for (const { win } of [...this.popups.values()]) {
        if (!win.isDestroyed()) win.close();
      }
      this.popups.clear();
      // Window is gone; drop everything to avoid touching dead webContents.
      for (const id of [...this.tabs.keys()]) this.closeTab(id, true);
    });

    this.window.once('ready-to-show', () => {
      // Engine choice is resolved once the shell exists (Zena by default;
      // 'coccoc' launches the external browser lazily on first page open).
      void BrowserModeService.init(this);
      if (!this.activeTabId) {
        SettingsService.get().then((s) => this.openTab(s.homeUrl));
      }
    });
  }

  /** Register IPC handlers once (idempotent across dev hot-reloads). */
  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;

    ipcMain.handle(IPC.GET_STATE, () => this.snapshot());
    ipcMain.handle(IPC.BROWSER_STATUS, () => BrowserModeService.status());
    ipcMain.handle(IPC.BROWSER_ENGINE, (_e, engine: unknown) =>
      engine === 'coccoc' || engine === 'zena' ? BrowserModeService.setEngine(engine) : null);
    ipcMain.on(IPC.TAB_NEW, (_e, url?: unknown) => {
      const target = typeof url === 'string' ? normalizeInputUrl(url) : null;
      this.openTab(target ?? undefined);
    });
    ipcMain.on(IPC.TAB_CLOSE, (_e, id: unknown) => {
      if (typeof id === 'number') this.closeTab(id);
    });
    ipcMain.on(IPC.TAB_ACTIVATE, (_e, id: unknown) => {
      if (typeof id === 'number') this.activateTab(id);
    });
    ipcMain.on(IPC.NAVIGATE, (_e, url: unknown) => {
      const target = normalizeInputUrl(url);
      if (target) this.navigateActive(target);
    });
    ipcMain.on(IPC.NAV_BACK, () => this.withActive((w) => w.goBack()));
    ipcMain.on(IPC.NAV_FORWARD, () => this.withActive((w) => w.goForward()));
    ipcMain.on(IPC.NAV_RELOAD, () => this.withActive((w) => w.reload()));
    ipcMain.on(IPC.STOP, () => this.withActive((w) => w.stop()));
    ipcMain.on(IPC.SET_CONTENT_BOUNDS, (_e, top: unknown) => {
      if (typeof top === 'number' && Number.isFinite(top)) {
        this.contentTop = Math.max(0, Math.min(400, Math.round(top)));
        this.layoutActiveView();
      }
    });
    ipcMain.handle(IPC.SETTINGS_GET, () => SettingsService.get());
    ipcMain.handle(IPC.SETTINGS_SET, (_e, patch: unknown) => this.saveSettings(patch));
    ipcMain.handle(IPC.PROBE_BACKEND, () => this.probeBackend());
    ipcMain.handle(IPC.BACKEND_STATUS, () => BackendService.status());
    ipcMain.handle(IPC.BACKEND_RETRY, () => BackendService.retry());

    // AI admin (Settings UI) — thin delegation to AIService after shape checks.
    ipcMain.handle(IPC.AI_MODELS_GET, () => AIService.getModels());
    ipcMain.handle(IPC.AI_MODEL_PATCH, (_e, id: unknown, patch: unknown) => {
      if (typeof id !== 'string' || id.length === 0 || id.length > 80) return null;
      const p = (patch ?? {}) as Record<string, unknown>;
      if (typeof p.pinned === 'boolean') return AIService.pinModel(id, p.pinned);
      if (typeof p.enabled === 'boolean') return AIService.setModelEnabled(id, p.enabled);
      return null;
    });
    ipcMain.handle(IPC.AI_MODEL_TEST, (_e, id: unknown) =>
      typeof id === 'string' && id.length > 0 && id.length <= 80 ? AIService.testModel(id) : null);
    ipcMain.handle(IPC.AI_ROUTING_PUT, (_e, patch: unknown) => {
      if (typeof patch !== 'object' || patch === null) return null;
      const ALLOWED = ['enabled', 'auto_fallback', 'max_fallbacks', 'cost_optimization', 'quality_priority', 'default_model', 'circuit_breaker_failures', 'circuit_cooldown_s'];
      const clean: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(patch)) {
        if (ALLOWED.includes(k) && (typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string')) clean[k] = v;
      }
      return Object.keys(clean).length ? AIService.setRouting(clean) : null;
    });
    ipcMain.handle(IPC.AI_BENCH_RUN, (_e, task: unknown) =>
      AIService.runBenchmark(typeof task === 'string' ? task : undefined));
    ipcMain.handle(IPC.AI_BENCH_STATUS, () => AIService.benchmarkStatus());
    ipcMain.handle(IPC.AI_BENCH_RESULTS, () => AIService.benchmarkResults());
    ipcMain.on(IPC.OPEN_EXTERNAL, (_e, url: unknown) => {
      if (typeof url === 'string' && (isNavigableUrl(url) || isExternalProtocolUrl(url))) {
        shell.openExternal(url).catch(() => undefined);
      }
    });

    // AI request coming from a page overlay (hotkey C or context menu).
    ipcMain.handle(IPC.OVERLAY_ASK, async (event, payload: unknown): Promise<OverlayPushPayload | null> => {
      const tab = this.tabByWebContents(event.sender.id);
      if (!tab) return null;
      const request = sanitizeAiRequest((payload as OverlayAskPayload | null)?.request);
      const requestId = (payload as OverlayAskPayload | null)?.requestId;
      if (!request || typeof requestId !== 'number') return null;
      const response = await AIService.ask(request);
      return { requestId, intent: request.intent, response };
    });
  }

  // ---- tab management -----------------------------------------------------

  openTab(url?: string): void {
    if (!this.window) return;
    // Cốc Cốc mode: hand the page to the external browser instead of opening
    // an Electron tab (Zena stays the fallback when routing fails).
    if (url) {
      void BrowserModeService.openUrl(url).then((routed) => {
        if (!routed) this.createTab(url);
      });
      return;
    }
    this.createTab(undefined);
  }

  private createTab(url?: string): void {
    if (!this.window) return;
    const id = this.nextTabId++;
    const view = new WebContentsView({
      webPreferences: {
        preload: join(__dirname, '../preload/overlay.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: false,
      },
    });
    // Per-webContents UA: session-level override alone does not cover every
    // surface, and a leaking "Electron" UA breaks site login flows.
    view.webContents.setUserAgent(BROWSER_UA);

    const tab: TabRecord = {
      id,
      view,
      url: url ?? 'about:blank',
      title: 'New Tab',
      isLoading: true,
    };
    this.tabs.set(id, tab);
    this.attachTabListeners(tab);
    this.activateTab(id);

    const wc = view.webContents;
    if (url && url !== 'about:blank') {
      wc.loadURL(url).catch(() => undefined); // nav rejection → did-fail-load state
    } else {
      tab.isLoading = false;
    }

    // Pop-up policy, mirroring what real browsers do:
    //  • window.open() WITH window features (Google/Facebook/Microsoft sign-in,
    //    OAuth, payment widgets) must become a REAL window — denying makes
    //    window.open() return null and the SDK's postMessage handshake dies
    //    (probe-verified: HANDLE_OK only when allowed).
    //  • plain target=_blank links become normal tabs (clean UA, tab UX).
    // did-create-window fires before the pop-up's first document loads, so the
    // identity + preload are in place for its very first request.
    wc.on('did-create-window', (popupWin) => this.adoptPopup(tab, popupWin));
    wc.setWindowOpenHandler(({ url: target, features }) => {
      if (!isNavigableUrl(target)) {
        if (isExternalProtocolUrl(target)) shell.openExternal(target).catch(() => undefined);
        return { action: 'deny' };
      }
      const isFeaturePopup = /\b(width|height|left|top|menubar|toolbar|location|scrollbars)\b/i.test(
        features || ''
      );
      if (isFeaturePopup) {
        return { action: 'allow', overrideBrowserWindowOptions: POPUP_WINDOW_OPTIONS };
      }
      this.openTab(target);
      return { action: 'deny' };
    });
    this.publishState();
  }

  /**
   * Turn a freshly created popup BrowserWindow into a normal Zena tab:
   * its webContents is moved into a WebContentsView on our content view, and
   * the throwaway BrowserWindow shell is destroyed once the view is attached.
   * (Electron cannot reparent a webContents, so popups stay as tab-sized
   * windows that we style and track like tabs.)
   */
  private adoptPopup(_sourceTab: TabRecord, popupWin: BrowserWindow): void {
    const wc = popupWin.webContents;
    // Chromium-created pop-ups do NOT inherit the session UA override — without
    // this they leak "Electron" and get blocked by login flows (probe-verified).
    wc.setUserAgent(BROWSER_UA);

    // Same per-tab behaviour as normal tabs (menu, nav events, popup chains).
    const synthetic: TabRecord = {
      id: this.nextTabId++,
      view: { webContents: wc } as unknown as WebContentsView,
      url: wc.getURL() || '(popup)',
      title: 'Pop-up',
      isLoading: true,
    };
    this.popups.set(wc.id, { win: popupWin, tab: synthetic });

    popupWin.setMenu(null);
    popupWin.setAutoHideMenuBar(true);
    popupWin.once('ready-to-show', () => {
      if (!popupWin.isDestroyed()) popupWin.show();
    });
    popupWin.on('closed', () => {
      this.popups.delete(wc.id);
      wc.removeAllListeners();
      this.publishState();
    });

    // Chain: popups opened from the popup get the same treatment.
    wc.setWindowOpenHandler(({ url: target }) => {
      if (isNavigableUrl(target)) return { action: 'allow', overrideBrowserWindowOptions: POPUP_WINDOW_OPTIONS };
      if (isExternalProtocolUrl(target)) shell.openExternal(target).catch(() => undefined);
      return { action: 'deny' };
    });
    wc.on('did-create-window', (nested) => this.adoptPopup(synthetic, nested));
    // Same navigation safety as normal tabs: http(s) only, others → OS.
    wc.on('will-navigate', (e, url) => {
      if (url.startsWith('about:')) return;
      if (!isNavigableUrl(url)) {
        e.preventDefault();
        if (isExternalProtocolUrl(url)) shell.openExternal(url).catch(() => undefined);
      }
    });
    wc.on('page-title-updated', (_e, title) => {
      synthetic.title = title;
      if (!popupWin.isDestroyed() && title) popupWin.setTitle(title.slice(0, 120));
    });
    wc.on('context-menu', (_e, params) =>
      this.showContextMenu(synthetic, params.x, params.y, params.selectionText));

    // Keep the AI overlay wired: popups inherit our tab preload, but verify.
    this.publishState();
  }

  closeTab(id: number, windowClosed = false): void {
    const tab = this.tabs.get(id);
    if (!tab) return;
    this.tabs.delete(id);

    // Remove every per-tab listener before destroying the webContents.
    tab.view.webContents.removeAllListeners();
    if (!windowClosed && this.window && this.activeTabId === id) {
      this.window.contentView.removeChildView(tab.view);
    }
    if (!windowClosed) tab.view.webContents.close();

    const remaining = [...this.tabs.keys()];
    if (remaining.length > 0) {
      this.activateTab(this.activeTabId === id ? remaining[remaining.length - 1] : (this.activeTabId as number));
    } else {
      this.activeTabId = null;
      // Keep browsing: an empty browser opens a fresh home tab.
      if (!windowClosed) SettingsService.get().then((s) => this.openTab(s.homeUrl));
    }
    if (windowClosed) tab.view.webContents.close();
    this.publishState();
  }

  activateTab(id: number): void {
    const tab = this.tabs.get(id);
    if (!tab || !this.window) return;
    const prev = this.tabs.get(this.activeTabId ?? -1);
    if (prev && prev !== tab) this.window.contentView.removeChildView(prev.view);
    this.window.contentView.addChildView(tab.view);
    this.activeTabId = id;
    this.layoutActiveView();
    tab.view.webContents.focus();
    this.publishState();
  }

  navigateActive(url: string): void {
    // Cốc Cốc mode: the address bar drives the external browser. If no Zena
    // tab exists yet (nothing to mirror state onto) we still route the URL.
    if (BrowserModeService.isCoccocActive()) {
      void BrowserModeService.openUrl(url).then((routed) => {
        if (!routed) this.navigateInTab(url);
      });
      return;
    }
    this.navigateInTab(url);
  }

  private navigateInTab(url: string): void {
    const tab = this.tabs.get(this.activeTabId ?? -1);
    if (!tab) return;
    tab.url = url;
    tab.isLoading = true;
    tab.view.webContents.loadURL(url).catch(() => undefined);
    this.publishState();
  }

  // ---- internals ----------------------------------------------------------

  /**
   * Google (and a few IdPs) refuse Electron-based browsers with
   * "This browser or app may not be secure" even when the UA/client hints look
   * like Chrome — the decision is server-side and not overridable from here.
   * Detect that page and offer to finish the sign-in in the installed browser,
   * which is the only reliable path. Read-only text check; nothing is typed,
   * stored or forwarded by Zena.
   */
  private async detectBlockedSignin(tab: TabRecord): Promise<void> {
    const wc = tab.view.webContents;
    if (wc.isDestroyed()) return;
    const url = wc.getURL();
    if (!/accounts\.google\.com|login\.microsoftonline\.com|appleid\.apple\.com/i.test(url)) return;
    if (this.signinOfferedUrls.has(url)) return;

    let text = '';
    try {
      text = (await wc.executeJavaScript(
        'document.body ? (document.body.innerText || "").slice(0, 4000) : ""',
        true
      )) as string;
    } catch {
      return; // page navigated away
    }
    if (!text) return;
    const blocked =
      /Couldn.?t sign you in|Could not sign you in|browser or app may not be secure/i.test(text);
    if (!blocked) return;

    this.signinOfferedUrls.add(url);
    const options: Electron.MessageBoxOptions = {
      type: 'info',
      buttons: ['Mở bằng trình duyệt hệ thống', 'Thử lại trong Zena', 'Bỏ qua'],
      defaultId: 0,
      cancelId: 2,
      title: 'Đăng nhập bị chặn',
      message: 'Nhà cung cấp tài khoản không cho phép trình duyệt nhúng',
      detail:
        'Google/Microsoft/Apple chặn đăng nhập từ ứng dụng không phải trình duyệt ' +
        'được hỗ trợ. Zena không thể vượt qua kiểm tra này — hoàn tất ở trình duyệt ' +
        'hệ thống (Chrome/Edge) là cách an toàn và hoạt động.',
    };
    const choice = this.window && !this.window.isDestroyed()
      ? await dialog.showMessageBox(this.window, options)
      : await dialog.showMessageBox(options);
    if (choice.response === 0) {
      shell.openExternal(url).catch(() => undefined);
    } else if (choice.response === 1) {
      this.signinOfferedUrls.delete(url);
      wc.reload();
    }
  }

  private withActive(fn: (wc: Electron.WebContents) => void): void {
    const tab = this.tabs.get(this.activeTabId ?? -1);
    if (tab && !tab.view.webContents.isDestroyed()) fn(tab.view.webContents);
  }

  private isDevToolsShortcut(input: Electron.Input): boolean {
    if (input.key === 'F12') return true;
    const k = (input.key || '').toLowerCase();
    return !!(input.control && input.shift && (k === 'i' || k === 'j'));
  }

  private tabByWebContents(webContentsId: number): TabRecord | undefined {
    for (const tab of this.tabs.values()) {
      if (!tab.view.webContents.isDestroyed() && tab.view.webContents.id === webContentsId) return tab;
    }
    // Adopted pop-ups answer AI requests too, so C/V/X keep working there.
    const popup = this.popups.get(webContentsId);
    return popup ? popup.tab : undefined;
  }

  private layoutActiveView(): void {
    if (!this.window || this.window.isDestroyed()) return;
    const tab = this.tabs.get(this.activeTabId ?? -1);
    if (!tab) return;
    const [w, h] = this.window.getContentSize();
    tab.view.setBounds({ x: 0, y: this.contentTop, width: w, height: Math.max(0, h - this.contentTop) });
  }

  private attachTabListeners(tab: TabRecord): void {
    const wc = tab.view.webContents;

    wc.on('did-start-loading', () => {
      tab.isLoading = true;
      this.publishState();
    });
    wc.on('did-stop-loading', () => {
      tab.isLoading = false;
      this.publishState();
    });
    wc.on('did-navigate', (_e, url) => {
      tab.url = url;
      this.publishState();
    });
    wc.on('did-navigate-in-page', (_e, url) => {
      tab.url = url;
      this.publishState();
    });
    wc.on('page-title-updated', (_e, title) => {
      tab.title = title;
      this.publishState();
    });
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame) return;
      tab.isLoading = false;
      tab.url = url;
      tab.title = code === -3 ? url : `Failed to load (${desc})`;
      this.publishState();
    });
    wc.on('did-finish-load', () => {
      void this.detectBlockedSignin(tab);
    });
    wc.on('context-menu', (_e, params) => this.showContextMenu(tab, params.x, params.y, params.selectionText));
    // Packaged builds: DevTools (and its agent-extension promo) stays hidden.
    wc.on('before-input-event', (e, input) => {
      if (process.env.ELECTRON_RENDERER_URL) return;
      if (input.type === 'key-down' && this.isDevToolsShortcut(input)) e.preventDefault();
    });
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit' || tab.view.webContents.isDestroyed()) return;
      // A crashed page tab reloads itself; the browser stays usable.
      wc.reload();
    });
    // Block main-frame navigation to unsafe schemes.
    wc.on('will-navigate', (e, url) => {
      if (url.startsWith('about:')) return;
      if (!isNavigableUrl(url)) {
        e.preventDefault();
        if (isExternalProtocolUrl(url)) shell.openExternal(url).catch(() => undefined);
      }
    });
  }

  /**
   * Native context menu. Only text selections offer AI actions; the click
   * tells the page overlay to capture the live selection (with surrounding
   * context + choices) and run the ask flow.
   */
  private showContextMenu(tab: TabRecord, _x: number, _y: number, selectionText: string): void {
    const items: MenuItemConstructorOptions[] = [];
    const hasSelection = selectionText.trim().length > 0;
    const wc = tab.view.webContents;

    if (hasSelection) {
      const aiItem = (label: string, intent: AiIntent): MenuItemConstructorOptions => ({
        label,
        click: () => {
          const payload: OverlayCapturePayload = { intent };
          if (!wc.isDestroyed()) wc.send(IPC.OVERLAY_CAPTURE, payload);
        },
      });
      items.push(
        aiItem('Ask Zena AI', 'ask'),
        aiItem('Explain selection', 'explain'),
        aiItem('Summarize selection', 'summarize'),
        aiItem('Translate selection', 'translate'),
        { type: 'separator' },
      );
    }

    items.push(
      { label: 'Back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.goBack() },
      { label: 'Forward', enabled: wc.navigationHistory.canGoForward(), click: () => wc.goForward() },
      { label: 'Reload', click: () => wc.reload() },
      { type: 'separator' },
      {
        label: 'Mở trang này bằng trình duyệt hệ thống',
        click: () => shell.openExternal(wc.getURL()).catch(() => undefined),
      },
      { type: 'separator' },
      {
        label: 'Copy selection',
        enabled: hasSelection,
        click: () => wc.copy(),
      },
    );

    Menu.buildFromTemplate(items).popup({ window: this.window ?? undefined });
  }

  /** 1.5s liveness probe of GET /health on the configured backend. */
  private async probeBackend(): Promise<boolean> {
    const { backendUrl } = await SettingsService.get();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 1500);
    try {
      const res = await fetch(`${backendUrl}/health`, { signal: ctrl.signal });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async saveSettings(patch: unknown): Promise<unknown> {    const before = await SettingsService.get();
    const next = await SettingsService.update(patch);
    if (next.theme !== before.theme && this.window && !this.window.isDestroyed()) {
      this.window.setBackgroundColor(next.theme === 'light' ? '#f4f5f8' : next.theme === 'dark' ? '#14151a' : '#14151a');
    }
    if (next.backendUrl !== before.backendUrl) {
      this.publishState(); // harmless refresh signal
    }
    if (this.window && !this.window.isDestroyed()) {
      this.window.webContents.send(IPC.SETTINGS_CHANGED, next);
    }
    return next;
  }

  private snapshot(): ChromeState {
    return {
      activeTabId: this.activeTabId,
      tabs: [...this.tabs.values()].map((t): BrowserTabState => {
        const wc = t.view.webContents;
        const destroyed = wc.isDestroyed();
        return {
          id: t.id,
          url: destroyed ? t.url : wc.getURL() || t.url,
          title: destroyed ? t.title : wc.getTitle() || t.title,
          isLoading: destroyed ? false : t.isLoading || wc.isLoading(),
          canGoBack: destroyed ? false : wc.navigationHistory.canGoBack(),
          canGoForward: destroyed ? false : wc.navigationHistory.canGoForward(),
          isActive: t.id === this.activeTabId,
        };
      }),
    };
  }

  private publishState(): void {
    if (!this.window || this.window.isDestroyed()) return;
    this.window.webContents.send(IPC.TABS_CHANGED, this.snapshot());
  }
}

export const browserController = new BrowserController();
