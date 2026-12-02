// ---------------------------------------------------------------------------
// PRELOAD (tab contents) — the in-page half of the Smart Selection Engine.
//
// Runs in each web tab's ISOLATED world: it can read the DOM but the site's
// own JavaScript cannot reach ipcRenderer or any privileged state. Handles:
//   • selection capture + context building (bounded, never full HTML)
//   • hotkeys: C = ask about selection, V = hide overlay, Esc = close popup
//   • native context-menu capture requests from the main process
//   • the Shadow-DOM floating overlay (top-right, collapsible, themable)
// ---------------------------------------------------------------------------

import { ipcRenderer } from 'electron';
import { IPC, type OverlayAskPayload, type OverlayCapturePayload, type OverlayPushPayload } from '../shared/ipc';
import { LIMITS, sanitizeWebSelection, type AiIntent, type AiResponse, type QuestionChoice, type WebSelection } from '../shared/types';

// ===========================================================================
// ContextBuilderService (page side)
// ===========================================================================

/** True when focus is inside an editable surface — hotkeys must not hijack typing. */
function isEditableTarget(t: EventTarget | null): boolean {
  if (!(t instanceof HTMLElement)) return false;
  const tag = t.tagName.toLowerCase();
  return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;
}

function clamp(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) : s;
}

/** Marker lines like "A. xxx" / "(B) xxx" / "1) xxx" adjacent to the selection. */
const CHOICE_RE = /^\s*\(?\s*([A-D])\s*[.\)、,，:：]\s*(\S.{1,300})$/;

/** Parse A–D option lines out of a block of (inner)text, in reading order. */
function parseChoiceLines(text: string): QuestionChoice[] {
  const out: QuestionChoice[] = [];
  for (const line of text.split(/\n+/)) {
    const m = CHOICE_RE.exec(line.trim());
    if (m) out.push({ label: m[1].toUpperCase(), text: m[2].trim().slice(0, 300) });
    if (out.length >= LIMITS.choicesMax) break;
  }
  return out;
}

/**
 * MathJax/KaTeX renders each formula as separate innerText lines
 * ("A. \n 3 \n f \n 0"), so line parsing fails. Collapse whitespace/newlines
 * and scan labels inline.
 */
function parseChoiceLinesLoose(text: string): QuestionChoice[] {
  const flat = text.replace(/\s+/g, ' ');
  // Bodies may legitimately contain A–D letters ("Beijing"), so the match
  // stops at the NEXT label boundary instead of excluding those characters.
  const re = /(?:^|\s)([A-D])\s*[.、)]\s*(.{1,120}?)(?=(?:\s[A-D]\s*[.、)]|$))/g;
  const out: QuestionChoice[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(flat)) !== null && out.length < LIMITS.choicesMax) {
    const body = m[2].trim();
    if (body) out.push({ label: m[1].toUpperCase(), text: body.slice(0, 300) });
  }
  return out;
}

function parseChoicesAny(text: string): QuestionChoice[] {
  const strict = parseChoiceLines(text);
  return strict.length >= 2 ? strict : parseChoiceLinesLoose(text);
}

/** How many "Câu N" / "Question N" markers a block contains. */
const QUESTION_MARK = /(?:câu|question)\s*\d+/gi;
function questionCount(text: string): number {
  return (text || '').match(QUESTION_MARK)?.length ?? 0;
}

function parseNearbyChoices(root: Text, side: 'before' | 'after'): QuestionChoice[] {
  const choices: QuestionChoice[] = [];
  const walker = side === 'before' ? root.previousSibling : root.nextSibling;
  let node: Node | null = walker;
  let guard = 0;
  while (node && guard++ < 40 && out_limit(choices)) {
    const text = node.textContent?.trim();
    if (text) choices.push(...parseChoiceLines(text));
    node = side === 'before' ? node.previousSibling : node.nextSibling;
  }
  return choices;
}

function out_limit(c: QuestionChoice[]): boolean {
  return c.length < LIMITS.choicesMax;
}

/**
 * Quiz pages put options in the same block as the stem even when the user
 * only selects the stem. MathJax/KaTeX splits formulas into separate
 * innerText lines and quiz pages hold many questions, so we flatten
 * whitespace, locate the stem, parse option labels AFTER it, and stop at
 * the next question / explanation block marker.
 */
function findChoicesNearSelection(startEl: Element | null, stem: string): QuestionChoice[] {
  const flatProbe = stem.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 60);
  let el = startEl;
  let hops = 0;
  while (el && hops++ < 10) {
    const raw = (el as HTMLElement).innerText ?? el.textContent ?? '';
    if (raw.length > 20000) break;
    if (flatProbe) {
      const flat = raw.replace(/\s+/g, ' ');
      const pos = flat.toLowerCase().indexOf(flatProbe);
      if (pos >= 0) {
        let after = flat.slice(pos + flatProbe.length);
        const stop = after.search(/\s(?:câu\s*\d|question\s*\d|hướng\s*dẫn|lời\s*giải|đáp\s*án\s*đúng|explanation)/i);
        if (stop > 0) after = after.slice(0, stop);
        const parsed = parseChoiceLinesLoose(after.slice(0, 1500));
        if (parsed.length >= 2) return parsed;
        // Stem located but no options follow it here: on a multi-question
        // page, scanning further up would grab ANOTHER question's options.
        if (questionCount(flat) > 1) return [];
      }
    }
    if (raw.length <= 4000 && questionCount(raw) <= 1) {
      // Single-question page: whole-block scan is safe.
      const parsed = parseChoicesAny(raw);
      if (parsed.length >= 2) return parsed;
    }
    el = el.parentElement;
  }
  return [];
}

function textAround(anchor: Node, offset: number, direction: -1 | 1, maxChars: number): string {
  // Walk siblings (up to 10) collecting plain text near the selection.
  let collected = '';
  let node: Node | null = anchor;
  let guard = 0;
  while (node && guard++ < 10 && collected.length < maxChars) {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = node.textContent ?? '';
      const piece = direction === 1 ? t.slice(offset) : t.slice(0, offset);
      collected = direction === 1 ? collected + piece : piece + collected;
      offset = direction === 1 ? 0 : t.length;
    } else if (node.nodeType === Node.ELEMENT_NODE && !(node as Element).closest('script,style')) {
      const t = (node as Element).textContent ?? '';
      collected = direction === 1 ? collected + t : t + collected;
      offset = t.length;
    }
    node = direction === 1 ? node.nextSibling : node.previousSibling;
  }
  const cut = direction === 1 ? clamp(collected, maxChars) : collected.slice(-maxChars);
  return cut.trim();
}

/** Capture selection + page context into a sanitized WebSelection (or null). */
function captureSelection(): WebSelection | null {
  const sel = window.getSelection();
  const raw = sel?.toString() ?? '';
  if (!raw.trim() || !sel || sel.rangeCount === 0) return null;

  const range = sel.getRangeAt(0);
  const anchor = range.startContainer;
  const parentEl = anchor.nodeType === Node.TEXT_NODE ? anchor.parentElement : (anchor as Element);

  // Never harvest text from our own overlay or from scripts/styles.
  if (!parentEl || parentEl.closest('script,style') || parentEl.closest('[data-zena-overlay]')) return null;
  lastSelectionEl = parentEl;

  const before = textAround(anchor, range.startOffset, -1, LIMITS.contextMaxChars);
  const afterEnd = range.endContainer;
  const after = textAround(afterEnd, range.endOffset, 1, LIMITS.contextMaxChars);

  // Choices: sibling scan first (cheap), then ancestor-block scan so that
  // selecting ONLY the question stem still captures A/B/C/D options.
  const rawTrim = raw.trim();
  let choices: QuestionChoice[] =
    anchor.nodeType === Node.TEXT_NODE ? parseNearbyChoices(anchor as Text, 'after') : [];
  if (choices.length < 2) choices = findChoicesNearSelection(parentEl, rawTrim);

  const candidate = {
    text: clamp(raw.trim(), LIMITS.selectionMaxChars),
    url: location.href,
    pageTitle: clamp(document.title, LIMITS.titleMaxChars),
    contextBefore: before,
    contextAfter: after,
    choices,
  };
  return sanitizeWebSelection(candidate);
}

// ===========================================================================
// Floating overlay (Shadow DOM — cannot affect host page layout)
// ===========================================================================

const OVERLAY_ID = 'zena-overlay-host';
const INLINE_ATTR = 'data-zena-answer';
let host: HTMLElement | null = null;
let shadow: ShadowRoot | null = null;
let pill: HTMLElement | null = null;
let noteEl: HTMLElement | null = null;
let pending = new Map<number, AiIntent>();
let requestId = 0;

/**
 * Last C/V answer kept in memory so X (or pressing C/V again on the same
 * selection) can hide/re-show WITHOUT calling the AI again — no extra tokens.
 */
interface CachedAnswer {
  kind: 'mc' | 'note';
  intent: AiIntent;
  selectionText: string;
  response: AiResponse;
  snippet: string;
  choices: QuestionChoice[];
  hidden: boolean;
}
let lastAnswer: CachedAnswer | null = null;
/** Element the last valid selection lived in — used to locate the answer box. */
let lastSelectionEl: Element | null = null;

const css = `
:host { all: initial; }
.note { position: fixed; top: 16px; right: 16px; width: 430px; max-width: calc(100vw - 32px);
  max-height: 65vh; overflow-y: auto; z-index: 2147483647; padding: 10px 14px;
  border-radius: 8px; white-space: pre-wrap; word-break: break-word; direction: ltr;
  text-align: start; line-height: 1.6; }
.note[hidden] { display: none; }
.note::-webkit-scrollbar { width: 6px; } .note::-webkit-scrollbar-thumb { background: rgba(128,128,128,.35); border-radius: 6px; }
.note .src { opacity: .5; font-size: .85em; }
.pill { position: fixed; top: 14px; right: 14px; z-index: 2147483647; display: flex;
  align-items: center; padding: 5px 10px; border-radius: 99px; background: var(--bg, rgba(255,255,255,.9));
  color: var(--muted, #6b7280); font-family: inherit; font-size: 11.5px; opacity: .9;
  box-shadow: 0 4px 14px rgba(0,0,0,.18), 0 0 0 1px var(--border, rgba(0,0,0,.15)); }
.pill[hidden] { display: none; }
.pill--dot { padding: 8px; }
.pill--dot::before { content: ''; width: 9px; height: 9px; border-radius: 50%;
  background: var(--accent, #7c5cff); animation: zena-pulse 1.1s ease-in-out infinite; }
.pill--err::before { content: ''; width: 9px; height: 9px; border-radius: 50%;
  background: #e5484d; }
@keyframes zena-pulse { 0%,100% { opacity:.35 } 50% { opacity:.9 } }
`;

function prefersDark(): boolean {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false;
}

// --- Page-adaptive theming: panel blends into the site's own palette -------

interface RGB { r: number; g: number; b: number; a: number }

function parseColor(s: string): RGB | null {
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+))?\s*\)/.exec(s);
  if (!m) return null;
  return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : parseFloat(m[4]) };
}

function effectiveBg(): RGB {
  let node: Element | null = document.body;
  while (node) {
    const c = parseColor(getComputedStyle(node).backgroundColor);
    if (c && c.a > 0.05) return c;
    node = node.parentElement;
  }
  return prefersDark() ? { r: 24, g: 26, b: 32, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
}

function effectiveFg(): RGB {
  const c = parseColor(getComputedStyle(document.body).color);
  if (c) return c;
  return prefersDark() ? { r: 232, g: 234, b: 240, a: 1 } : { r: 27, g: 29, b: 35, a: 1 };
}


const SUB: Record<string, string> = {
  '0': '₀', '1': '₁', '2': '₂', '3': '₃', '4': '₄', '5': '₅', '6': '₆', '7': '₇', '8': '₈', '9': '₉',
};
const SUP: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹',
};

function latexToText(s: string): string {
  if (!/[\\$]/.test(s)) return s;
  let t = s;
  t = t.replace(/\\\[([\s\S]*?)\\\]/g, '\n$1\n'); // \[..\] display blocks
  t = t.replace(/\\\[|\\\]|\\\(|\\\)|\$\$|\$/g, ' ');
  t = t.replace(/\\frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/g, '($1)/($2)');
  t = t.replace(/\\sqrt\s*\{([^{}]*)\}/g, '√($1)');
  t = t.replace(/\\(?:text|mathrm|mathit|mathbf|operatorname)\s*\{([^{}]*)\}/g, '$1');
  t = t.replace(/\\times/g, '×').replace(/\\cdot/g, '·').replace(/\\div/g, '÷');
  t = t.replace(/\\pm/g, '±').replace(/\\approx/g, '≈').replace(/\\le(?:qsl)?\b/g, '≤').replace(/\\ge(?:qsl)?\b/g, '≥');
  t = t.replace(/\\(?:ldots|cdots|dots)/g, '…');
  t = t.replace(/\\alpha/g, 'α').replace(/\\beta/g, 'β').replace(/\\gamma/g, 'γ').replace(/\\Delta/g, 'Δ');
  t = t.replace(/\\/, ' '); // \\ line breaks and any leftover macro slash
  t = t.replace(/_\{(\d)\}/g, (_, d) => SUB[d] ?? '_' + d).replace(/_(\d)/g, (_, d) => SUB[d] ?? '_' + d);
  t = t.replace(/\^\{(\d)\}/g, (_, d) => SUP[d] ?? '^' + d).replace(/\^(\d)/g, (_, d) => SUP[d] ?? '^' + d);
  t = t.replace(/[{}]/g, '').replace(/;\s*/g, ' ').replace(/[ \t]{2,}/g, ' ');
  return t.replace(/\n{3,}/g, '\n\n').trim();
}

function ensureOverlay(): void {
  if (host && document.contains(host)) return;
  if (!document.documentElement) return;
  host = document.createElement('div');
  host.id = OVERLAY_ID;
  host.setAttribute('data-zena-overlay', '');
  shadow = host.attachShadow({ mode: 'open' });
  const style = document.createElement('style');
  style.textContent = css;
  shadow.appendChild(style);

  // Stealth answer: plain text that blends into the page (no box, no icon).
  const note = document.createElement('div');
  note.className = 'note';
  note.setAttribute('data-role', 'note');
  note.hidden = true;
  shadow.appendChild(note);
  noteEl = note;
  document.documentElement.appendChild(host);
}

/**
 * Paint the stealth note with the page's own font + colors: text color from
 * the site, a soft glow in the site's background color so the text stays
 * readable over anything, and no box at all.
 */
function themeNote(): void {
  if (!noteEl) return;
  const bg = effectiveBg();
  const fg = effectiveFg();
  const bodyStyle = getComputedStyle(document.body);
  noteEl.style.fontFamily = bodyStyle.fontFamily || 'inherit';
  noteEl.style.fontSize = bodyStyle.fontSize || '16px';
  noteEl.style.color = `rgba(${fg.r},${fg.g},${fg.b},0.95)`;
  noteEl.style.textShadow =
    `0 0 8px rgba(${bg.r},${bg.g},${bg.b},.95), 0 0 3px rgba(${bg.r},${bg.g},${bg.b},1)`;
}

/** Show the answer as plain page-blended text only — no icons, no labels.
 *  The AI origin stays available on hover (tooltip), never as on-screen ink. */
function renderNote(resp: AiResponse, snippet: string): void {
  ensureOverlay();
  if (!noteEl) return;
  themeNote();
  hidePill();
  noteEl.innerHTML = '';
  const text = resp.ok ? latexToText(resp.answer) || '(empty answer)' : 'Zena: ' + (resp.error || 'không thể trả lời');
  noteEl.textContent = text;

  const r = resp.routing;
  const bits: string[] = ['Trả lời bởi Zena AI'];
  if (r?.selectedModel) bits.push(r.selectedModel);
  if (typeof resp.metrics?.latencyMs === 'number' && resp.metrics.latencyMs > 0) {
    bits.push(`${(resp.metrics.latencyMs / 1000).toFixed(1)}s`);
  }
  if (r?.selectionReason) bits.push(`router: ${r.selectionReason}`);
  if (snippet) bits.push(`selection: ${snippet}`);
  noteEl.title = bits.join(' · ');

  noteEl.hidden = false;
  noteEl.scrollTop = 0;
}

function hideNote(): void {
  if (noteEl) noteEl.hidden = true;
}

function isNoteVisible(): boolean {
  return !!noteEl && !noteEl.hidden;
}

function hideAll(): void {
  stopLoadingCue();
  clearInlineMarks();
  hidePill();
  hideNote();
  hideGhostPreview(); // keep ghost state so X can re-show it from memory
}

/** Re-render the cached answer from memory — zero API calls, zero tokens. */
function applyLastAnswer(): void {
  if (!lastAnswer) return;
  hideAll();
  if (lastAnswer.kind === 'mc') {
    const letter = extractAnswerLetter(lastAnswer.response.answer);
    const ok = !!letter && highlightAnswer(lastAnswer.response.answer, lastAnswer.choices);
    if (!ok) renderNote(lastAnswer.response, lastAnswer.snippet);
  } else {
    renderNote(lastAnswer.response, lastAnswer.snippet);
    showGhostPreview();
  }
  lastAnswer.hidden = false;
}

/** X: hide ⇄ re-show the last C/V result without re-asking the AI. */
function toggleLastAnswer(): boolean {
  if (!lastAnswer) return false;
  if (lastAnswer.hidden) {
    applyLastAnswer();
  } else {
    lastAnswer.hidden = true;
    hideAll();
  }
  return true;
}

// ===========================================================================
// Inline answer mode for multiple-choice (no panel — tint the option line)
// ===========================================================================

/** Paint the pill with the page's own palette (translucent dot chip). */
function themePill(p: HTMLElement): void {
  const bg = effectiveBg();
  const fg = effectiveFg();
  p.style.setProperty('--bg', `rgba(${bg.r},${bg.g},${bg.b},0.85)`);
  p.style.setProperty('--muted', `rgba(${fg.r},${fg.g},${fg.b},0.7)`);
  p.style.setProperty('--border', `rgba(${fg.r},${fg.g},${fg.b},0.18)`);
}

function ensurePill(): HTMLElement | null {
  ensureOverlay();
  if (!shadow) return null;
  if (!pill) {
    pill = document.createElement('div');
    pill.className = 'pill';
    pill.hidden = true;
    shadow.appendChild(pill);
  }
  themePill(pill);
  return pill;
}

function showPill(text: string, detail?: string, isError = false): void {
  const p = ensurePill();
  if (!p) return;
  p.textContent = text;
  p.title = detail ?? '';
  p.classList.toggle('pill--err', isError);
  p.classList.toggle('pill--dot', text === '');
  p.hidden = false;
}

function hidePill(): void {
  if (pill) pill.hidden = true;
}

// ---------------------------------------------------------------------------
// Loading cue: blink the SITE'S OWN logo while Zena is analyzing (no corner
// dot). Falls back to the dot only when the page exposes no usable logo.
// ---------------------------------------------------------------------------

const LOGO_SELECTORS = [
  'header img',
  '[class*="logo" i] img',
  '[id*="logo" i] img',
  'a[href="/"] img',
  'a[href$="index"] img',
  'img[alt*="logo" i]',
  'img[src*="logo" i]',
  '[class*="brand" i] img',
  '[class*="logo" i] svg',
  '[class*="logo" i]',
];

let logoEl: HTMLElement | null = null;
let logoPrevOpacity = '';
let logoTimer: ReturnType<typeof setInterval> | null = null;

function usableLogo(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  // header-area mark of sensible size; skip hero images / icons too tiny
  return r.width >= 18 && r.height >= 18 && r.width <= 420 && r.top < window.innerHeight * 0.4;
}

function findSiteLogo(): HTMLElement | null {
  for (const sel of LOGO_SELECTORS) {
    let nodes: NodeListOf<HTMLElement>;
    try {
      nodes = document.querySelectorAll<HTMLElement>(sel);
    } catch {
      continue;
    }
    for (const el of nodes) {
      if (el.closest(`[${INLINE_ATTR}], [${GHOST_ATTR}], [data-zena-overlay]`)) continue;
      if (usableLogo(el)) return el;
    }
  }
  return null;
}

/** Start the loading cue: pulse the page logo's opacity (fully reversible). */
function startLoadingCue(): void {
  stopLoadingCue();
  const el = findSiteLogo();
  if (!el) {
    showPill(''); // no logo on this page → keep the discreet dot
    return;
  }
  logoEl = el;
  logoPrevOpacity = el.style.opacity;
  let dim = true;
  el.style.opacity = '0.3';
  logoTimer = setInterval(() => {
    if (!logoEl || !logoEl.isConnected) {
      stopLoadingCue();
      return;
    }
    dim = !dim;
    logoEl.style.opacity = dim ? '0.3' : '1';
  }, 320);
}

/** Stop the cue and restore the logo exactly as it was. */
function stopLoadingCue(): void {
  if (logoTimer !== null) {
    clearInterval(logoTimer);
    logoTimer = null;
  }
  if (logoEl) {
    if (logoPrevOpacity) logoEl.style.opacity = logoPrevOpacity;
    else logoEl.style.removeProperty('opacity');
    logoEl = null;
    logoPrevOpacity = '';
  }
  hidePill(); // also clears the fallback dot used when no logo exists
}

/** Extract the chosen option letter from the AI answer text.
 *  Conservative: only explicit "Đáp án: X" / leading "B." / "**B**" forms.
 *  A bare A–D mention (e.g. "không có đáp án đúng trong A–D") must NOT match,
 *  otherwise we would highlight a wrong option. */
function extractAnswerLetter(answer: string): string | null {
  const pats = [
    /(?:đáp\s*án|answer|correct\s+answer|phương\s*án)\s*(?:đúng|correct)?\s*(?:là|is|seems)?\s*[:\-—]?\s*\**\s*([A-D])\b/i,
    /^\s*\**([A-D])\**\s*[.:)]/,
    /^\s*\*\*([A-D])\*\*/,
  ];
  for (const re of pats) {
    const m = re.exec(answer);
    if (!m) continue;
    // Reject range mentions like "phương án A–D" / "A-D nào đúng".
    const tail = answer.slice(m.index + m[0].length).slice(0, 3);
    if (/^[-–—~]\s*[A-D]/i.test(tail)) continue;
    return m[1].toUpperCase();
  }
  return null;
}

const norm = (s: string): string => s.replace(/\s+/g, ' ').trim();

/** Smallest element that is the option line for `label` / `choiceText`. */
function findChoiceElement(label: string, choiceText: string | undefined): HTMLElement | null {
  const want = norm(choiceText ?? '').toLowerCase();
  const wantFlat = want.replace(/\s+/g, '');
  const labelRe = new RegExp('^\\(?\\s*' + label + '\\s*[.\\)、:：]', 'i');
  let best: HTMLElement | null = null;
  let bestLen = Infinity;
  const nodes = document.querySelectorAll<HTMLElement>('li,label,p,div,span,td,th,button,dd');
  for (const node of nodes) {
    const t = norm(node.textContent ?? '');
    if (!t || t.length > 800) continue;
    const lt = t.toLowerCase();
    const flat = lt.replace(/\s+/g, '');
    const startsLabel = labelRe.test(t);
    // Whitespace-insensitive: MathJax textContent ("3f0") vs choice ("3 f 0").
    const hasText = wantFlat.length >= 3 && flat.includes(wantFlat);
    const exact = wantFlat.length > 0 && (flat === wantFlat || flat === label.toLowerCase() + wantFlat);
    if (exact || (hasText && startsLabel) || (hasText && t.length < 300)) {
      if (t.length < bestLen) {
        bestLen = t.length;
        best = node;
      }
    }
  }
  return best;
}



function clearInlineMarks(): void {
  document.querySelectorAll<HTMLElement>(`[${INLINE_ATTR}]`).forEach((el) => {
    el.removeAttribute(INLINE_ATTR);
  });
  document.querySelectorAll('[data-zena-badge]').forEach((b) => b.remove());
}

/**
 * Minimal inline answer marker: a small round dot the size of a full stop,
 * placed at the END of the correct option line, in the page's own text color
 * (currentColor) so it blends with any theme. No tint, no ring, no text.
 */
function highlightAnswer(answer: string, choices: QuestionChoice[]): boolean {
  clearInlineMarks();
  const label = extractAnswerLetter(answer);
  if (!label) return false;
  const choice = choices.find((c) => c.label.toUpperCase() === label);
  const target = findChoiceElement(label, choice?.text ?? '');
  if (!target) return false;

  target.setAttribute(INLINE_ATTR, label);

  const dot = document.createElement('span');
  dot.setAttribute('data-zena-badge', '1');
  // em units → scales with the site's own font, reads like a sentence period.
  dot.setAttribute(
    'style',
    'display:inline-block;width:.32em;height:.32em;border-radius:50%;' +
      'background:currentColor;opacity:.5;margin-left:.25em;'
  );
  dot.title = latexToText(answer).slice(0, 300);
  target.appendChild(dot);
  return true;
}

// ===========================================================================
// Essay answers: (1) faint ghost text written into the page's own answer box,
// (2) Alt+S typing assist — every keystroke commits the next word of the AI
//     answer into that box; Alt+S again returns to normal manual typing.
// ===========================================================================

const GHOST_ATTR = 'data-zena-ghost';
let ghostBox: HTMLElement | null = null;
let ghostText = '';
let assistMode = false;
let assistCursor = 0;
let ghostHidden = false;
let applyingOurValue = false;

function isEditableControl(el: Element | null): el is HTMLElement {
  if (!el) return false;
  const tag = el.tagName.toLowerCase();
  if (tag === 'textarea') return true;
  if (tag === 'input') {
    const t = ((el as HTMLInputElement).type || 'text').toLowerCase();
    return t === 'text' || t === 'search' || t === 'url' || t === 'email';
  }
  return (el as HTMLElement).isContentEditable === true;
}

function visibleBox(el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return r.width > 40 && r.height > 10;
}

function boxValue(box: HTMLElement): string {
  if (box.isContentEditable) return box.textContent ?? '';
  return (box as unknown as { value?: string }).value ?? '';
}

/** React-safe value writer (native setter + input event). */
function setBoxValue(box: HTMLElement, value: string): void {
  applyingOurValue = true;
  try {
    if (box.isContentEditable) {
      box.textContent = value;
    } else {
      const proto =
        box.tagName.toLowerCase() === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(box, value);
      else (box as unknown as { value: string }).value = value;
    }
    box.dispatchEvent(new Event('input', { bubbles: true }));
  } finally {
    applyingOurValue = false;
  }
}

/** Answer field for the current question: focused editable → box inside the
 *  question block → first visible editable on the page. */
function findAnswerBox(near: Element | null): HTMLElement | null {
  const active = document.activeElement;
  if (isEditableControl(active) && visibleBox(active) && !active.hasAttribute(GHOST_ATTR)) return active;

  let el = near;
  for (let hops = 0; el && hops < 8; hops++, el = el.parentElement) {
    const found = el.querySelector<HTMLElement>(
      'textarea, input[type="text"], input:not([type]), [contenteditable="true"]'
    );
    if (found && isEditableControl(found) && visibleBox(found)) return found;
  }

  const all = document.querySelectorAll<HTMLElement>(
    'textarea, input[type="text"], input:not([type]), [contenteditable="true"]'
  );
  for (const cand of all) if (isEditableControl(cand) && visibleBox(cand)) return cand;
  return null;
}

function onGhostUserEdit(): void {
  // The user took over the field → stop pretending it is our preview.
  if (applyingOurValue || !ghostBox) return;
  if (boxValue(ghostBox) !== ghostText) releaseGhost(false);
}

/** Drop our ownership of the box (keep whatever text is in it). */
function releaseGhost(clearOurText: boolean): void {
  const box = ghostBox;
  const text = ghostText;
  ghostBox = null;
  ghostText = '';
  assistMode = false;
  assistCursor = 0;
  ghostHidden = false;
  if (!box) return;
  box.removeEventListener('input', onGhostUserEdit, true);
  if (clearOurText && boxValue(box) === text) setBoxValue(box, '');
  box.style.removeProperty('color');
  box.removeAttribute(GHOST_ATTR);
}

/** Mechanism 1: write the essay answer into the answer box, super faint. */
function writeGhost(text: string): boolean {
  releaseGhost(true);
  const box = findAnswerBox(lastSelectionEl);
  if (!box || !text) return false;

  const fg = effectiveFg();
  ghostBox = box;
  ghostText = text;
  assistCursor = 0;
  ghostHidden = false;
  box.setAttribute(GHOST_ATTR, '1');
  box.style.setProperty('color', `rgba(${fg.r},${fg.g},${fg.b},0.22)`, 'important');
  setBoxValue(box, text);
  box.addEventListener('input', onGhostUserEdit, true);
  return true;
}

/**
 * X (essay): blank the answer in the box but KEEP ghost state + assist
 * position, so re-showing costs no API call.
 */
function hideGhostPreview(): void {
  const box = ghostBox;
  if (!box || ghostHidden) return;
  // assist mode: the box holds answer words typed so far → hide those too
  if (assistMode || boxValue(box) === ghostText) setBoxValue(box, '');
  ghostHidden = true;
}

/** X again: restore the preview (or the assist progress) from memory. */
function showGhostPreview(): void {
  const box = ghostBox;
  if (!box) {
    if (lastAnswer?.kind === 'note') writeGhost(latexToText(lastAnswer.response.answer));
    return;
  }
  if (!ghostHidden) return;
  ghostHidden = false;
  setBoxValue(box, assistMode ? ghostText.slice(0, assistCursor) : ghostText);
  if (!assistMode) {
    const fg = effectiveFg();
    box.style.setProperty('color', `rgba(${fg.r},${fg.g},${fg.b},0.22)`, 'important');
  }
}

/** One keystroke → commit the next word of the answer (normal color). */
function stepAssist(): void {
  const box = ghostBox;
  if (!box || assistCursor >= ghostText.length) return;
  let i = assistCursor;
  while (i < ghostText.length && /\s/.test(ghostText[i])) i++; // skip spaces
  while (i < ghostText.length && !/\s/.test(ghostText[i])) i++; // to word end
  assistCursor = i;
  setBoxValue(box, ghostText.slice(0, assistCursor));
}

/** Alt+S: toggle assist ⇄ normal typing. */
function toggleAssist(e: KeyboardEvent): void {
  const box = ghostBox;
  if (!box) {
    // No live ghost (e.g. page re-rendered): rebuild it from the cached answer.
    const cached = lastAnswer?.kind === 'note' ? latexToText(lastAnswer.response.answer) : '';
    if (cached && writeGhost(cached) && ghostBox) {
      e.preventDefault();
      startAssist(ghostBox);
      return;
    }
    showPill('', 'Không tìm thấy ô trả lời — bấm V ở câu tự luận trước', true);
    return;
  }
  e.preventDefault();
  if (assistMode) {
    assistMode = false;
    box.style.removeProperty('color'); // keep what was typed, behave normally
  } else {
    startAssist(box);
  }
}

function startAssist(box: HTMLElement): void {
  assistMode = true;
  assistCursor = 0;
  box.style.removeProperty('color');
  setBoxValue(box, '');
  box.focus();
}

/** Keystrokes inside the ghost field while assist is armed. */
function handleAssistKey(e: KeyboardEvent): boolean {
  const box = ghostBox;
  if (!assistMode || !box || e.target !== box) return false;
  const key = e.key || '';
  if (key === 'Backspace' || key === 'Delete') {
    assistMode = false;
    box.style.removeProperty('color');
    return false; // let the browser handle the edit normally
  }
  if (key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    stepAssist();
    return true;
  }
  return false; // Tab/arrows/etc. pass through
}

// ===========================================================================
// Ask flow (SelectionController → main via IPC)
// ===========================================================================

async function runAsk(intent: AiIntent, selection: WebSelection | null): Promise<void> {
  if (!selection) {
    // Hotkey with no valid selection: do nothing (per spec). Context menu: n/a.
    return;
  }
  ensureOverlay();

  // Cache hit: same intent + same selection as the last C/V answer →
  // re-show from memory (no AI call, no tokens).
  if (lastAnswer && lastAnswer.intent === intent && lastAnswer.selectionText === selection.text) {
    clearInlineMarks();
    applyLastAnswer();
    return;
  }

  clearInlineMarks();
  releaseGhost(true); // previous question's preview is gone
  hidePill();
  hideNote();
  const id = ++requestId;
  pending.set(id, intent);
  const snippet = selection.text.slice(0, 160);
  const mcMode = selection.choices.length >= 2;

  // Loading cue: the site's own logo pulses (dot fallback if no logo).
  startLoadingCue();

  const payload: OverlayAskPayload = { requestId: id, request: { intent, selection } };
  try {
    const result = (await ipcRenderer.invoke(IPC.OVERLAY_ASK, payload)) as OverlayPushPayload | null;
    if (!result || !pending.has(result.requestId)) {
      stopLoadingCue();
      return; // superseded / stale
    }
    pending.delete(result.requestId);
    stopLoadingCue();
    const r = result.response;

    if (!r.ok) {
      showPill('', r.error || 'AI không phản hồi', true); // red dot, hover = detail
      return;
    }

    if (mcMode || r.kind === 'multiple-choice') {
      const letter = extractAnswerLetter(r.answer);
      const highlighted = !!letter && highlightAnswer(r.answer, selection.choices);
      if (highlighted) {
        hidePill();
        lastAnswer = { kind: 'mc', intent, selectionText: selection.text, response: r, snippet, choices: selection.choices, hidden: false };
      } else {
        renderNote(r, snippet);
        writeGhost(latexToText(r.answer));
        lastAnswer = { kind: 'note', intent, selectionText: selection.text, response: r, snippet, choices: selection.choices, hidden: false };
      }
      return;
    }
    // Tự luận: answer text on the page + faint preview in the answer box.
    renderNote(r, snippet);
    writeGhost(latexToText(r.answer));
    lastAnswer = { kind: 'note', intent, selectionText: selection.text, response: r, snippet, choices: selection.choices, hidden: false };
  } catch {
    pending.delete(id);
    stopLoadingCue();
    showPill('', 'Zena main process không phản hồi', true);
  }
}

// ===========================================================================
// Hotkey engine (centralised single listener; disposed on unload)
// ===========================================================================

function onKeyDown(e: KeyboardEvent): void {
  // Alt+S toggles the essay typing assist (works even while focused in inputs).
  if (
    e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing &&
    (e.key || '').toLowerCase() === 's'
  ) {
    toggleAssist(e);
    return;
  }
  // Assist armed: every keystroke in the answer field commits the next word.
  if (handleAssistKey(e)) return;

  // Ignore other modifier combos (Ctrl+C etc.) and IME candidates.
  if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;

  const k = (e.key || '').toLowerCase();
  if (k === 'v') {
    // Typing 'v' inside inputs must keep working.
    if (isEditableTarget(e.target) || overlayFocused()) return;
    // V = "tự luận": explain the current selection as stealth text.
    // Without a selection, V hides a visible answer note.
    const selection = captureSelection();
    if (selection) {
      e.preventDefault();
      void runAsk('explain', selection);
      return;
    }
    if (isNoteVisible()) {
      e.preventDefault();
      hideNote();
    }
    return;
  }
  if (k === 'x') {
    // X toggles the last C/V result from cache (hide ⇄ re-show, no AI call).
    if (isEditableTarget(e.target) || overlayFocused()) return;
    if (toggleLastAnswer()) e.preventDefault();
    return;
  }
  if (k === 'escape') {
    if (overlayFocused() || isNoteVisible() || logoTimer !== null || pill?.hidden === false ||
        ghostBox || document.querySelector(`[${INLINE_ATTR}]`) || lastAnswer) {
      e.preventDefault();
      hideAll();
      lastAnswer = null; // ESC ends the session; next C/V asks the AI again
    }
    return;
  }
  if (k === 'c') {
    if (isEditableTarget(e.target) || overlayFocused()) return; // never hijack typing
    const selection = captureSelection();
    if (!selection) return; // no valid selection → C does nothing, event passes on
    e.preventDefault();
    void runAsk('ask', selection);
    return;
  }
}

/** True when focus is inside the overlay itself (buttons). */
function overlayFocused(): boolean {
  const active = document.activeElement;
  return !!active && active === host;
}

// ===========================================================================
// Wiring
// ===========================================================================

document.addEventListener('keydown', onKeyDown, true);

// Context-menu capture: main already knows the intent; grab the live selection.
ipcRenderer.on(IPC.OVERLAY_CAPTURE, (_e, payload: OverlayCapturePayload) => {
  const intent: AiIntent =
    payload?.intent === 'explain' || payload?.intent === 'summarize' || payload?.intent === 'translate'
      ? payload.intent
      : 'ask';
  void runAsk(intent, captureSelection());
});

window.addEventListener('pagehide', () => {
  document.removeEventListener('keydown', onKeyDown, true);
  ipcRenderer.removeAllListeners(IPC.OVERLAY_CAPTURE);
  pending.clear();
});
