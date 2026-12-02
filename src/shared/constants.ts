// ---------------------------------------------------------------------------
// Browser identity constants — single source of truth for the HTTP client
// fingerprint. Both the session hardening (main/index.ts) and every tab /
// pop-up webContents use these, so the UA and its client hints can never
// drift apart (a mismatched UA vs Sec-CH-UA is itself a bot signal).
// ---------------------------------------------------------------------------

/** Chrome major reported to sites. Bump together with the UA string below. */
export const CHROME_MAJOR = '131';

/**
 * Electron's default UA contains the app name and "Electron/<version>", which
 * sites and third-party login flows reject. We present a plain Chrome UA.
 */
export const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  `Chrome/${CHROME_MAJOR}.0.0.0 Safari/537.36`;

/** Sec-CH-UA brand list a real branded Chrome sends (Google keys on this). */
export const SEC_CH_UA =
  `"Not/A)Brand";v="8", "Chromium";v="${CHROME_MAJOR}", "Google Chrome";v="${CHROME_MAJOR}"`;

export const SEC_CH_UA_FULL =
  `"Not/A)Brand";v="8", "Chromium";v="${CHROME_MAJOR}.0.0.0", "Google Chrome";v="${CHROME_MAJOR}.0.0.0"`;
