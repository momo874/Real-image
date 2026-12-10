// SPDX-License-Identifier: GPL-3.0-or-later
// providers/surething.js - the SureThing (surething.io / app.surething.io) provider.
// Exports the same ZSProvider interface as providers/aihubmix.js, chatgpt.js, ...;
// the core (core/main.js) is provider-agnostic. To DISABLE it, remove this file's
// content_scripts entry from manifest.json (and its URLs from background.js
// PROVIDER_URLS) - the AI_SITES row in core/main.js only drives the "Switch AI" menu.
//
// SureThing DOM notes:
//  - The chat app lives behind a login, so this provider was NOT derived from the
//    live markup. Instead of hard-coding one site's class names, it AUTO-DETECTS
//    the chat at runtime with layered heuristics:
//      * composer : the visible <textarea> or contenteditable root (ProseMirror,
//                   Lexical, Slate, Tiptap, plain) nearest the bottom of the viewport
//      * send/stop: buttons near the composer matched by aria-label / title /
//                   data-testid / visible text / type=submit
//      * turns    : (1) explicit role attributes (data-message-author-role,
//                   data-role, data-author, data-sender, ...), (2) user/assistant
//                   class or test-id names, (3) a structural fallback: the common
//                   ancestor of the markdown reply bodies, its children = turns.
//                   User vs assistant falls back to alignment (flex-end / margin-left
//                   auto / text-align right = user) and markdown presence.
//      * generating: a visible stop button, OR the last reply still growing within
//                   a stability window.
//  - ALL selectors live in the `S` object below. They can be overridden WITHOUT
//    editing code: put a JSON object under the key `zs_surething_selectors` in
//    either chrome.storage.local (extension) or the page's localStorage, e.g.
//      localStorage.setItem("zs_surething_selectors", JSON.stringify({
//        composer: "textarea#chat-input",
//        sendBtn: "button[aria-label='Send message']",
//        list: "div.messages",
//        userTurn: "div.msg-user", assistantTurn: "div.msg-assistant"
//      }))
//    then reload the tab. Unknown keys are ignored; invalid selectors are dropped
//    (and reported in the diag log as "surething.override.invalid").
//  - Every detection result is logged through the core diag log as
//    "surething.detect" (and kept on window.__zsSurethingDetect in the extension's
//    isolated world) so a mis-detection can be diagnosed from the console.
// eslint-disable-next-line no-unused-vars
const ZSProvider = (() => {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let diag = () => {}; // injected by core via init()
  // The core calls init() BEFORE its own state exists (its diag() reads that
  // state), so provider log lines are queued until one tick after init().
  let _diagReady = false;
  const _diagQ = [];
  const dlog = (e, d) => { if (_diagReady) { try { diag(e, d); } catch {} } else if (_diagQ.length < 50) _diagQ.push([e, d]); };

  const OVERRIDE_KEY = "zs_surething_selectors";

  // ── Selectors (every one is override-able, see header) ───────────────────
  const DEFAULT_S = {
    // Candidate composers. The best visible one nearest the viewport bottom wins.
    composer:
      'textarea, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], ' +
      '.ProseMirror, [data-lexical-editor="true"], [data-slate-editor="true"], [role="textbox"]',
    // The box that frames the composer (form / rounded card). Optional; when it
    // matches nothing the frame is found by climbing from the editor.
    composerFrame: 'form, [class*="composer" i], [class*="chat-input" i], [class*="prompt" i], [class*="input-area" i]',
    // Send / stop buttons (matched inside the composer frame first, then page-wide).
    sendBtn:
      'button[type="submit"], button[aria-label*="send" i], button[title*="send" i], ' +
      'button[data-testid*="send" i], [role="button"][aria-label*="send" i]',
    stopBtn:
      'button[aria-label*="stop" i], button[title*="stop" i], button[data-testid*="stop" i], ' +
      '[role="button"][aria-label*="stop" i], button[aria-label*="cancel generat" i]',
    // Optional explicit message LIST root; when set, its element children are turns.
    list: "",
    // Turns carrying an explicit role attribute (tier 1).
    roleTurn:
      "[data-message-author-role], [data-role], [data-author], [data-sender], " +
      "[data-message-role], [data-from], [data-author-role], [data-message-type]",
    // Class/test-id based turns (tier 2).
    userTurn:
      '[data-testid*="user-message" i], [data-testid*="user_message" i], [class*="user-message" i], ' +
      '[class*="user_message" i], [class*="usermessage" i], [class*="message-user" i], ' +
      '[class*="message--user" i], [class*="human-message" i], [class*="msg-user" i], [class*="from-user" i]',
    assistantTurn:
      '[data-testid*="assistant-message" i], [data-testid*="bot-message" i], [data-testid*="ai-message" i], ' +
      '[class*="assistant-message" i], [class*="assistant_message" i], [class*="assistantmessage" i], ' +
      '[class*="message-assistant" i], [class*="message--assistant" i], [class*="bot-message" i], ' +
      '[class*="ai-message" i], [class*="msg-assistant" i], [class*="msg-bot" i], [class*="from-assistant" i]',
    // Assistant markdown reply body (tier 3 anchor + reply reading).
    replyBody:
      '.markdown, .prose, [class*="markdown" i], [class*="md-content" i], [class*="rendered-content" i]',
    // Reasoning / thinking boxes and other decorations whose text must NOT be read
    // as reply text.
    thinking: 'details, [class*="thinking" i], [class*="reasoning" i], [data-thinking]',
    // Elements inside a turn that are never message text (toolbars, avatars...).
    chrome: '[class*="toolbar" i], [class*="actions" i], [class*="avatar" i], [class*="timestamp" i], button, svg, [aria-hidden="true"]',
    // Optional "continue generating" button.
    continueBtn: 'button[aria-label*="continue" i], button[data-testid*="continue" i]',
    // Error / alert surfaces scanned for context-limit messages.
    alert: '[role="alert"], [role="dialog"], [class*="toast" i], [class*="error" i]',
  };
  const S = { ...DEFAULT_S };
  // Non-selector options (also override-able through the same JSON object).
  const OPT = {
    // "enter" (Enter sends, Shift+Enter = newline) or "ctrl+enter".
    sendKey: "enter",
  };

  const RE = {
    contextLimit: new RegExp(
      [
        "context.{0,20}(limit|length|window).{0,20}(exceed|over|full|reached)",
        "(too many|maximum).{0,15}tokens",
        "conversation.{0,20}too (long|large)",
        "(reduce|shorten).{0,20}(your )?(input|prompt|message)",
        "exceeds.{0,20}(the )?(model|context).{0,20}limit",
        "message.{0,10}too long",
      ].join("|"),
      "i"
    ),
    userRole: /^(user|human|me|self|you|customer|person|owner)$/i,
    asstRole: /^(assistant|ai|bot|model|agent|gpt|llm|system-reply|surething|response|answer)$/i,
    sendLabel: /^(send|send message|submit|ask|go|➤|↑)$/i,
    sendLabelLoose: /\bsend\b|\bsubmit\b/i,
    stopLabel: /\bstop\b|cancel (the )?(generat|response|run)|interrupt/i,
    continueLabel: /^continue( generating)?$/i,
    placeholderHint: /message|ask|type|chat|prompt|write|say|send|anything/i,
  };
  const ROLE_ATTRS = [
    "data-message-author-role", "data-role", "data-author", "data-sender",
    "data-message-role", "data-from", "data-author-role", "data-message-type",
  ];
  const ID_ATTRS = ["data-message-id", "data-msg-id", "data-turn-id", "data-id", "data-testid", "id"];

  // AIHubMix-like timings; GEN_IDLE_MS is a little wider because generation may
  // only be observable through text growth if the stop button is not detected.
  const timings = {
    GEN_IDLE_MS: 2500,
    REASON_IDLE_MS: 12000,
    WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000,
    STABLE_MS: 9000,
    RESPONSE_TIMEOUT_MS: 300000,
  };

  // ── Overrides ─────────────────────────────────────────────────────────────
  let _overrideSrc = "none";
  function validSelector(sel) {
    if (typeof sel !== "string") return false;
    if (sel === "") return true; // "" = disable that selector
    try { document.createDocumentFragment().querySelector(sel); return true; } catch { return false; }
  }
  function applyOverrides(raw, src) {
    let o = raw;
    if (o == null || o === "") return;
    if (typeof o === "string") {
      try { o = JSON.parse(o); } catch (e) { dlog("surething.override.badjson", { src, err: String(e) }); return; }
    }
    if (!o || typeof o !== "object") return;
    const applied = [], invalid = [];
    for (const [k, v] of Object.entries(o)) {
      if (k in OPT) { OPT[k] = v; applied.push(k); continue; }
      if (!(k in DEFAULT_S)) continue;
      if (validSelector(v)) { S[k] = v; applied.push(k); } else invalid.push(k);
    }
    if (invalid.length) dlog("surething.override.invalid", { src, invalid });
    if (applied.length) {
      _overrideSrc = src;
      invalidate();
      dlog("surething.override", { src, applied });
    }
  }
  function loadLocalOverrides() {
    try { applyOverrides(window.localStorage && window.localStorage.getItem(OVERRIDE_KEY), "localStorage"); } catch {}
  }
  function loadChromeOverrides() {
    try {
      if (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local) {
        chrome.storage.local.get(OVERRIDE_KEY, (r) => {
          try { if (r && r[OVERRIDE_KEY] != null) applyOverrides(r[OVERRIDE_KEY], "chrome.storage"); } catch {}
        });
        if (chrome.storage.onChanged) {
          chrome.storage.onChanged.addListener((ch, area) => {
            if (area !== "local" || !ch[OVERRIDE_KEY]) return;
            // Reset to defaults then re-apply, so deleting a key restores it.
            Object.assign(S, DEFAULT_S);
            applyOverrides(ch[OVERRIDE_KEY].newValue, "chrome.storage");
            try { applyOverrides(window.localStorage.getItem(OVERRIDE_KEY), "localStorage"); } catch {}
          });
        }
      }
    } catch {}
  }

  // ── Generic DOM helpers ───────────────────────────────────────────────────
  const qsa = (sel, root) => {
    if (!sel) return [];
    try { return [...(root || document).querySelectorAll(sel)]; } catch { return []; }
  };
  const matches = (el, sel) => {
    if (!sel || !el || el.nodeType !== 1) return false;
    try { return el.matches(sel); } catch { return false; }
  };
  const closest = (el, sel) => {
    if (!sel || !el || !el.closest) return null;
    try { return el.closest(sel); } catch { return null; }
  };
  const ours = (el) => !!(el && el.closest && el.closest("#zs-root, .zs-chip, [id^='zs-']"));
  const styleOf = (el) => (el && el.getAttribute ? el.getAttribute("style") || "" : "");
  const labelOf = (el) => {
    if (!el) return "";
    return [
      el.getAttribute("aria-label"), el.getAttribute("title"),
      el.getAttribute("data-testid"), (el.textContent || "").trim().slice(0, 40),
    ].filter(Boolean).join(" | ");
  };
  // jsdom / headless have no layout: don't let geometry veto everything there.
  const hasLayout = () => {
    try { return (document.documentElement.getBoundingClientRect().height || 0) > 0; } catch { return false; }
  };
  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.hidden || closest(el, '[hidden], [aria-hidden="true"], [inert]')) return false;
    try {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
    } catch {}
    if (hasLayout()) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return false;
    }
    return true;
  }
  function describe(el) {
    if (!el) return null;
    let s = el.tagName.toLowerCase();
    if (el.id) s += "#" + el.id;
    const cls = (typeof el.className === "string" ? el.className : "").trim().split(/\s+/).filter(Boolean).slice(0, 3);
    if (cls.length) s += "." + cls.join(".");
    for (const a of ["role", "aria-label", "data-testid", "placeholder", "contenteditable", "type"]) {
      const v = el.getAttribute(a);
      if (v != null) s += `[${a}="${v.slice(0, 30)}"]`;
    }
    return s;
  }

  // Short-lived memo so the core's very frequent polls don't re-scan the DOM.
  const MEMO_MS = 250;
  let _memo = new Map();
  function memo(key, fn) {
    const now = Date.now();
    const m = _memo.get(key);
    if (m && now - m.t < MEMO_MS && (!m.v || !m.v.nodeType || m.v.isConnected)) return m.v;
    const v = fn();
    _memo.set(key, { t: now, v });
    return v;
  }
  function invalidate() { _memo = new Map(); }

  // ── Composer ──────────────────────────────────────────────────────────────
  let _lockedEl = null; // contenteditable we flipped to "false" while locked

  function editableRoot(el) {
    if (!el) return null;
    if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") return el;
    let r = el;
    while (r.parentElement && r.parentElement.isContentEditable) r = r.parentElement;
    // jsdom has no isContentEditable: climb by attribute too.
    while (r.parentElement && /^(true|plaintext-only|)$/.test(r.parentElement.getAttribute("contenteditable") ?? "x")) r = r.parentElement;
    return r;
  }
  function isEditable(el) {
    if (!el) return false;
    if (el.tagName === "TEXTAREA") return !el.disabled;
    if (el.tagName === "INPUT") return !el.disabled && /^(text|search|)$/i.test(el.type || "");
    const ce = el.getAttribute("contenteditable");
    if (ce != null) return ce !== "false" || el === _lockedEl;
    return el.isContentEditable || matches(el, '[role="textbox"]');
  }
  function scoreComposer(el, idx, total) {
    let s = 0;
    const ph = el.getAttribute("placeholder") || el.getAttribute("aria-placeholder") ||
      el.getAttribute("data-placeholder") || el.getAttribute("aria-label") || "";
    if (RE.placeholderHint.test(ph)) s += 30;
    if (closest(el, S.composerFrame)) s += 15;
    if (el.tagName === "TEXTAREA" || el.getAttribute("contenteditable") != null) s += 10;
    if (inAnyTurn(el)) s -= 100; // in-message edit boxes are never the composer
    if (hasLayout()) {
      const r = el.getBoundingClientRect();
      const vh = window.innerHeight || 1;
      s += Math.max(0, Math.min(40, (r.bottom / vh) * 40)); // nearer the bottom = better
      if (r.width < 120) s -= 20;
    } else {
      s += (idx / Math.max(1, total)) * 5; // DOM order: later = lower on the page
    }
    return s;
  }
  function detectComposer() {
    if (_lockedEl && _lockedEl.isConnected) return _lockedEl;
    const seen = new Set();
    const cands = [];
    for (const raw of qsa(S.composer)) {
      const el = editableRoot(raw);
      if (!el || seen.has(el) || ours(el)) continue;
      seen.add(el);
      if (!isVisible(el) || !isEditable(el)) continue;
      cands.push(el);
    }
    if (!cands.length) return null;
    let best = null, bestS = -Infinity;
    cands.forEach((el, i) => {
      const sc = scoreComposer(el, i, cands.length);
      if (sc > bestS) { bestS = sc; best = el; }
    });
    return bestS > -50 ? best : null;
  }
  const getEditor = () => memo("editor", detectComposer);
  const isTextField = (el) => !!el && (el.tagName === "TEXTAREA" || el.tagName === "INPUT");
  function editorText() {
    const e = getEditor();
    if (!e) return "";
    if (isTextField(e)) return e.value || "";
    return (e.innerText != null && hasLayout() ? e.innerText : e.textContent) || "";
  }

  // The composer FRAME: explicit selector first, else climb from the editor
  // until the ancestor also holds a button (the send control).
  function detectFrame() {
    const ed = getEditor();
    if (!ed) return null;
    const explicit = closest(ed.parentElement, S.composerFrame);
    if (explicit && explicit.querySelector("button, [role='button']")) return explicit;
    let n = ed.parentElement;
    for (let i = 0; n && i < 6; i++, n = n.parentElement) {
      if (n === document.body) break;
      if (n.querySelector("button, [role='button']")) return n;
    }
    return explicit || ed.parentElement;
  }
  const composerFrame = () => memo("frame", detectFrame);
  const barAnchor = () => composerFrame();

  // ── Send / stop buttons ───────────────────────────────────────────────────
  const btnLabel = (b) =>
    ((b.getAttribute("aria-label") || "") + " " + (b.getAttribute("title") || "") + " " +
     (b.getAttribute("data-testid") || "") + " " + (b.textContent || "")).trim();
  function isStopBtn(b) {
    if (!b || ours(b)) return false;
    if (matches(b, S.stopBtn)) return true;
    return RE.stopLabel.test(btnLabel(b));
  }
  function isSendBtn(b) {
    if (!b || ours(b) || isStopBtn(b)) return false;
    if (matches(b, S.sendBtn)) return true;
    const txt = (b.textContent || "").trim();
    return RE.sendLabel.test(txt) || RE.sendLabelLoose.test(b.getAttribute("aria-label") || b.getAttribute("title") || "");
  }
  function buttonsNear() {
    const fr = composerFrame();
    const scopes = [];
    if (fr) { scopes.push(fr); if (fr.parentElement) scopes.push(fr.parentElement); }
    return scopes;
  }
  function detectSend() {
    for (const sc of buttonsNear()) {
      const btns = qsa("button, [role='button']", sc).filter((b) => isVisible(b));
      const hit = btns.find(isSendBtn);
      if (hit) return hit;
    }
    // Last resort inside the frame: the LAST icon-only button after the editor
    // (the usual position of an unlabeled send arrow), never if it looks like stop.
    const fr = composerFrame(), ed = getEditor();
    if (fr && ed) {
      const after = qsa("button", fr).filter((b) => isVisible(b) && !ours(b) && !isStopBtn(b) &&
        (ed.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) &&
        !(b.textContent || "").trim() && b.querySelector("svg"));
      if (after.length) return after[after.length - 1];
    }
    return null;
  }
  function detectStop() {
    for (const sc of buttonsNear()) {
      const hit = qsa("button, [role='button']", sc).find((b) => isVisible(b) && isStopBtn(b));
      if (hit) return hit;
    }
    // Page-wide, explicit selector only (loose label matching page-wide is risky).
    return qsa(S.stopBtn).find((b) => isVisible(b) && !ours(b)) || null;
  }
  const sendButton = () => memo("send", detectSend);
  const stopButton = () => memo("stop", detectStop);

  // ── Turns ─────────────────────────────────────────────────────────────────
  let _strategy = "none";

  function attrRole(el) {
    for (const a of ROLE_ATTRS) {
      const v = el.getAttribute && el.getAttribute(a);
      if (v == null) continue;
      if (RE.userRole.test(v.trim())) return "user";
      if (RE.asstRole.test(v.trim())) return "assistant";
    }
    return null;
  }
  function alignRole(el) {
    const probe = [el, el.firstElementChild].filter(Boolean);
    for (const n of probe) {
      const st = styleOf(n);
      if (/justify-content:\s*flex-end|align-self:\s*flex-end|margin-left:\s*auto|text-align:\s*right|align-items:\s*flex-end/i.test(st)) return "user";
      if (hasLayout()) {
        try {
          const cs = getComputedStyle(n);
          if (cs.justifyContent === "flex-end" || cs.alignSelf === "flex-end" || cs.textAlign === "right") return "user";
        } catch {}
      }
    }
    if (hasLayout()) {
      // Geometry: a bubble hugging the right edge of the list = user.
      const p = el.parentElement;
      const inner = el.firstElementChild || el;
      if (p) {
        const pr = p.getBoundingClientRect(), r = inner.getBoundingClientRect();
        if (r.width > 0 && r.width < pr.width * 0.85 && (pr.right - r.right) < 24 && (r.left - pr.left) > 48) return "user";
      }
    }
    return null;
  }
  function roleOf(el) {
    if (!el || el.nodeType !== 1) return null;
    const a = attrRole(el);
    if (a) return a;
    // Role attribute on a wrapper's first descendant (common for list rows).
    const inner = qsa(S.roleTurn, el)[0];
    const ia = inner && attrRole(inner);
    if (ia) return ia;
    if (matches(el, S.userTurn)) return "user";
    if (matches(el, S.assistantTurn)) return "assistant";
    const al = alignRole(el);
    if (al) return al;
    if (qsa(S.replyBody, el).length || matches(el, S.replyBody)) return "assistant";
    return null;
  }

  // Page chrome (sidebars, nav, headers) never holds chat turns.
  const inChrome = (el) => !!closest(el, 'nav, aside, header, footer, [role="navigation"], [role="banner"], [role="complementary"]');

  function inAnyTurn(el) {
    // Used by composer scoring; only explicit (tier 1/2) turns, no recursion.
    return !!(closest(el, S.userTurn) || closest(el, S.assistantTurn) ||
      ROLE_ATTRS.some((a) => { const t = closest(el, `[${a}]`); return t && attrRole(t); }));
  }

  // Keep only the outermost elements of a set (a turn may match on wrapper AND
  // body), drop anything in our UI or inside the composer.
  function outermost(list) {
    const fr = composerFrame(), ed = getEditor();
    const set = new Set(list.filter((el) => !ours(el) && !inChrome(el) && !(fr && fr.contains(el)) && !(ed && el.contains(ed))));
    return [...set].filter((el) => {
      for (let p = el.parentElement; p; p = p.parentElement) if (set.has(p)) return false;
      return true;
    });
  }

  function lca(nodes) {
    if (!nodes.length) return null;
    let a = nodes[0];
    for (const n of nodes.slice(1)) {
      while (a && !a.contains(n)) a = a.parentElement;
    }
    return a;
  }

  function structuralItems() {
    const fr = composerFrame();
    const bodies = qsa(S.replyBody).filter((b) => !ours(b) && !inChrome(b) && !(fr && fr.contains(b)) && !closest(b.parentElement, S.replyBody));
    if (!bodies.length) return null;
    let root;
    if (bodies.length >= 2) {
      root = lca(bodies);
    } else {
      // One reply: among its ancestors BELOW the one that also holds the
      // composer, take the one with the most text-bearing children (ties go to
      // the higher ancestor, so a 2-turn list beats a turn's name+body pair).
      const ed = getEditor();
      let best = -1;
      for (let p = bodies[0].parentElement; p && p !== document.body && p !== document.documentElement; p = p.parentElement) {
        if ((ed && p.contains(ed)) || (fr && p.contains(fr))) break;
        const n = [...p.children].filter((c) => (c.textContent || "").trim()).length;
        if (n >= 2 && n >= best) { best = n; root = p; }
      }
    }
    if (!root) return null;
    // If the LCA is a reply body's own turn chain, climb one level so its
    // children are turns, not paragraphs.
    const kids = [...root.children].filter((c) =>
      !ours(c) && !(fr && (c.contains(fr) || fr.contains(c))) && (c.textContent || "").trim());
    return { root, kids };
  }

  function detectItems() {
    if (S.list) {
      const l = qsa(S.list).filter((x) => !ours(x)).pop();
      if (l) {
        _strategy = "override:list";
        return [...l.children].filter((c) => !ours(c) && (c.textContent || "").trim());
      }
    }
    // Tier 1: explicit role attributes.
    let t1 = qsa(S.roleTurn).filter((el) => attrRole(el));
    t1 = outermost(t1);
    if (t1.length) { _strategy = "role-attr"; return t1; }
    // Tier 2: user/assistant class names / test ids.
    const t2 = outermost(qsa([S.userTurn, S.assistantTurn].filter(Boolean).join(", ")));
    if (t2.length) { _strategy = "class"; return t2; }
    // Tier 3: structural.
    const st = structuralItems();
    if (st && st.kids.length) { _strategy = "structural"; return st.kids; }
    _strategy = "none";
    return [];
  }

  // Role resolution with a structural default: an unclassified row inside the
  // detected list is assistant if it carries a markdown body, else user.
  function resolvedRole(el) {
    const r = roleOf(el);
    if (r) return r;
    if (_strategy === "structural" || _strategy === "override:list") {
      return qsa(S.replyBody, el).length ? "assistant" : "user";
    }
    return null;
  }

  const allItems = () => memo("items", () => detectItems().filter((el) => !!resolvedRole(el)));
  function isUserItem(item) { return !!item && item.nodeType === 1 && resolvedRole(item) === "user"; }
  function isAssistantItem(item) { return !!item && item.nodeType === 1 && resolvedRole(item) === "assistant"; }
  const assistantItems = () => allItems().filter(isAssistantItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => allItems().filter(isUserItem).length;
  const lastAssistant = () => {
    const it = assistantItems();
    return it.length ? it[it.length - 1] : null;
  };
  function lastAssistantId() {
    const it = lastAssistant();
    if (!it) return null;
    for (const n of [it, ...qsa("[data-message-id], [data-msg-id], [data-turn-id]", it).slice(0, 1)]) {
      for (const a of ID_ATTRS) {
        const v = n.getAttribute(a);
        if (v && !/^(user|assistant|message)$/i.test(v)) return a + ":" + v;
      }
    }
    return null; // no identity -> core falls back to counts
  }

  // ── Text extraction ───────────────────────────────────────────────────────
  function textWithout(root, excludeSel) {
    if (!root) return "";
    const skip = [S.thinking, ".zs-chip", "button", "svg", "style", "script", excludeSel].filter(Boolean).join(", ");
    let t = "";
    const walk = (n) => {
      if (n.nodeType === 3) { t += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if (n !== root && matches(n, skip)) return;
      const tag = n.tagName;
      if (tag === "BR") { t += "\n"; return; }
      const block = /^(P|DIV|LI|PRE|H[1-6]|TR|BLOCKQUOTE|UL|OL|TABLE)$/.test(tag);
      if (block && t && !t.endsWith("\n")) t += "\n";
      for (const c of n.childNodes) walk(c);
      if (block && !t.endsWith("\n")) t += "\n";
    };
    walk(root);
    return t.replace(/\n{3,}/g, "\n\n");
  }
  function replyBodyOf(item) {
    if (!item) return null;
    if (matches(item, S.replyBody)) return item;
    const bodies = qsa(S.replyBody, item).filter((b) => !closest(b, S.thinking) && !ours(b));
    // Outermost body (nested .prose inside .markdown etc).
    return bodies.find((b) => !bodies.some((o) => o !== b && o.contains(b))) || null;
  }
  function thinkingEl(item) {
    return item ? qsa(S.thinking, item).find((e) => !ours(e)) || null : null;
  }
  function thinkingText(item) {
    const el = thinkingEl(item);
    if (!el) return "";
    return (el.textContent || "").replace(/^\s*(Thinking|Thought|Reasoning)[^\n]{0,30}?(\.{3}|\u2026)?\s*/i, "").trim();
  }
  function replyText(item) {
    if (!item) return "";
    const body = replyBodyOf(item);
    return textWithout(body || item, body ? null : S.chrome).trim();
  }
  function userText(item) {
    const body = replyBodyOf(item);
    return textWithout(body || item, body ? null : S.chrome).trim();
  }
  const itemText = (item) => (isAssistantItem(item) ? replyText(item) : userText(item));
  const classifyText = (item, excludeSel) => {
    const body = replyBodyOf(item);
    return textWithout(body || item, [excludeSel, body ? null : S.chrome].filter(Boolean).join(", "));
  };

  // ── Input lock ────────────────────────────────────────────────────────────
  function setInputLock(on) {
    const ed = getEditor();
    if (!ed) return;
    if (isTextField(ed)) {
      if (on) {
        if (ed.dataset.zsPlaceholder == null) ed.dataset.zsPlaceholder = ed.getAttribute("placeholder") || "";
        ed.setAttribute("readonly", "");
        ed.setAttribute("placeholder", "Agent working - please wait");
      } else {
        ed.removeAttribute("readonly");
        if (ed.dataset.zsPlaceholder != null) { ed.setAttribute("placeholder", ed.dataset.zsPlaceholder); delete ed.dataset.zsPlaceholder; }
      }
      return;
    }
    if (on) { _lockedEl = ed; ed.setAttribute("contenteditable", "false"); }
    else { ed.setAttribute("contenteditable", "true"); _lockedEl = null; }
    invalidate();
  }

  // ── Generation detection ──────────────────────────────────────────────────
  const streamText = (item) => {
    const it = item === undefined ? lastAssistant() : item;
    return it ? thinkingText(it) + "\n" + replyText(it) : "";
  };
  const streamLen = (item) => streamText(item).length;

  let _streamMax = -1, _streamAt = 0, _streamItem = null;
  function sampleStream() {
    const item = lastAssistant();
    if (!item) return;
    const len = streamText(item).length;
    const now = Date.now();
    if (item !== _streamItem || len < _streamMax - 400) {
      // A NEW assistant turn appearing counts as activity (it just started).
      const fresh = _streamItem !== null && item !== _streamItem;
      _streamItem = item; _streamMax = len; _streamAt = fresh ? now : 0; return;
    }
    if (len > _streamMax) { _streamMax = len; _streamAt = now; }
  }
  const grewWithin = (ms) => _streamAt > 0 && Date.now() - _streamAt < ms;

  function genActive() {
    sampleStream();
    if (stopButton()) return true;
    return grewWithin(timings.GEN_IDLE_MS);
  }
  const isGenerating = genActive;
  const isBusyNow = genActive;
  const isHardGenerating = () => !!stopButton();

  const turnHalted = () => false;
  function findContinueBtn() {
    const b = qsa(S.continueBtn).find((x) => isVisible(x) && !ours(x)) ||
      qsa("button").find((x) => isVisible(x) && !ours(x) && RE.continueLabel.test((x.textContent || "").trim()));
    return b || null;
  }
  function clickContinueBtn() {
    const b = findContinueBtn();
    if (!b) return false;
    try { b.click(); return true; } catch { return false; }
  }

  function snapshot() {
    try {
      const it = lastAssistant();
      if (!it) return { th: 0, rp: 0 };
      return { th: thinkingText(it).length, rp: replyText(it).length };
    } catch { return {}; }
  }
  function readAssistant() {
    const item = lastAssistant();
    if (!item) return { present: false, reply: "", thinking: "", item: null };
    return { present: true, reply: replyText(item), thinking: thinkingText(item), item };
  }

  async function waitFor(pred, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (pred()) return true;
      await sleep(100);
    }
    return !!pred();
  }

  // ── Typing ────────────────────────────────────────────────────────────────
  function setTextareaValue(el, v) {
    const proto = el.tagName === "INPUT" ? window.HTMLInputElement.prototype : window.HTMLTextAreaElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && desc.set) desc.set.call(el, v); else el.value = v;
    try { el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: v })); }
    catch { el.dispatchEvent(new Event("input", { bubbles: true })); }
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  const norm = (s) => String(s || "").replace(/\u00a0/g, " ").replace(/\s+/g, " ").trim();
  function selectAllIn(el) {
    try {
      el.focus();
      const sel = window.getSelection();
      const r = document.createRange();
      r.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(r);
    } catch {}
  }
  function execInsert(el, text) {
    if (typeof document.execCommand !== "function") return false;
    try {
      selectAllIn(el);
      document.execCommand("delete", false);
      const lines = String(text).split("\n");
      for (let i = 0; i < lines.length; i++) {
        if (lines[i]) document.execCommand("insertText", false, lines[i]);
        // insertLineBreak, never a synthetic Enter (Enter may SEND).
        if (i < lines.length - 1) {
          if (!document.execCommand("insertLineBreak")) document.execCommand("insertParagraph");
        }
      }
      return true;
    } catch { return false; }
  }
  function pasteInsert(el, text) {
    try {
      selectAllIn(el);
      const dt = new DataTransfer();
      dt.setData("text/plain", text);
      const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return true;
    } catch { return false; }
  }
  function rawInsert(el, text) {
    // Last resort: rewrite the DOM and announce it. Works for plain
    // contenteditable; framework editors usually resync from the input event.
    el.textContent = "";
    String(text).split("\n").forEach((line) => {
      const p = document.createElement(matches(el, ".ProseMirror, [data-lexical-editor]") ? "p" : "div");
      if (line) p.textContent = line; else p.appendChild(document.createElement("br"));
      el.appendChild(p);
    });
    try { el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text })); }
    catch { el.dispatchEvent(new Event("input", { bubbles: true })); }
  }
  async function setEditorText(ed, text) {
    if (isTextField(ed)) {
      ed.focus();
      setTextareaValue(ed, text);
      return "native-setter";
    }
    const want = norm(text);
    if (execInsert(ed, text) && norm(ed.textContent) === want) return "execCommand";
    await sleep(30);
    if (norm(ed.textContent) === want) return "execCommand";
    if (pasteInsert(ed, text)) {
      await sleep(60);
      if (norm(ed.textContent) === want) return "paste";
    }
    rawInsert(ed, text);
    return "raw";
  }

  function pressEnter(ed) {
    const mod = OPT.sendKey === "ctrl+enter" ? { ctrlKey: true } : {};
    const o = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, ...mod };
    ed.dispatchEvent(new KeyboardEvent("keydown", o));
    ed.dispatchEvent(new KeyboardEvent("keypress", o));
    ed.dispatchEvent(new KeyboardEvent("keyup", o));
  }

  async function typeAndSend(text /*, images */) {
    const ed = getEditor();
    if (!ed) throw new Error("SureThing input box not found (set a 'composer' selector override)");
    const wasLocked = _lockedEl === ed;
    const roWas = isTextField(ed) && ed.hasAttribute("readonly");
    if (wasLocked) ed.setAttribute("contenteditable", "true");
    if (roWas) ed.removeAttribute("readonly");
    try {
      const baseUsers = userCount();
      const how = await setEditorText(ed, text);
      invalidate();
      // Wait for the send control to enable (proof the app registered the draft).
      let lastNudge = Date.now();
      const enabled = await waitFor(() => {
        invalidate();
        const b = sendButton();
        if (b && !b.disabled && b.getAttribute("aria-disabled") !== "true") return true;
        if (Date.now() - lastNudge > 700) {
          lastNudge = Date.now();
          if (isTextField(ed) && editorText() !== text) setTextareaValue(ed, text);
          else ed.dispatchEvent(new Event("input", { bubbles: true }));
        }
        return false;
      }, 4000);
      const btn = sendButton();
      dlog("surething.send", { how, enabled, btn: describe(btn), editor: describe(ed) });
      const sent = () => { invalidate(); return norm(editorText()) === "" || !!stopButton() || userCount() > baseUsers; };
      if (btn && enabled) {
        try { btn.click(); } catch {}
        if (await waitFor(sent, 1500)) return;
      }
      // Fallbacks: the keyboard shortcut, then a form submit.
      pressEnter(ed);
      if (await waitFor(sent, 1200)) return;
      const form = ed.closest("form");
      if (form) {
        try { form.requestSubmit ? form.requestSubmit() : form.submit(); } catch {}
        if (await waitFor(sent, 1200)) return;
      }
      dlog("surething.send.unconfirmed", { how, btn: describe(btn) });
    } finally {
      if (wasLocked) ed.setAttribute("contenteditable", "false");
      if (roWas) ed.setAttribute("readonly", "");
    }
  }

  function stopGeneration() {
    invalidate();
    const b = stopButton();
    if (b) try { b.click(); } catch {}
  }

  function enforceComposer() { return { ready: !!getEditor() }; }
  async function ensureComposerReady(reason) {
    invalidate();
    const ready = !!getEditor();
    dlog("mode_ready", { reason, provider: "surething", ready });
    if (!ready) logDetect("ensureComposerReady");
    return { ready };
  }

  // ── Error / limit detection ───────────────────────────────────────────────
  function scanError() {
    try {
      for (const el of qsa(S.alert)) {
        if (!isVisible(el) || ours(el)) continue;
        if (allItems().some((it) => it.contains(el))) continue; // model content
        const t = (el.innerText || el.textContent || "").trim();
        if (t.length > 8 && t.length < 600 && RE.contextLimit.test(t)) return t.slice(0, 240);
      }
    } catch {}
    if (!getEditor()) return "The input box disappeared (session ended?).";
    return null;
  }
  const isTooLongMsg = (text) => RE.contextLimit.test(text);
  const isBusyMsg = (text) => /something went wrong|try again|server is busy|rate limit|overloaded|too many requests/i.test(text);

  // ── Attachments (vision OFF) ──────────────────────────────────────────────
  const attachImages = async () => false;
  function clearAttachments() {
    try {
      const fr = composerFrame();
      if (!fr) return;
      for (const b of qsa('button[aria-label]', fr)) {
        if (/remove (attachment|file|image)/i.test(b.getAttribute("aria-label") || "")) { try { b.click(); } catch {} }
      }
    } catch {}
  }

  // ── Session identity ──────────────────────────────────────────────────────
  function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function conversationKey() {
    const items = allItems();
    if (!items.length) return ""; // fresh / transient
    const path = (location.pathname || "/") + (location.hash && location.hash.length > 2 ? location.hash : "");
    if (path && path !== "/") return "st-" + path;
    const firstUser = items.find(isUserItem);
    const seed = (firstUser ? itemText(firstUser) : itemText(items[0])).slice(0, 240);
    return "st-" + hashStr(seed || "empty");
  }

  const chatIsEmpty = () => allItems().length === 0;
  const isFreshChat = () => allItems().length === 0 && !!getEditor();

  // ── User-send interception ────────────────────────────────────────────────
  function installSendHooks(handlers) {
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Enter" || e.shiftKey || e.isComposing || !e.isTrusted) return;
        if (OPT.sendKey === "ctrl+enter" && !(e.ctrlKey || e.metaKey)) return;
        const ed = getEditor();
        if (!ed || !(ed === e.target || ed.contains(e.target))) return;
        if (editorText().trim() === "") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return;
          handlers.onBlockedAttempt(); // nudge only; never block plain chat
          return;
        }
        handlers.onUserMessage(assistantCount());
      },
      true
    );
    document.addEventListener(
      "click",
      (e) => {
        const t = e.target;
        const btn = t && t.closest && t.closest("button, [role='button']");
        if (!btn || ours(btn) || !getEditor()) return;
        if (handlers.onNativeContinue && RE.continueLabel.test((btn.textContent || "").trim())) {
          handlers.onNativeContinue();
          return;
        }
        // Stop first: send and stop are often the SAME node in two roles.
        if (isStopBtn(btn) && (btn === stopButton() || matches(btn, S.stopBtn))) { handlers.onNativeStop(); return; }
        invalidate();
        if (btn !== sendButton() && !isSendBtn(btn)) return;
        const fr = composerFrame();
        if (fr && !fr.contains(btn) && !(fr.parentElement && fr.parentElement.contains(btn))) return;
        if (btn.disabled) return;
        if (editorText().trim() === "") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return;
          handlers.onBlockedAttempt();
          return;
        }
        handlers.onUserMessage(assistantCount());
      },
      true
    );
  }

  // ── Chip placement / masking ──────────────────────────────────────────────
  function chipAnchor(item) {
    if (!item) return item;
    const body = replyBodyOf(item);
    return (body && body !== item && body.parentElement) || item;
  }
  const chipTrailRef = () => null;

  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*lua|###mcp_tool###/i;
  function findToolBlockSpot(item /*, chip */) {
    if (!item) return null;
    const body = replyBodyOf(item) || item;
    let hidAny = null;
    for (const pre of qsa("pre", body)) {
      if (pre.closest(".zs-chip") || closest(pre, S.thinking)) continue;
      if (!CMD_SHAPE.test(pre.textContent || "")) continue;
      // Climb to the code-block card: ancestors whose only other content is a
      // short header (language label / copy button).
      let wrap = pre;
      while (wrap.parentElement && wrap.parentElement !== body) {
        const p = wrap.parentElement;
        const extra = (p.textContent || "").length - (wrap.textContent || "").length;
        if (extra > 40) break;
        wrap = p;
      }
      wrap.classList.add("zs-tool-hide");
      item.classList.add("zs-cmd-mask");
      hidAny = hidAny || { parent: wrap.parentElement, ref: wrap };
    }
    return hidAny;
  }

  // ── Detection report ──────────────────────────────────────────────────────
  let _lastSig = "";
  function detectReport() {
    invalidate();
    const items = allItems();
    return {
      url: location.href,
      overrides: _overrideSrc,
      composer: describe(getEditor()),
      composerKind: (() => { const e = getEditor(); return !e ? null : isTextField(e) ? "textarea" : "contenteditable"; })(),
      frame: describe(composerFrame()),
      send: describe(sendButton()),
      stop: describe(stopButton()),
      strategy: _strategy,
      items: items.length,
      users: items.filter(isUserItem).length,
      assistants: items.filter(isAssistantItem).length,
      lastAssistant: describe(lastAssistant()),
      sample: items.slice(-4).map((it) => `${resolvedRole(it)}: ${itemText(it).slice(0, 60)}`),
    };
  }
  function logDetect(why) {
    try {
      const r = detectReport();
      try { window.__zsSurethingDetect = r; } catch {}
      const sig = [r.composer, r.send, r.stop, r.strategy, r.items].join("|");
      if (why === "force" || sig !== _lastSig) {
        _lastSig = sig;
        dlog("surething.detect", { why, ...r });
      }
      return r;
    } catch (e) { dlog("surething.detect.error", { err: String(e) }); return null; }
  }

  function init({ diag: d } = {}) {
    if (d) diag = d;
    loadChromeOverrides(); // async; localStorage ones were applied at load time
    setTimeout(() => {
      _diagReady = true;
      for (const [e, x] of _diagQ.splice(0)) { try { diag(e, x); } catch {} }
      logDetect("init");
    }, 0);
    // Re-detect periodically (SPA routes / lazy-loaded chat) and log only on change.
    try { setInterval(() => logDetect("poll"), 5000); } catch {}
  }

  // Page-localStorage overrides are synchronous: apply them before the core's
  // first lookup.
  loadLocalOverrides();

  return {
    id: "surething",
    displayName: "SureThing",
    supportsVision: false,
    timings,
    get thinkingSel() { return S.thinking; },
    unstableWarning:
      "SureThing support uses auto-detection. If the agent can't find the chat box or " +
      "replies, set selector overrides in localStorage key 'zs_surething_selectors'.",
    chipAtItemLevel: true,
    chipAnchor,
    chipAppend: true,
    chipTrailRef,
    reliableCounts: true,
    init,
    // turns
    allItems, isUserItem, isAssistantItem, itemText, classifyText,
    assistantCount, userCount, lastAssistant, lastAssistantId, readAssistant,
    streamLen, snapshot,
    // composer / state
    getEditor, editorText, chatIsEmpty, isFreshChat, composerFrame, barAnchor,
    setInputLock, typeAndSend, stopGeneration,
    isGenerating, isBusyNow, isHardGenerating,
    enforceComposer, ensureComposerReady,
    turnHalted, findContinueBtn, clickContinueBtn,
    scanError, isTooLongMsg, isBusyMsg,
    // actions
    attachImages, clearAttachments, conversationKey,
    installSendHooks, findToolBlockSpot,
    // debugging (not used by core)
    detectReport, _selectors: S,
  };
})();
