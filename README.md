# Zena Browser AI

Electron + React + TypeScript desktop browser with an integrated AI assistant:
select text on any page, press **C** (or right-click → *Ask Zena AI*) and the
answer appears inline — a tiny dot on the correct option, or stealth text that
blends into the page. AI runs in a local FastAPI backend. The shipped app is
named **Zena**.

## Architecture (MVC + Service layer)

```
VIEW (React chrome · in-page overlay)
   │ window.zena bridge (preload/chrome.ts)   ← contextIsolation, no Node
   ▼
CONTROLLER  src/main/controllers/browser.controller.ts
   · window/tab lifecycle (WebContentsView), navigation, context menu, IPC
   ▼
SERVICE     ai.service.ts · settings.service.ts   (+ backend services)
   ▼
MODEL       src/shared/types.ts (domain + validation)
REPOSITORY  settings.service.ts — JSON file in userData (the only persisted state)
```

```
src/
  main/         Electron main process
    index.ts                    bootstrap (thin)
    controllers/browser.controller.ts
    services/ai.service.ts      → FastAPI backend (never called by views)
    services/settings.service.ts (repository: zena-settings.json)
  preload/
    chrome.ts                   restricted bridge for the React chrome
    overlay.ts                  per-tab: selection capture, hotkeys,
                                Shadow-DOM floating overlay (isolated world)
  renderer/     React chrome UI (View): TabBar, AddressBar, SettingsPanel
  shared/       types.ts (models+validation) · ipc.ts (channel contract)
backend/        FastAPI AI service
  app/api/ask.py                POST /api/ask
  app/api/models.py             registry/health/test/benchmark admin API
  app/services/question_detector.py  classifies MC / essay / programming / normal
  app/services/task_detector.py      maps intent+context → 14 routing tasks
  app/services/model_registry.py     Model Registry (app/data/ai_registry.json)
  app/services/model_router.py       Intelligent Router + auto fallback + circuit breaker
  app/services/health_monitor.py     per-model health from REAL request outcomes
  app/services/benchmark.py          benchmark engine (app/data/benchmark_dataset.json)
  app/services/prompt_builder.py     context assembly
  app/services/ai_provider.py        OpenAI SDK → AI Box gateway (single provider)
  app/models/schemas.py              pydantic mirror of the shared models
```

## AI routing

- Gateway `https://api.ai-box.vn/v1` qua OpenAI SDK; key chỉ trong `backend/.env`.
- Model + policy nằm trong **một file**: `backend/app/data/ai_registry.json`
  (verified chỉ sau API test thật; `ds/*` = 503 trên AI Box ⇒ loại auto-select).
- Router: task → capability filter → verified/enabled/health gate → policy
  order (tối đa 2 fallback; không retry auth/invalid; circuit breaker).
- Metadata mỗi response: `task_type`, `routing{selected_model, fallback_used,
  selection_reason}`, `metrics{latency_ms, tokens, estimated_cost=null —
  AI Box không công bố bảng giá}`.
- Settings → tab **AI Models**: bật/tắt model, pin default, test model thật,
  chạy benchmark; overlay hiện model đã dùng (hover = lý do router chọn).

## Run

```bash
npm install
npm run build          # also: npm run typecheck / npm run dev (HMR)

# backend (separate terminal) — CHỈ cần khi chạy ở chế độ dev;
# bản desktop đã nhúng sẵn ZenaBackend.exe tự khởi động
cd backend
pip install -r requirements.txt
copy .env.example .env   # rồi điền ZENA_AI_API_KEY của AI Box vào backend/.env
python -m uvicorn app.main:app --host 127.0.0.1 --port 8734

# app
npm start              # built app  (or `npm run dev` for development)
```

## Features

- Tabs (Ctrl+T / Ctrl+W / middle-click), address bar with search fallback,
  back/forward/reload/stop, per-tab loading state.
- **Smart selection**: captures selection + bounded surrounding text + nearby
  A/B/C choices + URL/title. Full page HTML is never read or sent.
- **Hotkeys**: `C` = multiple-choice answer (a period-sized dot at the END of
  the correct option line); `V` = essay/explain — answer appears as plain text
  blended into the page **and** as super-faint ghost text inside the page's own
  answer box; `Alt+S` = typing assist (each keystroke commits the next word of
  the AI answer into that box; press again for normal typing); `X` = hide ⇄
  re-show the last C/V answer **from cache — no AI re-call, no tokens** (works
  for both the MC dot and the essay ghost text); `Esc` = clear everything and
  end the session.
- **Loading cue**: while Zena is analyzing, the **site's own logo pulses**
  (opacity, fully restored afterwards) — no floating dot or spinner. Pages
  without a usable logo fall back to a single discreet dot.
- **Stealth answers**: no dialog box at all. MC marks the option with a
  6px dot in the page's own text color; essay answers render as plain text
  using the site's font/colors (soft glow keeps them readable) with a faded
  "Zena AI" source line — clearly attributed, never disguised as page content.
- **Context menu**: Ask Zena AI / Explain / Summarize / Translate — only when
  text is selected (results use the same stealth rendering).
- **Question detector** (backend): multiple-choice / essay / programming /
  normal; classification only — nothing is auto-sent and pages are never
  modified.

## Security

- `contextIsolation: true`, `nodeIntegration: false` everywhere; sandboxed-ish
  preloads expose only the vetted `window.zena` API.
- All IPC payloads are size-capped and validated (`sanitizeAiRequest` etc.).
- Navigation restricted to http(s); other schemes go to the OS; permission
  requests are denied by default.
- No cookies, credentials or page scripts are collected or executed by the
  AI flow.

## Real-browser behavior

- **Persistent logins**: tabs share the default persistent session — cookies,
  localStorage and site sessions survive restarts (log in once, stay logged
  in). User data lives in `%APPDATA%\Zena` for both dev and the packaged app.
- **Clean browser identity** (probe-verified): a Chrome 131 UA is applied at
  three levels — session, per tab and per pop-up webContents — plus a
  network-layer rewrite of `Sec-CH-UA*` hints on requests that already carry
  them. Electron's own UA (`…Zena/1.0.0 … Electron/33…`) never reaches a site.
- **Sign-in pop-ups work**: `window.open()` with window features (Google /
  Facebook / Microsoft OAuth) is allowed as a real window, so the SDK's
  `postMessage` handshake succeeds; plain `target=_blank` links still open as
  tabs. Pop-ups inherit the overlay preload, so C/V/X/Alt+S work inside them.
- **Third-party sign-in walls**: some IdPs still refuse embedded/unknown
  browsers server-side. Zena detects that page and offers to finish the login
  in the installed browser (right-click → *Mở trang này bằng trình duyệt hệ
  thống*). Zena never forges the in-page brand list to bypass an IdP check and
  never sees or stores your password.
- **Diagnostics**: `ZENA_SESSION_DEBUG=1` logs cookie set/remove events
  (name/domain/flags only — never values) to triage lost logins.
- **Optional Cốc Cốc engine** (`zenna/`): set `browser: 'coccoc'` in
  `zenna/config/browser.config.js`, or switch live in Settings → AI Models.
  Zena then launches the installed Cốc Cốc with its own DevTools port and a
  **Zena-owned profile** (`zenna-data/coccoc`, never your real Cốc Cốc
  profile), injects the same overlay over CDP and routes AI questions to the
  same AIService/Model Router. Missing Cốc Cốc → readable message + automatic
  fallback to Zena. Closing Zena kills only the instance it started.
- **Packaged app hides DevTools** (F12 / Ctrl+Shift+I are ignored) — like a
  shipped browser; development mode (`npm run dev`) keeps them available.

## Desktop build (Windows) — one-click launch

The desktop app is fully self-contained: double-click **Zena** on the Desktop
and the browser window opens while the embedded AI backend
(`resources\backend\ZenaBackend.exe`, PyInstaller — no Python install needed)
starts automatically in the background, health-checked with retries.

```bash
npm run dist            # electron-vite build + electron-builder
# backend exe (rebuild only when backend code changes):
cd backend && python -m PyInstaller --noconfirm --clean --onefile --name ZenaBackend --noconsole ^
  --collect-all uvicorn --hidden-import app.main --hidden-import dotenv ^
  --add-data "app/data;app/data" run_backend.py
```

> `run_backend.py` installs no-op `sys.stdout/stderr` writers when they are
> `None`. PyInstaller's `--noconsole` leaves them null, which makes uvicorn's
> logging raise during startup and the server silently never bind its port —
> the desktop app would then show "backend is not reachable".

Artifacts in `dist/`:
- `Zena.exe` — portable single-file app (copy anywhere, run directly)
- `Zena Setup 1.0.0.exe` — per-user installer (no admin): Desktop + Start
  Menu shortcuts, custom Zena icon, clean uninstall (user data kept)
- `win-unpacked\Zena.exe` — unpacked folder build

Lifecycle (managed by `src/main/services/backend.service.ts`):
reuse-if-running → spawn → probe `/health` (≤25s) → single-instance lock →
`taskkill /T` tree-kill on quit (no orphan processes). Runtime state lives in
`%APPDATA%\Zena\backend-state`; the API key ships only in
`resources\backend\.env` (backend process reads it; never crosses IPC).

## Tests

- `npm run typecheck`, `npm run build`
- `backend/tests/test_question_detector.py` — offline detector tests.
- AI Box: set `ZENA_AI_API_KEY` in `backend/.env` (git-ignored). Gateway
  `https://api.ai-box.vn/v1`, default model `glm-5.3`; switch via
  `ZENA_AI_MODEL` (ds/deepseek-v4-pro, ds/deepseek-flash, kimi-k3, qwen3.8-max
  have their own profiles in `app/config.py`). The key never leaves the
  backend: not in renderer, preload, IPC or logs.
