// ---------------------------------------------------------------------------
// BackendService — owns the AI backend process lifecycle (one-click launch).
//
//  • packaged: spawns resources\backend\ZenaBackend.exe (PyInstaller, in-process
//    uvicorn — no Python install, no console window, no shell)
//  • dev: reuses an already-running backend, else spawns `python -m uvicorn`
//  • never duplicates: an existing healthy backend on the port is reused
//  • health-checked with bounded retries before features are marked ready
//  • child is killed on app quit (detached trees would orphan python.exe)
//  • ZENA_STATE_DIR routes runtime state to userData; the shipped .env (API
//    key) is read ONLY by the backend process — never through IPC/renderer.
// ---------------------------------------------------------------------------

import { app } from 'electron';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { SettingsService } from './settings.service';

const HOST = '127.0.0.1';
const PORT = 8734;
const HEALTH_URL = `http://${HOST}:${PORT}/health`;

interface HealthInfo {
  status?: string;
  engine?: string;
  model?: string;
  key_configured?: boolean;
}

class BackendServiceImpl {
  private child: ChildProcess | null = null;
  private starting: Promise<boolean> | null = null;
  private ready = false;
  private lastError = '';

  isReady(): boolean {
    return this.ready;
  }

  status(): { running: boolean; owned: boolean; error: string; url: string } {
    return {
      running: this.ready,
      owned: !!this.child && !this.child.killed,
      error: this.lastError,
      url: `http://${HOST}:${PORT}`,
    };
  }

  /** Ensure a healthy backend exists (reuse → spawn → retry). Idempotent. */
  async ensure(): Promise<boolean> {
    if (await this.ping()) {
      this.ready = true;
      return true;
    }
    if (this.starting) return this.starting;
    this.starting = this.startAndProbe().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async startAndProbe(): Promise<boolean> {
    const spawned = this.spawnBackend();
    if (!spawned) {
      this.lastError = 'backend binary not found';
      return false;
    }
    // PyInstaller onefile unpacks to temp on first launch: allow ~25s.
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 1000));
      if (this.child?.exitCode != null) {
        this.lastError = `backend exited (code ${this.child.exitCode})`;
        this.child = null;
        return false;
      }
      if (await this.ping()) {
        this.ready = true;
        this.lastError = '';
        return true;
      }
    }
    this.lastError = 'backend health check timed out';
    return false;
  }

  /** Manual reconnect from the UI (Settings → retry). */
  async retry(): Promise<boolean> {
    this.ready = false;
    return this.ensure();
  }

  // ---- internals ----------------------------------------------------------

  private backendExe(): string | null {
    const p = join(process.resourcesPath ?? '', 'backend', 'ZenaBackend.exe');
    return existsSync(p) ? p : null;
  }

  private spawnBackend(): boolean {
    const stateDir = join(app.getPath('userData'), 'backend-state');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ZENA_STATE_DIR: stateDir,
      PYTHONIOENCODING: 'utf-8',
    };
    delete env.ELECTRON_RUN_AS_NODE;

    const packaged = this.backendExe();
    try {
      const child = packaged
        ? spawn(packaged, ['--host', HOST, '--port', String(PORT)], {
            env,
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'ignore'],
          })
        : spawn(
            // Dev fallback: system python running uvicorn from the repo backend/.
            process.platform === 'win32' ? 'python' : 'python3',
            ['-m', 'uvicorn', 'app.main:app', '--host', HOST, '--port', String(PORT)],
            { cwd: join(app.getAppPath(), 'backend'), env, windowsHide: true, stdio: ['ignore', 'ignore', 'ignore'] }
          );
      child.on('exit', () => {
        this.ready = false;
        this.child = null;
      });
      child.on('error', (err) => {
        this.lastError = `spawn failed: ${(err as Error).message}`;
        this.ready = false;
        this.child = null;
      });
      this.child = child;
      return true;
    } catch (err) {
      this.lastError = (err as Error).message;
      return false;
    }
  }

  private async ping(timeoutMs = 1500): Promise<HealthInfo | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(HEALTH_URL, { signal: controller.signal });
      if (!res.ok) return null;
      return (await res.json()) as HealthInfo;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Kill the whole backend process tree. Synchronous on Windows: app quit
   *  must not race an async taskkill, or the child would outlive us. */
  shutdown(): void {
    const pid = this.child?.pid;
    this.child = null;
    this.ready = false;
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        spawnSync('taskkill', ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 5000 });
      } else {
        process.kill(pid);
      }
    } catch {
      try { process.kill(pid); } catch { /* already gone */ }
    }
  }

  /**
   * Boot orchestration: if the configured backend URL is the managed local
   * port, ensure our embedded backend is up. Remote URLs are left alone.
   */
  async boot(): Promise<{ ok: boolean; error: string }> {
    const { backendUrl } = await SettingsService.get();
    if (!isManagedUrl(backendUrl)) return { ok: true, error: '' };
    const ok = await this.ensure();
    return { ok, error: ok ? '' : this.lastError || 'backend unavailable' };
  }

  /** Self-heal hook for AIService: called when a request hit an unreachable local backend. */
  async ensureForUrl(backendUrl: string): Promise<boolean> {
    if (!isManagedUrl(backendUrl)) return false;
    return this.ensure();
  }
}

function isManagedUrl(url: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost):8734(\/?)$/.test((url || '').trim());
}

export const BackendService = new BackendServiceImpl();
