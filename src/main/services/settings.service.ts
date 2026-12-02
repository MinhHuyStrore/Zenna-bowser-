// ---------------------------------------------------------------------------
// SettingsService — persistence for user settings.
// Acts as the project's only repository: a small JSON file in userData.
// (SQLite would be unjustified: one flat record, no querying needed.)
// ---------------------------------------------------------------------------

import { app } from 'electron';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DEFAULT_SETTINGS, sanitizeSettings, type ZenaSettings } from '../../shared/types';

const FILE_NAME = 'zena-settings.json';

class SettingsServiceImpl {
  private cache: ZenaSettings | null = null;
  private writeQueued = false;

  private get filePath(): string {
    return join(app.getPath('userData'), FILE_NAME);
  }

  /** Load once from disk, falling back to defaults; never throws. */
  async get(): Promise<ZenaSettings> {
    if (this.cache) return this.cache;
    try {
      const raw = JSON.parse(await readFile(this.filePath, 'utf8'));
      const patch = sanitizeSettings(raw) ?? {};
      this.cache = { ...DEFAULT_SETTINGS, ...patch };
    } catch {
      this.cache = { ...DEFAULT_SETTINGS };
    }
    return this.cache;
  }

  /** Merge a validated patch, persist (debounced), return full settings. */
  async update(patch: unknown): Promise<ZenaSettings> {
    const current = await this.get();
    const clean = sanitizeSettings(patch);
    if (!clean) return current;

    this.cache = { ...current, ...clean };
    this.schedulePersist();
    return this.cache;
  }

  private schedulePersist(): void {
    if (this.writeQueued) return;
    this.writeQueued = true;
    // Coalesce rapid bursts (e.g. text fields) into one disk write.
    setTimeout(() => {
      this.writeQueued = false;
      this.persist().catch((err) => console.error('[settings] persist failed', err));
    }, 200);
  }

  private async persist(): Promise<void> {
    if (!this.cache) return;
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, JSON.stringify(this.cache, null, 2), 'utf8');
  }
}

export const SettingsService = new SettingsServiceImpl();
