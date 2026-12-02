// ProfileManager — keeps the two browser engines' data apart, and both
// persistent. Nothing here ever deletes user data.
//
//   Zena engine   → %APPDATA%\Zena            (Electron userData: cookies,
//                   localStorage, IndexedDB — managed by Electron itself)
//   Cốc Cốc mode  → <app>/zenna-data/coccoc    (a Chromium profile owned by
//                   Zena; NEVER the user's real %LOCALAPPDATA%\CocCoc profile,
//                   so their bookmarks/extensions/cookies are untouched)
//
// Logins made inside the Cốc Cốc instance persist across restarts because the
// profile directory is reused, not recreated.

const fs = require('node:fs');
const path = require('node:path');

const ZENA_PROFILE_NAME = 'coccoc';

class ProfileManager {
  /**
   * @param {string} baseDir  absolute or relative dir for Zena-owned data
   * @param {string} [zenaDir] Electron userData path (reported for diagnostics)
   */
  constructor(baseDir, zenaDir) {
    this.baseDir = path.resolve(baseDir);
    this.zenaDir = zenaDir || null;
  }

  /** Directory handed to Cốc Cốc as --user-data-dir. Created if missing. */
  coccocProfileDir() {
    const dir = path.join(this.baseDir, ZENA_PROFILE_NAME);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** True when a previous Cốc Cốc session's data exists (= logins survive). */
  hasCoccocProfile() {
    return fs.existsSync(path.join(this.baseDir, ZENA_PROFILE_NAME, 'Default', 'Cookies'));
  }

  describe() {
    return {
      base: this.baseDir,
      coccoc: this.coccocProfileDir(),
      coccocHasCookies: this.hasCoccocProfile(),
      zenaUserData: this.zenaDir,
    };
  }
}

module.exports = { ProfileManager };
