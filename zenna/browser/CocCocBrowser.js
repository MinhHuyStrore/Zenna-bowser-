// CocCocBrowser — drives the installed Cốc Cốc browser through the DevTools
// protocol instead of Zena's own Electron tabs. Chosen when
// zenna/config/browser.config.js says `browser: 'coccoc'`.
//
// Guarantees:
//  • never touches the user's real Cốc Cốc profile — we pass our own
//    --user-data-dir (ProfileManager), so their bookmarks/cookies stay intact
//    and logins made through Zena persist across restarts;
//  • reuses an already-running Zena-launched instance (no duplicate processes);
//  • on stop() it kills ONLY the process tree it launched (taskkill /T), so a
//    Cốc Cốc window the user already had open is never closed;
//  • the Zena overlay (hotkeys C/V/X/Alt+S/Esc, MC dot, essay ghost text) is
//    injected into every document before page scripts run, and AI requests are
//    answered by the SAME AIService/Model Router the Electron browser uses.
'use strict';

const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

const OVERLAY_SOURCE_FILE = path.join(__dirname, 'overlay-inject.page.js');
const BRIDGE_NAME = '__zenaBridge';

/** Raised when Cốc Cốc cannot be found or started; caller may fall back. */
class BrowserUnavailableError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'BrowserUnavailableError';
    this.hint = hint || '';
  }
}

const INSTALL_HINT =
  'Cốc Cốc chưa được cài trên máy. Tải tại https://coccoc.com/browser rồi mở lại Zena, ' +
  'hoặc điền đường dẫn browser.exe vào zenna/config/browser.config.js (coccocPath).';

function getJson(url, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => (body += c));
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
  });
}

class CocCocBrowser {
  /**
   * @param {object} deps
   * @param {object} deps.config           resolved browser config
   * @param {import('./ProfileManager').ProfileManager} deps.profiles
   * @param {(req: object) => Promise<object>} deps.askAi  AI request handler
   * @param {(msg: string) => void} [deps.log]
   */
  constructor({ config, profiles, askAi, log }) {
    this.config = config;
    this.profiles = profiles;
    this.askAi = askAi;
    this.log = log || (() => {});

    this.name = 'coccoc';
    this.child = null;          // only the process WE started
    this.ws = null;
    this.cdp = null;
    this.connected = null;      // page id we are attached to
    this.overlaySource = null;
  }

  /** Locate browser.exe: explicit config → known paths → registry. */
  findExecutable() {
    const explicit = (this.config.coccocPath || '').trim();
    if (explicit) {
      if (fs.existsSync(explicit)) return explicit;
      throw new BrowserUnavailableError(
        `Không tìm thấy Cốc Cốc ở đường dẫn đã cấu hình: ${explicit}`, INSTALL_HINT);
    }
    const env = process.env;
    const candidates = [
      path.join(env.LOCALAPPDATA || '', 'CocCoc', 'Browser', 'Application', 'browser.exe'),
      path.join(env.PROGRAMFILES || 'C:\\Program Files', 'CocCoc', 'Browser', 'Application', 'browser.exe'),
      path.join(env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'CocCoc', 'Browser', 'Application', 'browser.exe'),
    ];
    for (const c of candidates) {
      if (c && fs.existsSync(c)) return c;
    }
    throw new BrowserUnavailableError('Không tìm thấy Cốc Cốc trên máy.', INSTALL_HINT);
  }

  async start() {
    const exe = this.findExecutable();
    const port = Number(this.config.debuggingPort) || 9222;

    // Already running with our port? Reuse it — never start a duplicate.
    const existing = await this.tryConnect(port).catch(() => null);
    if (existing) {
      this.log('reusing running Cốc Cốc debugging endpoint');
      return { engine: 'coccoc', reused: true, port };
    }

    const profileDir = this.profiles.coccocProfileDir();
    const args = [
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profileDir}`,   // Zena-owned profile, persistent
      '--no-first-run',
      '--disable-features=Translate',
    ];

    let attempt = await this.launch(exe, args, port);
    if (attempt.conn) return { engine: 'coccoc', started: true, pid: attempt.pid, port };

    // The launcher process always exits once the browser is up, so its exit
    // code tells us little. What matters is whether a Cốc Cốc is already
    // running on OUR profile without a usable DevTools port (a leftover from a
    // previous session). Those are ours to close, so do that and launch again.
    const stale = this.findProfilePids(profileDir);
    if (stale.length) {
      this.log(`closing ${stale.length} stale Cốc Cốc process(es) holding the Zena profile`);
      stale.forEach((pid) => this.killTree(pid));
      await new Promise((r) => setTimeout(r, 1500));
      attempt = await this.launch(exe, args, port);
      if (attempt.conn) return { engine: 'coccoc', started: true, pid: attempt.pid, port, recovered: true };
    }

    if (attempt.pid) this.killTree(attempt.pid);
    if (stale.length) {
      throw new BrowserUnavailableError(
        'Cốc Cốc không mở được cổng điều khiển (DevTools) cho profile của Zena, dù đã đóng các tiến trình cũ.',
        'Kiểm tra phần mềm diệt virus/chính sách chặn cổng 9222, hoặc đặt debuggingPort khác trong zenna/config/browser.config.js.'
      );
    }
    throw new BrowserUnavailableError(
      'Cốc Cốc khởi động nhưng không mở được cổng điều khiển (DevTools).',
      'Đóng hết cửa sổ Cốc Cốc đang mở rồi bấm lại, hoặc đặt debuggingPort khác trong zenna/config/browser.config.js.'
    );
  }

  /** Spawn Cốc Cốc and wait for its DevTools endpoint. Never throws. */
  async launch(exe, args, port) {
    let child = null;
    let pid = null;
    let stderrTail = '';
    try {
      child = spawn(exe, args, { detached: true, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      pid = child.pid;
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-400); });
      child.on('exit', (code) => {
        this.log(`Cốc Cốc launcher exited (code ${code})${stderrTail.trim() ? ' stderr: ' + stderrTail.trim() : ''}`);
        if (this.child === child) this.child = null;
      });
      this.child = child;
      // Detached: our own exit must not leave it (or its children) behind.
      process.once('exit', () => this.killTree(pid));

      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const conn = await this.tryConnect(port).catch((e) => {
          this.log('tryConnect error: ' + e.message);
          return null;
        });
        if (conn) return { conn, pid, port };
      }
    } catch (e) {
      this.log('launch error: ' + e.message);
    }
    return { conn: null, pid, stderrTail };
  }

  /**
   * PIDs of browser.exe processes running on a given --user-data-dir. Used to
   * clean up only Zena's own Cốc Cốc, never the user's windows.
   */
  findProfilePids(profileDir) {
    if (process.platform !== 'win32') return [];
    try {
      const literal = "'" + profileDir.replace(/'/g, "''") + "'";
      const script =
        `$p=${literal}; Get-CimInstance Win32_Process -Filter "Name='browser.exe'" | ` +
        `Where-Object { $_.CommandLine -and $_.CommandLine.Contains($p) } | ForEach-Object { $_.ProcessId }`;
      const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, timeout: 15000, encoding: 'utf8',
      });
      return out.split(/\r?\n/).map((s) => parseInt(s.trim(), 10)).filter(Boolean);
    } catch (e) {
      this.log('findProfilePids: ' + e.message);
      return [];
    }
  }

  /**
   * Which Cốc Cốc target should carry Zena's overlay and navigation?
   * Cốc Cốc exposes new-tab, ads iframes and its own privileged pages through
   * the same DevTools list, and privileged (chrome://, coccoc://) targets reject
   * Page.navigate — so prefer a real web page, then any ordinary page.
   */
  pickTarget(targets) {
    const pages = targets.filter((t) => t.type === 'page');
    return (
      pages.find((t) => /^https?:\/\//.test(t.url || '') && !/coccoc\.com/.test(t.url || '')) ||
      pages.find((t) => /^https?:\/\//.test(t.url || '')) ||
      pages.find((t) => !/^(chrome|coccoc|devtools):/.test(t.url || '')) ||
      pages[0] ||
      targets[0] ||
      null
    );
  }

  async tryConnect(port) {
    let version;
    try {
      version = await getJson(`http://127.0.0.1:${port}/json/version`);
    } catch {
      return null;
    }
    if (!version || !version.Browser) return null;

    const targets = await getJson(`http://127.0.0.1:${port}/json/list`).catch(() => []);
    const page = this.pickTarget(targets || []);
    if (!page || !page.id) return null;

    const CDP = require('chrome-remote-interface');
    const client = await CDP({ port, target: page.id });
    this.cdp = client;
    this.Page = client.Page;
    this.Runtime = client.Runtime;
    this.Input = client.Input;
    await Promise.all([this.Page.enable(), this.Runtime.enable()]);
    await this.installOverlay();
    return client;
  }

  /** Inject the overlay before any page script runs + wire the ask bridge. */
  async installOverlay() {
    if (!this.overlaySource) {
      this.overlaySource = fs.readFileSync(OVERLAY_SOURCE_FILE, 'utf8');
    }
    await this.Page.addScriptToEvaluateOnNewDocument({ source: this.overlaySource });
    // Also run it on the document that is already loaded, so the very first
    // C press works without needing a navigation first.
    await this.Runtime.evaluate({ expression: this.overlaySource }).catch((e) => {
      this.log('immediate inject skipped: ' + e.message);
    });

    // chrome-remote-interface exposes CDP events on the client, not on domains.
    this._bindingHandler = ({ name, payload }) => {
      if (name !== BRIDGE_NAME) return;
      void this.handleAsk(payload);
    };
    this.cdp.on('Runtime.bindingCalled', this._bindingHandler);
    try {
      await this.Runtime.addBinding({ name: BRIDGE_NAME });
    } catch (e) {
      // Already present (re-attach): fine.
      this.log('addBinding: ' + e.message);
    }
  }

  async handleAsk(payloadRaw) {
    let reply;
    try {
      const payload = JSON.parse(payloadRaw);
      const response = await this.askAi(payload);
      reply = {
        ok: !!response.ok,
        answer: response.answer || '',
        kind: response.kind || 'normal',
        error: response.error || '',
        routing: [response.routing && response.routing.selectedModel,
                  response.taskType].filter(Boolean).join(' · '),
      };
    } catch (err) {
      this.log('coccoc ask failed: ' + err.message);
      reply = { ok: false, answer: '', kind: 'normal', error: 'Lỗi cầu AI: ' + err.message };
    }
    try {
      const code = `window.__zenaResult && window.__zenaResult(${JSON.stringify(reply)});`;
      const { evaluate } = await this.Runtime.evaluate({ expression: code, returnByValue: true });
      void evaluate;
    } catch (e) {
      this.log('deliver result: ' + e.message);
    }
  }

  /** Open a URL in the controlled Cốc Cốc tab (new tab if none attached). */
  async openUrl(url) {
    if (!this.cdp) await this.start();
    await this.Page.navigate({ url });
    return { engine: 'coccoc', url };
  }

  killTree(pid) {
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        // Sync: shutdown paths must not race the process exiting.
        execFileSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 5000, stdio: 'ignore' });
      } else {
        process.kill(pid);
      }
    } catch (e) {
      try { process.kill(pid); } catch (e2) { this.log('killTree: ' + e.message); }
    }
  }

  async stop() {
    const pid = this.child && this.child.pid;
    const profileDir = this.profiles.coccocProfileDir();
    try {
      if (this.cdp && this._bindingHandler) this.cdp.off('Runtime.bindingCalled', this._bindingHandler);
    } catch (e) { /* ignore */ }
    this._bindingHandler = null;
    try { if (this.cdp) await this.cdp.close(); } catch (e) { /* ignore */ }
    this.cdp = null;

    // The launcher exits on its own, so killing its PID is not enough: close
    // every Cốc Cốc process running on OUR profile. The user's own windows use
    // a different --user-data-dir and are never touched.
    const ours = this.findProfilePids(profileDir);
    if (pid && !ours.includes(pid)) ours.push(pid);
    ours.forEach((p) => this.killTree(p));
    this.child = null;
    return { engine: 'coccoc', stopped: true, killedPid: pid || null, killedProcesses: ours.length };
  }

  status() {
    return {
      engine: 'coccoc',
      label: 'Cốc Cốc (trình duyệt ngoài, điều khiển qua DevTools)',
      running: !!this.child || !!this.cdp,
      profile: this.profiles.describe(),
    };
  }
}

module.exports = { CocCocBrowser, BrowserUnavailableError };
