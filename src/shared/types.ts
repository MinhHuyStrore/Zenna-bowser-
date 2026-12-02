// ---------------------------------------------------------------------------
// ZENA SHARED MODELS
// Domain types shared by the main process, preload scripts and the renderer.
// Pure data definitions + validation only: no UI logic, no Node/Electron APIs.
// ---------------------------------------------------------------------------

/** Intent behind an AI request (context-menu items / hotkey default). */
export type AiIntent = 'ask' | 'explain' | 'summarize' | 'translate';

/** Classification produced by the Question Detector. */
export type QuestionKind = 'multiple-choice' | 'essay' | 'programming' | 'normal';

/** One answer option detected near the selection (multiple-choice support). */
export interface QuestionChoice {
  /** Option marker as shown on the page, e.g. "A", "B", "1", "2". */
  label: string;
  /** Option body text. */
  text: string;
}

/** Everything captured from a page when the user triggers the AI. */
export interface WebSelection {
  /** Selected text, trimmed and size-capped. */
  text: string;
  /** Page URL at capture time. */
  url: string;
  /** document.title at capture time. */
  pageTitle: string;
  /** Nearby preceding text (bounded) — never the full HTML. */
  contextBefore: string;
  /** Nearby following text (bounded). */
  contextAfter: string;
  /** Detected option list, empty when the selection is not a question with choices. */
  choices: QuestionChoice[];
}

/** Request passed over IPC to the main process and forwarded to the AI backend. */
export interface AiRequest {
  intent: AiIntent;
  selection: WebSelection;
}

/** Routing decision attached to every routed AI response (Phase 10). */
export interface AiRoutingMeta {
  selectedModel: string;
  fallbackUsed: boolean;
  selectionReason: string;
  attempted: string[];
  skipped: { model: string; reason: string }[];
}

export interface AiMetricsMeta {
  latencyMs: number;
  promptTokens?: number;
  completionTokens?: number;
  /** null until AI Box publishes a price list — never faked. */
  estimatedCost?: number | null;
}

/** Reply from the AI backend, normalised by the main process. */
export interface AiResponse {
  ok: boolean;
  kind: QuestionKind;
  answer: string;
  error?: string;
  /** 'backend' = real answer, 'unavailable' = AI backend unreachable. */
  source: 'backend' | 'unavailable';
  taskType?: string;
  routing?: AiRoutingMeta;
  metrics?: AiMetricsMeta;
}

// ---- Registry / admin views (Settings UI) ---------------------------------

export interface ModelHealthView {
  status: 'HEALTHY' | 'DEGRADED' | 'UNAVAILABLE' | 'DISABLED' | 'UNVERIFIED';
  samples: number;
  success_rate: number | null;
  avg_latency_ms: number | null;
  timeouts: number;
  last_error: string | null;
  estimated_cost: number | null;
  circuit: string;
}

export interface ModelView {
  model_id: string;
  provider: string;
  verified: boolean;
  enabled: boolean;
  pinned: boolean;
  supports_text: boolean;
  supports_vision: boolean;
  supports_reasoning: boolean;
  supports_coding: boolean;
  task_capabilities: string[];
  verified_evidence?: string;
  notes?: string;
  health: ModelHealthView;
}

export interface RoutingView {
  enabled: boolean;
  auto_fallback: boolean;
  max_fallbacks: number;
  cost_optimization: boolean;
  quality_priority: boolean;
  default_model: string;
}

export interface AiAdminInfo {
  models: ModelView[];
  policies: Record<string, string[]>;
  router: RoutingView;
  key_configured: boolean;
}

/** Serializable state of one browser tab, published to the chrome UI. */
export interface BrowserTabState {
  id: number;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isActive: boolean;
}

/** Persisted user settings (SettingsService). */
export interface ZenaSettings {
  /** FastAPI AI backend base URL, no trailing slash. */
  backendUrl: string;
  /** Page opened for a new tab when no URL is given. */
  homeUrl: string;
  /** Chrome theme preference. */
  theme: 'system' | 'light' | 'dark';
}

export const DEFAULT_SETTINGS: ZenaSettings = {
  backendUrl: 'http://127.0.0.1:8734',
  homeUrl: 'https://www.wikipedia.org',
  theme: 'system',
};

/** Hard limits enforced at every trust boundary (page → IPC → main → backend). */
export const LIMITS = {
  selectionMaxChars: 20000,
  contextMaxChars: 600,
  titleMaxChars: 300,
  urlMaxChars: 2048,
  choicesMax: 12,
  /** Upper bound for a single AI answer accepted from the backend. */
  answerMaxChars: 40000,
} as const;

// ---------------------------------------------------------------------------
// Validation helpers (a Model responsibility). The main process runs these on
// every inbound IPC payload so a broken or compromised renderer cannot inject
// arbitrary data into services or the AI backend.
// ---------------------------------------------------------------------------

const INTENTS: readonly AiIntent[] = ['ask', 'explain', 'summarize', 'translate'];
const HTTP_URL = /^https?:\/\/[^\s]+$/i;

function isString(v: unknown): v is string {
  return typeof v === 'string';
}

/** Coerce to string and cap length; returns null for non-strings. */
function clampStr(v: unknown, max: number): string | null {
  if (!isString(v)) return null;
  return v.length > max ? v.slice(0, max) : v;
}

export function isAiIntent(v: unknown): v is AiIntent {
  return INTENTS.includes(v as AiIntent);
}

/** Returns a sanitized WebSelection, or null when the payload is unusable. */
export function sanitizeWebSelection(raw: unknown): WebSelection | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;

  const text = clampStr(r.text, LIMITS.selectionMaxChars);
  if (!text || text.trim().length === 0) return null;

  const url = clampStr(r.url, LIMITS.urlMaxChars) ?? '';
  // Only http(s) pages may contribute context to an AI request.
  if (!HTTP_URL.test(url)) return null;

  const choicesRaw = Array.isArray(r.choices) ? r.choices.slice(0, LIMITS.choicesMax) : [];
  const choices: QuestionChoice[] = [];
  for (const c of choicesRaw) {
    if (typeof c !== 'object' || c === null) continue;
    const cc = c as Record<string, unknown>;
    const label = clampStr(cc.label, 8);
    const body = clampStr(cc.text, 2000);
    if (label && body) choices.push({ label, text: body });
  }

  return {
    text: text.trim(),
    url,
    pageTitle: clampStr(r.pageTitle, LIMITS.titleMaxChars) ?? '',
    contextBefore: clampStr(r.contextBefore, LIMITS.contextMaxChars) ?? '',
    contextAfter: clampStr(r.contextAfter, LIMITS.contextMaxChars) ?? '',
    choices,
  };
}

/** Validates the full IPC payload of the AI-ask channel. */
export function sanitizeAiRequest(raw: unknown): AiRequest | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (!isAiIntent(r.intent)) return null;
  const selection = sanitizeWebSelection(r.selection);
  if (!selection) return null;
  return { intent: r.intent, selection };
}

/** Validates a renderer-supplied partial settings object before persistence. */
export function sanitizeSettings(raw: unknown): Partial<ZenaSettings> | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const out: Partial<ZenaSettings> = {};

  if (isString(r.backendUrl)) {
    const u = r.backendUrl.trim().slice(0, LIMITS.urlMaxChars);
    if (HTTP_URL.test(u)) out.backendUrl = u.replace(/\/+$/, '');
  }
  if (isString(r.homeUrl)) {
    const u = r.homeUrl.trim().slice(0, LIMITS.urlMaxChars);
    if (HTTP_URL.test(u)) out.homeUrl = u;
  }
  if (r.theme === 'light' || r.theme === 'dark' || r.theme === 'system') {
    out.theme = r.theme;
  }
  return out;
}

/** Normalizes typed input into a loadable URL; returns null when invalid.
 *  Full URLs load as-is; anything that isn't a bare host gets a web search. */
export function normalizeInputUrl(input: unknown): string | null {
  if (!isString(input)) return null;
  const raw = input.trim().slice(0, LIMITS.urlMaxChars);
  if (raw.length === 0) return null;

  if (HTTP_URL.test(raw)) return raw;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) return null; // block file:, javascript:, data:, ...

  // Bare host forms (no spaces) navigate directly.
  if (!/\s/.test(raw)) {
    if (raw === 'localhost' || /^localhost:\d+$/.test(raw)) return `http://${raw}`;
    if (/^\d+(\.\d+){3}(:\d+)?$/.test(raw)) return `http://${raw}`;
    if (/\.[a-z]{2,}$/i.test(raw)) return `https://${raw}`;
  }
  // Everything else (spaces, multi-word, single unknown token) → search.
  return `https://duckduckgo.com/?q=${encodeURIComponent(raw)}`;
}

/** True for mailto/tel and similar non-renderable schemes. */
export function isExternalProtocolUrl(url: string): boolean {
  return /^(mailto|tel|sms|webcal|geo|callto|skype|whatsapp|slack|zoommtg|obsidian|x-apple-data-connectors):/i.test(url);
}

/** True when a URL may be opened inside the browser tabs. */
export function isNavigableUrl(url: string): boolean {
  return HTTP_URL.test(url);
}
