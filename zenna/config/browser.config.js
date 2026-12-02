// Zena browser selection — the single switch for which engine opens pages.
//
//   browser: 'zena'    → the built-in Electron browser (default)
//   browser: 'coccoc'  → launch the installed Cốc Cốc browser and drive it
//
// Change `browser` to 'coccoc' (or set the ZENA_BROWSER env var) to use Cốc Cốc.
// Everything else (Question Detector, AI Router, overlay, hotkeys C/V/X/Esc,
// Alt+S assist) keeps working either way — only the rendering engine differs.
//
// Runtime override without editing this file:
//   %APPDATA%\Zena\browser-config.json  →  { "browser": "coccoc" }
module.exports = {
  browser: 'zena',

  // Empty = auto-discover the usual Windows install locations.
  // Fill in manually if Cốc Cốc lives somewhere else.
  coccocPath: '',

  // DevTools protocol port used to control the launched Cốc Cốc instance.
  debuggingPort: 9222,

  // Zena-owned profile dir (relative paths resolve against the app folder).
  // Never the user's real Cốc Cốc profile, so their bookmarks/cookies stay
  // untouched, while logins made through Zena still persist between runs.
  userDataDir: './zenna-data',
};
