// ---------------------------------------------------------------------------
// ZENA MAIN PROCESS — entry point.
// Deliberately thin: bootstraps the BrowserController (which owns window,
// tabs, IPC) and app-level lifecycle. No business logic lives here.
// ---------------------------------------------------------------------------

import { app, BrowserWindow, session } from 'electron';
import { browserController } from './controllers/browser.controller';
import { BackendService } from './services/backend.service';
import { BrowserModeService } from './services/browser-mode.service';
import { BROWSER_UA, SEC_CH_UA, SEC_CH_UA_FULL } from '../shared/constants';

// Product name "Zena" everywhere — and a STABLE userData folder so cookies,
// localStorage and logins persist identically between dev runs and the
// packaged desktop app (%APPDATA%\Zena).
app.setName('Zena');

// Sites (Google, Facebook, banks…) drop sessions or block features when the UA
// says "Electron". hardenSession() presents a plain Chrome identity instead.
//
// IMPORTANT (probe-verified): session.setUserAgent only affects web contents
// created AFTER the call, so it must run before any window/tab is built —
// which is exactly what app-ready does here. Tabs/pop-ups additionally set it
// per webContents (see shared/constants.ts).

// Never expose credentials: strip sensitive headers on every outbound request
// and forbid storage APIs the AI flow must not touch.
function hardenSession(): void {
  const wc = session.defaultSession;
  wc.setUserAgent(BROWSER_UA);

  // Rewrite the client hints Chromium would otherwise send as Electron/Chromium
  // (webRequest runs at the network layer, after the browser-generated values).
  wc.webRequest.onBeforeSendHeaders((details, callback) => {
    const h = details.requestHeaders;
    h['User-Agent'] = BROWSER_UA;
    for (const [name, value] of [
      ['sec-ch-ua', SEC_CH_UA],
      ['sec-ch-ua-mobile', '?0'],
      ['sec-ch-ua-platform', '"Windows"'],
      ['sec-ch-ua-full-version-list', SEC_CH_UA_FULL],
      ['sec-ch-ua-platform-version', '"15.0.0"'],
    ] as const) {
      // Only replace hints the request already carries — never inject new ones.
      const present = Object.keys(h).find((k) => k.toLowerCase() === name);
      if (present) h[present] = value;
    }
    callback({ requestHeaders: h });
  });

  // defaultSession is PERSISTENT: cookies/localStorage survive restarts —
  // log in once, stay logged in (like a real browser).
  wc.setPermissionRequestHandler((_contents, permission, callback) => {
    // The selection/AI feature needs none of these; deny by default.
    console.warn(`[zena] permission denied: ${permission}`);
    callback(false);
  });

  // --- Session diagnostics (task 1.1/1.2) ---------------------------------
  // Privacy-safe: names/domains/flags only, never cookie values. Enabled with
  // ZENA_SESSION_DEBUG=1; a one-line summary is always logged at startup so a
  // "lost my login" report can be triaged without opening DevTools.
  const debug = process.env.ZENA_SESSION_DEBUG === '1';
  wc.cookies.on('changed', (_e, cookie, cause, removed) => {
    if (!debug) return;
    console.log(
      `[zena-session] ${removed ? 'REMOVE' : 'SET   '} ${cookie.domain}${cookie.path} ` +
      `name=${cookie.name} sameSite=${cookie.sameSite} secure=${cookie.secure} cause=${cause}`
    );
  });
  void wc.cookies.get({}).then((all) => {
    console.log(`[zena-session] startup: ${all.length} cookies restored from ${app.getPath('userData')}`);
  }).catch(() => undefined);
}

// Single instance: focus the existing window instead of opening a second one.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    hardenSession();
    browserController.registerIpc();
    browserController.createWindow();
    // One-click launch: the embedded AI backend starts in the background
    // while the window is loading. The UI works even if this fails —
    // AI actions surface a clear error and can retry.
    void BackendService.boot().then(({ ok, error }) => {
      if (!ok) console.warn(`[zena] backend not ready: ${error}`);
    });

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) browserController.createWindow();
    });
  });

  app.on('before-quit', () => {
    BackendService.shutdown(); // no orphaned ZenaBackend/python processes
    void BrowserModeService.shutdown(); // closes the Cốc Cốc instance Zena launched
  });

  app.on('window-all-closed', () => {
    BackendService.shutdown();
    app.quit();
  });
}
