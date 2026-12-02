// ---------------------------------------------------------------------------
// BrowserModeService — the single TypeScript boundary to the plain-JS
// `zenna/browser` module (BrowserManager / CocCocBrowser / ProfileManager).
//
// Why require() at runtime instead of import: the zenna/ module is CommonJS
// and owns an external browser process; loading it from app.getAppPath()
// resolves identically in dev and inside the packaged asar, and keeps it out
// of the renderer bundle.
//
// The default engine stays Zena (Electron). Choosing 'coccoc' makes page opens
// happen in the installed Cốc Cốc browser, driven over DevTools. Any failure
// (not installed, port busy) logs a readable reason and falls back to Zena —
// the app always opens a browser.
// ---------------------------------------------------------------------------

import { app } from 'electron';
import { join } from 'node:path';

import { AIService } from './ai.service';
import type { AiRequest } from '../../shared/types';
import type { BrowserController } from '../controllers/browser.controller';

export interface EngineStatus {
  active: { engine: string; label?: string; running?: boolean };
  requested: string;
  fallbackNotice: string | null;
  profiles: Record<string, unknown>;
}

interface BrowserManagerLike {
  start(): Promise<unknown>;
  openUrl(url: string): Promise<unknown>;
  stop(): Promise<unknown>;
  status(): EngineStatus;
}

type ManagerCtor = new (deps: {
  config: unknown;
  controller: BrowserController;
  askAi: (req: AiRequest) => Promise<unknown>;
  userDataDir: string;
  log: (msg: string) => void;
}) => BrowserManagerLike;

const CONFIG_PATH = join('zenna', 'config', 'browser.config.js');
const MANAGER_PATH = join('zenna', 'browser', 'BrowserManager.js');

class BrowserModeServiceImpl {
  private manager: BrowserManagerLike | null = null;
  private controller: BrowserController | null = null;
  private lastError = '';

  /** Engine currently serving page opens. */
  activeEngine(): string {
    try {
      return this.manager?.status().active.engine ?? 'zena';
    } catch {
      return 'zena';
    }
  }

  isCoccocActive(): boolean {
    return this.activeEngine() === 'coccoc';
  }

  /** Instantiate + start the configured engine. Idempotent. */
  async init(controller: BrowserController): Promise<EngineStatus | { error: string }> {
    this.controller = controller;
    if (this.manager) return this.manager.status();
    try {
      const root = app.getAppPath();
      const { BrowserManager } = require(join(root, MANAGER_PATH)) as { BrowserManager: ManagerCtor };
      const config = require(join(root, CONFIG_PATH));
      this.manager = new BrowserManager({
        config,
        controller,
        askAi: (req: AiRequest) => AIService.ask(req),
        userDataDir: app.getPath('userData'),
        log: (msg: string) => console.log('[zenna/browser] ' + msg),
      });
      await this.manager.start();
      return this.manager.status();
    } catch (err) {
      this.lastError = (err as Error).message;
      this.manager = null;
      console.warn('[zenna/browser] init failed: ' + this.lastError);
      return { error: this.lastError };
    }
  }

  /** Route a page open to the active engine. false → caller opens a Zena tab. */
  async openUrl(url: string): Promise<boolean> {
    if (!this.manager || !this.isCoccocActive()) return false;
    try {
      await this.manager.openUrl(url);
      return true;
    } catch (err) {
      console.warn('[zenna/browser] openUrl failed, using Zena:', (err as Error).message);
      return false;
    }
  }

  status(): EngineStatus | { error: string } {
    if (!this.manager) return { error: this.lastError || 'browser mode not initialised' };
    return this.manager.status();
  }

  /** Persist the engine choice (survives restart) and switch immediately. */
  async setEngine(engine: 'zena' | 'coccoc'): Promise<EngineStatus | { error: string }> {
    const { writeFileSync, mkdirSync } = require('node:fs') as typeof import('node:fs');
    const dir = app.getPath('userData');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'browser-config.json'), JSON.stringify({ browser: engine }, null, 2), 'utf8');

    await this.shutdown();
    if (!this.controller) return { error: 'browser mode not initialised' };
    return this.init(this.controller);
  }

  /** Stop the external engine only; Zena tabs belong to the app window. */
  async shutdown(): Promise<void> {
    if (!this.manager) return;
    await this.manager.stop().catch(() => undefined);
    this.manager = null;
  }
}

export const BrowserModeService = new BrowserModeServiceImpl();
