/*
 * Zena overlay — PAGE-SIDE bundle injected into Cốc Cốc through
 * DevTools (Page.addScriptToEvaluateOnNewDocument), so it behaves like the
 * Electron preload overlay in the built-in browser:
 *
 *   C      ask about the selection            (multiple-choice → dot at end)
 *   V      explain the selection              (essay → faint ghost in answer box)
 *   X      hide / re-show the last answer     (from memory, no new AI call)
 *   Alt+S  typing assist                      (each key commits next word)
 *   Esc    clear everything
 *
 * It talks to the Zena controller through window.__zenaBridge (CDP
 * Runtime.addBinding) and receives answers through window.__zenaResult.
 * No AI call happens unless the user presses a hotkey on a real selection.
 *
 * This file is read as TEXT and injected; it never runs in Node.
 */
(function () {
  'use strict';
  if (window.__zenaInjected) return;
  window.__zenaInjected = true;

  var ANSWER_ATTR = 'data-zena-answer';
  var BADGE_ATTR = 'data-zena-badge';
  var GHOST_ATTR = 'data-zena-ghost';
  var MAX_TEXT = 20000;

  var ghost = { box: null, text: '', hidden: false, assist: false, cursor: 0 };
  var last = null;      // { kind:'mc'|'note', answer, choices, snippet, hidden }
  var pending = false;
  var logo = null, logoPrev = '', logoTimer = null;

  /* ---------------- selection capture ---------------- */

  function isEditable(t) {
    if (!t || !t.tagName) return false;
    var tag = t.tagName.toLowerCase();
    return tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable === true;
  }

  function norm(s) { return (s || '').replace(/\s+/g, ' ').trim(); }

  var CHOICE_RE = /^\s*\(?\s*([A-D])\s*[.、),，:：]\s*(\S.{1,300})$/;

  function parseLines(text) {
    var out = [];
    var lines = (text || '').split(/\n+/);
    for (var i = 0; i < lines.length && out.length < 12; i++) {
      var m = CHOICE_RE.exec(lines[i].trim());
      if (m) out.push({ label: m[1].toUpperCase(), text: m[2].trim().slice(0, 300) });
    }
    return out;
  }

  function parseLoose(text) {
    var flat = (text || '').replace(/\s+/g, ' ');
    // Body may contain letters (e.g. "Beijing"), so stop at the NEXT label
    // boundary rather than excluding A–D characters.
    var re = /(?:^|\s)([A-D])\s*[.、)]\s*(.{1,120}?)(?=(?:\s[A-D]\s*[.、)]|$))/g;
    var out = [];
    var m;
    while ((m = re.exec(flat)) !== null && out.length < 12) {
      var body = m[2].trim();
      if (body) out.push({ label: m[1].toUpperCase(), text: body.slice(0, 300) });
    }
    return out;
  }

  // "Câu 12:" / "Question 3" — used to avoid attributing another question's
  // options to the current stem.
  var Q_MARK = /(?:câu|question)\s*\d+/gi;

  function questionCount(text) {
    var m = (text || '').match(Q_MARK);
    return m ? m.length : 0;
  }

  function choicesFromBlock(el, stem) {
    var probe = norm(stem).toLowerCase().slice(0, 60);
    var node = el, hops = 0;
    while (node && hops++ < 10) {
      var raw = node.innerText || node.textContent || '';
      if (raw.length > 20000) break;
      if (probe) {
        var flat = raw.replace(/\s+/g, ' ');
        var pos = flat.toLowerCase().indexOf(probe);
        if (pos >= 0) {
          var after = flat.slice(pos + probe.length);
          var stop = after.search(/\s(?:câu\s*\d|question\s*\d|hướng\s*dẫn|lời\s*giải|đáp\s*án\s*đúng|explanation)/i);
          if (stop > 0) after = after.slice(0, stop);
          var parsed = parseLoose(after.slice(0, 1500));
          if (parsed.length >= 2) return parsed;
          // stem found but no options follow it in this block
          if (questionCount(flat) > 1) return [];
        }
      }
      if (raw.length <= 4000 && questionCount(raw) <= 1) {
        // single-question page: whole-block scan is safe
        var whole = parseLines(raw);
        if (whole.length >= 2) return whole;
        whole = parseLoose(raw);
        if (whole.length >= 2) return whole;
      }
      node = node.parentElement;
    }
    return [];
  }

  function capture() {
    var sel = window.getSelection();
    var raw = sel ? String(sel) : '';
    if (!raw.trim() || !sel || sel.rangeCount === 0) return null;
    var range = sel.getRangeAt(0);
    var anchor = range.startContainer;
    var parent = anchor.nodeType === 3 ? anchor.parentElement : anchor;
    if (!parent || parent.closest('script,style') || parent.closest('#zena-inject-host')) return null;

    var choices = choicesFromBlock(parent, raw);
    return {
      text: raw.trim().slice(0, MAX_TEXT),
      url: location.href,
      pageTitle: (document.title || '').slice(0, 300),
      contextBefore: '',
      contextAfter: '',
      choices: choices,
      _el: parent,
    };
  }

  /* ---------------- visual helpers ---------------- */

  function fgColor() {
    try {
      var c = getComputedStyle(document.body).color;
      var m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(c);
      if (m) return { r: +m[1], g: +m[2], b: +m[3] };
    } catch (e) {}
    return { r: 30, g: 32, b: 38 };
  }

  var LOGO_SELECTORS = ['header img', '[class*="logo" i] img', '[id*="logo" i] img',
    'a[href="/"] img', 'img[alt*="logo" i]', 'img[src*="logo" i]', '[class*="brand" i] img'];

  function findLogo() {
    for (var i = 0; i < LOGO_SELECTORS.length; i++) {
      var els = document.querySelectorAll(LOGO_SELECTORS[i]);
      for (var j = 0; j < els.length; j++) {
        var r = els[j].getBoundingClientRect();
        if (r.width >= 18 && r.height >= 18 && r.width <= 420 && r.top < window.innerHeight * 0.4) return els[j];
      }
    }
    return null;
  }

  function pulseStart() {
    pulseStop();
    var el = findLogo();
    if (!el) return;
    logo = el;
    logoPrev = el.style.opacity;
    var dim = true;
    el.style.opacity = '0.3';
    logoTimer = setInterval(function () {
      if (!logo || !logo.isConnected) { pulseStop(); return; }
      dim = !dim;
      logo.style.opacity = dim ? '0.3' : '1';
    }, 320);
  }

  function pulseStop() {
    if (logoTimer) { clearInterval(logoTimer); logoTimer = null; }
    if (logo) {
      if (logoPrev) logo.style.opacity = logoPrev; else logo.style.removeProperty('opacity');
      logo = null; logoPrev = '';
    }
  }

  /* ---------------- answer rendering ---------------- */

  function extractLetter(answer) {
    var pats = [
      /(?:đáp\s*án|answer|correct\s+answer|phương\s*án)\s*(?:đúng|correct)?\s*(?:là|is|seems)?\s*[:\-—]?\s*\**\s*([A-D])\b/i,
      /^\s*\**([A-D])\**\s*[.:)]/,
      /^\s*\*\*([A-D])\*\*/,
    ];
    for (var i = 0; i < pats.length; i++) {
      var m = pats[i].exec(answer);
      if (!m) continue;
      var tail = answer.slice(m.index + m[0].length).slice(0, 3);
      if (/^[-–—~]\s*[A-D]/i.test(tail)) continue;
      return m[1].toUpperCase();
    }
    return null;
  }

  function findChoiceEl(label, choiceText) {
    var want = norm(choiceText || '').toLowerCase().replace(/\s+/g, '');
    var labelRe = new RegExp('^\\(?\\s*' + label + '\\s*[.\\)、:：]', 'i');
    var best = null, bestLen = Infinity;
    var nodes = document.querySelectorAll('li,label,p,div,span,td,th,button,dd');
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.closest('#zena-inject-host') || el.hasAttribute(BADGE_ATTR)) continue;
      var t = norm(el.textContent || '');
      if (!t || t.length > 800) continue;
      var flat = t.toLowerCase().replace(/\s+/g, '');
      var starts = labelRe.test(t);
      var has = want.length >= 3 && flat.indexOf(want) >= 0;
      var exact = want.length > 0 && (flat === want || flat === label.toLowerCase() + want);
      if (exact || (has && starts) || (has && t.length < 300)) {
        if (t.length < bestLen) { bestLen = t.length; best = el; }
      }
    }
    return best;
  }

  function clearMarks() {
    var marked = document.querySelectorAll('[' + ANSWER_ATTR + ']');
    for (var i = 0; i < marked.length; i++) marked[i].removeAttribute(ANSWER_ATTR);
    var badges = document.querySelectorAll('[' + BADGE_ATTR + ']');
    for (var j = 0; j < badges.length; j++) badges[j].parentNode && badges[j].parentNode.removeChild(badges[j]);
  }

  function markAnswer(answer, choices) {
    clearMarks();
    var label = extractLetter(answer);
    if (!label) return false;
    var choice = null;
    for (var i = 0; i < choices.length; i++) if (choices[i].label === label) { choice = choices[i]; break; }
    var target = findChoiceEl(label, choice && choice.text);
    if (!target) return false;
    target.setAttribute(ANSWER_ATTR, label);
    var dot = document.createElement('span');
    dot.setAttribute(BADGE_ATTR, '1');
    dot.setAttribute('style', 'display:inline-block;width:.32em;height:.32em;border-radius:50%;' +
      'background:currentColor;opacity:.5;margin-left:.25em;');
    dot.title = answer.slice(0, 300);
    target.appendChild(dot);
    return true;
  }

  /* ---------------- essay ghost text + Alt+S assist ---------------- */

  function isEditableControl(el) {
    if (!el || !el.tagName) return false;
    var tag = el.tagName.toLowerCase();
    if (tag === 'textarea') return true;
    if (tag === 'input') {
      var t = (el.type || 'text').toLowerCase();
      return t === 'text' || t === 'search' || t === 'url' || t === 'email';
    }
    return el.isContentEditable === true;
  }

  function visible(el) {
    var r = el.getBoundingClientRect();
    return r.width > 40 && r.height > 10;
  }

  function boxValue(el) {
    if (el.isContentEditable) return el.textContent || '';
    return typeof el.value === 'string' ? el.value : '';
  }

  var applying = false;
  function setBox(el, value) {
    applying = true;
    try {
      if (el.isContentEditable) el.textContent = value;
      else el.value = value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    } finally { applying = false; }
  }

  function findAnswerBox(near) {
    var active = document.activeElement;
    if (isEditableControl(active) && visible(active) && !active.hasAttribute(GHOST_ATTR)) return active;
    var node = near, hops = 0;
    while (node && hops++ < 8) {
      var found = node.querySelector('textarea, input[type="text"], input:not([type]), [contenteditable="true"]');
      if (found && isEditableControl(found) && visible(found)) return found;
      node = node.parentElement;
    }
    var all = document.querySelectorAll('textarea, input[type="text"], input:not([type]), [contenteditable="true"]');
    for (var i = 0; i < all.length; i++) if (visible(all[i])) return all[i];
    return null;
  }

  function onUserEdit() {
    if (applying || !ghost.box) return;
    if (boxValue(ghost.box) !== ghost.text) releaseGhost(false);
  }

  function releaseGhost(clearText) {
    var box = ghost.box, text = ghost.text;
    ghost.box = null; ghost.text = ''; ghost.assist = false; ghost.cursor = 0; ghost.hidden = false;
    if (!box) return;
    box.removeEventListener('input', onUserEdit, true);
    if (clearText && boxValue(box) === text) setBox(box, '');
    box.style.removeProperty('color');
    box.removeAttribute(GHOST_ATTR);
  }

  function writeGhost(text, near) {
    releaseGhost(true);
    var box = findAnswerBox(near);
    if (!box || !text) return false;
    var fg = fgColor();
    ghost.box = box; ghost.text = text; ghost.cursor = 0; ghost.hidden = false;
    box.setAttribute(GHOST_ATTR, '1');
    box.style.setProperty('color', 'rgba(' + fg.r + ',' + fg.g + ',' + fg.b + ',0.22)', 'important');
    setBox(box, text);
    box.addEventListener('input', onUserEdit, true);
    return true;
  }

  function hideGhost() {
    if (!ghost.box || ghost.hidden) return;
    if (ghost.assist || boxValue(ghost.box) === ghost.text) setBox(ghost.box, '');
    ghost.hidden = true;
  }

  function showGhost() {
    if (!ghost.box) return;
    if (!ghost.hidden) return;
    ghost.hidden = false;
    setBox(ghost.box, ghost.assist ? ghost.text.slice(0, ghost.cursor) : ghost.text);
    if (!ghost.assist) {
      var fg = fgColor();
      ghost.box.style.setProperty('color', 'rgba(' + fg.r + ',' + fg.g + ',' + fg.b + ',0.22)', 'important');
    }
  }

  function stepAssist() {
    var box = ghost.box;
    if (!box || ghost.cursor >= ghost.text.length) return;
    var i = ghost.cursor;
    while (i < ghost.text.length && /\s/.test(ghost.text[i])) i++;
    while (i < ghost.text.length && !/\s/.test(ghost.text[i])) i++;
    ghost.cursor = i;
    setBox(box, ghost.text.slice(0, ghost.cursor));
  }

  function toggleAssist(e) {
    if (!ghost.box) {
      if (last && last.kind === 'note') {
        if (writeGhost(last.answer, last._el)) { startAssist(e); return; }
      }
      return;
    }
    e.preventDefault();
    if (ghost.assist) { ghost.assist = false; ghost.box.style.removeProperty('color'); }
    else startAssist(e);
  }

  function startAssist() {
    ghost.assist = true; ghost.cursor = 0; ghost.hidden = false;
    ghost.box.style.removeProperty('color');
    setBox(ghost.box, '');
    ghost.box.focus();
  }

  /* ---------------- stealth note (essay answer text) ---------------- */

  function ensureHost() {
    var host = document.getElementById('zena-inject-host');
    if (host) return host;
    host = document.createElement('div');
    host.id = 'zena-inject-host';
    document.documentElement.appendChild(host);
    return host;
  }

  function showNote(text, meta) {
    var host = ensureHost();
    var fg = fgColor();
    var note = host.querySelector('[data-role="note"]');
    if (!note) {
      note = document.createElement('div');
      note.setAttribute('data-role', 'note');
      note.setAttribute('style', 'position:fixed;top:16px;right:16px;width:430px;max-width:calc(100vw - 32px);' +
        'max-height:65vh;overflow-y:auto;z-index:2147483647;padding:10px 14px;border-radius:8px;' +
        'white-space:pre-wrap;word-break:break-word;line-height:1.6;');
      host.appendChild(note);
    }
    note.textContent = text;
    note.title = meta || '';
    note.hidden = false;
    var body = getComputedStyle(document.body);
    note.style.fontFamily = body.fontFamily;
    note.style.fontSize = body.fontSize;
    note.style.color = 'rgba(' + fg.r + ',' + fg.g + ',' + fg.b + ',0.95)';
    window.__zenaNote = note;
  }

  function hideNote() {
    if (window.__zenaNote) window.__zenaNote.hidden = true;
  }

  /* ---------------- ask flow ---------------- */

  function send(intent, selection) {
    if (!selection) return;
    if (last && last.intent === intent && last.text === selection.text) { applyLast(); return; }
    clearMarks(); hideGhost(); hideNote(); pulseStop();
    pending = true;
    pulseStart();
    var payload = {
      intent: intent,
      selection: {
        text: selection.text, url: selection.url, pageTitle: selection.pageTitle,
        contextBefore: '', contextAfter: '', choices: selection.choices,
      },
    };
    try { window.__zenaBridge(JSON.stringify(payload)); } catch (e) { pending = false; pulseStop(); }
    // stash for re-render when the answer comes back
    window.__zenaPending = { intent: intent, text: selection.text, choices: selection.choices, _el: selection._el };
  }

  // controller calls this with { ok, answer, kind, error, routing }
  window.__zenaResult = function (res) {
    pending = false;
    pulseStop();
    var ctx = window.__zenaPending || {};
    window.__zenaPending = null;
    if (!res || !res.ok) {
      showNote('Zena: ' + ((res && res.error) || 'không thể trả lời'), '');
      return;
    }
    var answer = String(res.answer || '');
    var mc = (ctx.choices && ctx.choices.length >= 2) || res.kind === 'multiple-choice';
    if (mc) {
      var marked = markAnswer(answer, ctx.choices || []);
      last = { kind: 'mc', answer: answer, choices: ctx.choices || [], text: ctx.text, intent: ctx.intent, hidden: false, _el: ctx._el };
      if (!marked) { showNote(answer, res.routing); last.kind = 'note'; }
      return;
    }
    showNote(answer, res.routing);
    writeGhost(answer, ctx._el);
    last = { kind: 'note', answer: answer, choices: ctx.choices || [], text: ctx.text, intent: ctx.intent, hidden: false, _el: ctx._el };
  };

  function applyLast() {
    if (!last) return;
    clearMarks(); hideNote(); hideGhost();
    if (last.kind === 'mc') {
      if (!markAnswer(last.answer, last.choices)) { showNote(last.answer, ''); }
    } else {
      showNote(last.answer, '');
      if (!writeGhost(last.answer, last._el)) { /* box may be gone */ }
    }
    last.hidden = false;
  }

  function toggleLast() {
    if (!last) return false;
    if (last.hidden) { applyLast(); }
    else { last.hidden = true; clearMarks(); hideNote(); hideGhost(); }
    return true;
  }

  function clearAll() {
    pulseStop(); clearMarks(); hideNote(); releaseGhost(true); last = null;
  }

  /* ---------------- hotkeys ---------------- */

  function onKey(e) {
    var key = (e.key || '');
    var low = key.toLowerCase();

    if (e.altKey && !e.ctrlKey && !e.metaKey && low === 's') { toggleAssist(e); return; }

    if (ghost.assist && ghost.box && e.target === ghost.box) {
      if (key === 'Backspace' || key === 'Delete') { ghost.assist = false; ghost.box.style.removeProperty('color'); return; }
      if (key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); stepAssist(); return; }
    }

    if (e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;

    if (low === 'c') {
      if (isEditable(e.target)) return;
      var s1 = capture();
      if (s1) { e.preventDefault(); send('ask', s1); }
      return;
    }
    if (low === 'v') {
      if (isEditable(e.target)) return;
      var s2 = capture();
      if (s2) { e.preventDefault(); send('explain', s2); }
      else if (last && !last.hidden) { last.hidden = true; clearMarks(); hideNote(); hideGhost(); }
      return;
    }
    if (low === 'x') {
      if (isEditable(e.target)) return;
      if (toggleLast()) e.preventDefault();
      return;
    }
    if (key === 'Escape') { clearAll(); }
  }

  document.addEventListener('keydown', onKey, true);

  window.__zenaStatus = function () {
    return { injected: true, pending: pending, hasLast: !!last, assist: ghost.assist, ghost: !!ghost.box };
  };
})();
