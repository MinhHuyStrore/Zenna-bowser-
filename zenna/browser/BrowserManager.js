// BrowserManager — the factory + lifecycle owner for whichever engine the
// config selects. Zena's own Electron browser stays the default and the
// permanent fallback; Cốc Cốc is opt-in only.
//
// Resolution order for the engine name:
//   1. ZENA_BROWSER env var            (testing / power users)
//   2. %APPDATA%\Zena\browser-config.json { "browser": "coccoc" }
//   3. zenna/config/browser.config.js   (checked into the repo)
//
// If the requested engine cannot start (Cốc Cốc missing, DevTools port busy,
// …) the manager logs a readable message and falls back to Zena, so the app
// always opens a browser.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { ZenaBrowser } = require('./ZenaBrowser');
const { CocCocBrowser, BrowserUnavailableError } = require('./CocCocBrowser');
const { ProfileManager } = require('./ProfileManager');

const OVERRIDE_FILE_NAME = 'browser-config.json';

class BrowserManager {
  /**
   * @param {object} deps
   * @param {object} deps.config    merged browser config (see browser.config.js)
   * @param {object} deps.controller BrowserController (Zena engine)
   * @param {(req: object) => Promise<object>} deps.askAi
   * @param {string} deps.userDataDir  Electron userData (override file lives here)
   * @param {(msg: string) => void} [deps.log]
   */
  constructor({ config, controller, askAi, userDataDir, log }) {
    this.baseConfig = config;
    this.userDataDir = userDataDir;
    this.log = log || ((m) => console.log('[zenna/browser] ' + m));

    // Profiles must live in a WRITABLE location: inside the packaged app the
    // app folder lives in an asar, so default to <userData>/zenna-data.
    const merged = this.resolvedConfig();
    this.profiles = new ProfileManager(merged.userDataDir, userDataDir);

    this.zena = new ZenaBrowser(controller);
    this.coccoc = new CocCocBrowser({
      config: this.resolvedConfig(),
      profiles: this.profiles,
      askAi,
      log: this.log,
    });

    this.active = null;
    this.fallbackNotice = null;
  }

  /** Config file wins over the checked-in default; env wins over both. */
  resolvedConfig() {
    const merged = { ...this.baseConfig };
    try {
      const file = path.join(this.userDataDir, OVERRIDE_FILE_NAME);
      if (fs.existsSync(file)) {
        // Strip a UTF-8 BOM: editors and PowerShell add one, and JSON.parse
        // would then reject a perfectly valid file.
        const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
        Object.assign(merged, JSON.parse(text));
      }
    } catch (e) {
      this.log('browser-config.json ignored: ' + e.message);
    }
    if (process.env.ZENA_BROWSER) merged.browser = process.env.ZENA_BROWSER;
    // Relative userDataDir from the config file resolves under the app's
    // writable userData (never inside the read-only asar).
    merged.userDataDir = path.isAbsolute(merged.userDataDir)
      ? merged.userDataDir
      : path.join(this.userDataDir, merged.userDataDir.replace(/^.[/\\]/, ''));
    return merged;
  }

  /** Start the selected engine; fall back to Zena with a clear reason. */
  async start() {
    const want = (this.resolvedConfig().browser || 'zena').toLowerCase();
    if (want !== 'coccoc') {
      this.active = this.zena;
      await this.active.start();
      return this.active.status();
    }
    try {
      this.active = this.coccoc;
      const info = await this.coccoc.start();
      this.fallbackNotice = null;
      this.log('Cốc Cốc mode active (' + (info.reused ? 'reused running instance' : 'launched pid ' + info.pid) + ')');
      return this.coccoc.status();
    } catch (err) {
      const reason = err instanceof BrowserUnavailableError
        ? `${err.message}${err.hint ? '\n' + err.hint : ''}`
        : 'Cốc Cốc không khởi động được: ' + err.message;
      this.log(reason);
      this.fallbackNotice = reason;
      this.active = this.zena;
      await this.zena.start();
      return this.zena.status();
    }
  }

  async openUrl(url) {
    if (!this.active) await this.start();
    try {
      return await this.active.openUrl(url);
    } catch (err) {
      this.log('openUrl on ' + this.active.name + ' failed: ' + err.message + ' → Zena');
      this.active = this.zena;
      return this.zena.openUrl(url);
    }
  }

  /** Stop the external engine only; Zena tabs belong to the app window. */
  async stop() {
    if (this.active && this.active.name === 'coccoc') {
      const r = await this.active.stop();
      this.log('Cốc Cốc stopped (pid ' + (r.killedPid || 'n/a') + ')');
    }
  }

  status() {
    return {
      active: this.active ? this.active.status() : { engine: 'not-started' },
      requested: this.resolvedConfig().browser,
      fallbackNotice: this.fallbackNotice,
      profiles: this.profiles.describe(),
    };
  }
}

module.exports = { BrowserManager };
