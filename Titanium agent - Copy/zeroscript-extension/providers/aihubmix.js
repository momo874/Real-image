// SPDX-License-Identifier: GPL-3.0-or-later
// providers/aihubmix.js - the AIHubMix Playground (playground.aihubmix.com) provider.
// Exports the same ZSProvider interface as providers/glm.js, deepseek.js, gemini.js;
// the core (core/main.js) is provider-agnostic. To DISABLE it, remove this file's
// content_scripts entry from manifest.json (and its URL from background.js
// PROVIDER_URLS) - the AI_SITES row in core/main.js only drives the "Switch AI" menu.
//
// AIHubMix Playground DOM notes (derived from the shipped bundle, 2026-09):
//  - React SPA (Vite build), no per-conversation URL. Chats live in in-app TABS
//    (persisted in localStorage under "playground-tabs"), so there is no stable
//    pathname to key a session on - conversationKey() is derived from the DOM
//    (see below).
//  - The app styles nearly everything with INLINE styles (no utility classes for
//    turns), so selectors lean on serialized style substrings plus the few real
//    classNames it does set. Stable hooks used here:
//      * main[data-screen-label*="conversation"]  - the conversation <main>
//      * div[style*="gap: 22px"]                  - the turn column (the list root)
//      * .md-stream                               - assistant markdown reply body
//      * div:has(> button[aria-expanded])         - the collapsible "Thinking" box
//  - Turn rows are direct children of the turn column:
//      user      -> row style "justify-content: flex-end"  (bubble, white-space: pre-wrap)
//      assistant -> row style "align-items: flex-start"    (avatar + name + reply)
//  - The composer is a <textarea> whose placeholder starts "Start a new message"
//    (EN default) and sends on Cmd/Ctrl+Enter, NOT plain Enter. The send control is
//    a <button> whose visible text is exactly "Send" (idle) or "Stop" (generating),
//    and it stays `disabled` until the draft is non-empty.
//  - Streaming: the reply body carries ".md-stream.md-caret" while generating, the
//    "Thinking" header shows an ellipsis, and the send button flips to "Stop".
//    There is no separate per-turn provider hook, so generation is read from that
//    button plus a text-growth fallback.
//
// NOTE: selectors are validated against the bundle + the site's rendered markup
// shape, not against a live logged-in session. If the site reskins a component,
// re-derive the affected selector from the built index-*.js and adjust here only.
// eslint-disable-next-line no-unused-vars
const ZSProvider = (() => {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let diag = () => {}; // injected by core via init()

  const S = {
    // The conversation <main>. The label value is "Playground - conversation"
    // (em dash); match on the stable word instead of the dash to stay resilient.
    conv: 'main[data-screen-label*="conversation"]',
    // The turn column: maxWidth 760, flex column, gap 22px.
    list: 'div[style*="gap: 22px"]',
    // Assistant reply body (real className, set by the markdown renderer).
    mdStream: ".md-stream",
    // The collapsible reasoning box (its header button owns aria-expanded).
    thinking: 'div:has(> button[aria-expanded])',
    // The chat <textarea> (EN placeholder; see also the structural fallback).
    editor: 'textarea[placeholder^="Start a new message"]',
  };

  const RE = {
    contextLimit: new RegExp(
      [
        "context.{0,20}(limit|length|window).{0,20}(exceed|over|full)",
        "(too many|maximum).{0,15}tokens",
        "conversation.{0,20}too (long|large)",
        "(reduce|shorten).{0,20}(your )?(input|prompt|message)",
        "exceeds.{0,20}(the )?(model|context).{0,20}limit",
      ].join("|"),
      "i"
    ),
    userRow: /justify-content:\s*flex-end/,
    asstRow: /align-items:\s*flex-start/,
    sendOrStop: /^(Send|Stop)$/i,
  };

  // AIHubMix streams over SSE with a hard "Stop" affordance for the whole
  // generation, so the completion window can be fairly tight (like GLM/Gemini).
  const timings = {
    GEN_IDLE_MS: 1500,
    REASON_IDLE_MS: 12000,
    WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000,
    STABLE_MS: 9000,
    RESPONSE_TIMEOUT_MS: 300000,
  };

  // -- DOM lookup helpers ----------------------------------------------------
  const styleOf = (el) => (el && el.getAttribute ? el.getAttribute("style") || "" : "");

  function convMain() {
    return document.querySelector(S.conv) || document.querySelector("main");
  }

  // The turn column. Prefer the explicit style fingerprint; fall back to the
  // main's inner content wrapper so a reskin degrades instead of going blank.
  function listRoot() {
    const m = convMain();
    if (!m) return null;
    for (const d of m.querySelectorAll(S.list)) {
      const s = styleOf(d);
      if (/gap:\s*22px/.test(s) && /flex-direction:\s*column/.test(s)) return d;
    }
    return null;
  }

  function isUserItem(item) {
    return !!item && item.nodeType === 1 && RE.userRow.test(styleOf(item));
  }
  function isAssistantItem(item) {
    return !!item && item.nodeType === 1 && !isUserItem(item) && RE.asstRow.test(styleOf(item));
  }

  function allItems() {
    const l = listRoot();
    if (!l) return [];
    return [...l.children].filter((el) => isUserItem(el) || isAssistantItem(el));
  }
  const assistantItems = () => allItems().filter(isAssistantItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => allItems().filter(isUserItem).length;
  const lastAssistant = () => {
    const it = assistantItems();
    return it.length ? it[it.length - 1] : null;
  };

  // -- Text extraction -------------------------------------------------------
  // Walk text while skipping the reasoning box, our own chip, and any caller
  // exclusion. Keeps command JSON drafted inside "Thinking" from ever being read.
  function textWithout(root, excludeSel) {
    if (!root) return "";
    const skip = S.thinking + ", .zs-chip" + (excludeSel ? ", " + excludeSel : "");
    let t = "";
    const walk = (n) => {
      if (n.nodeType === 3) { t += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if (n.matches && n.matches(skip)) return;
      // The markdown renderer emits <pre> for code; textContent already keeps the
      // newlines, so CodeMirror-style line rebuilding is NOT needed here.
      for (const c of n.childNodes) walk(c);
    };
    walk(root);
    return t;
  }

  // The user bubble body (its style carries the asymmetric corner radius the app
  // gives user bubbles). Falls back to the whole row.
  function userBubble(item) {
    for (const d of item.querySelectorAll("div")) {
      if (/border-radius:\s*16px 16px 4px 16px/.test(styleOf(d))) return d;
    }
    return item;
  }

  function thinkingEl(item) {
    if (!item) return null;
    for (const d of item.querySelectorAll(S.thinking)) {
      const btn = d.querySelector(":scope > button[aria-expanded]");
      if (btn && /^\s*Thinking/i.test(btn.textContent || "")) return d;
    }
    return null;
  }
  function thinkingText(item) {
    const el = thinkingEl(item);
    if (!el) return "";
    // Drop the "Thinking" / "Thinking…" header label, keep the reasoning body.
    return (el.textContent || "").replace(/^\s*Thinking\s*[.\u2026]*\s*/i, "").trim();
  }

  // Assistant reply = the markdown body only. The model-name header, the
  // reasoning box and the site's own tool-call panel are siblings OUTSIDE
  // .md-stream, so this naturally excludes them.
  function replyText(item) {
    if (!item) return "";
    const md = item.querySelector(S.mdStream);
    return md ? textWithout(md).trim() : "";
  }

  const itemText = (item) =>
    isAssistantItem(item) ? replyText(item) : textWithout(userBubble(item)).trim();

  // classifyText is read for command detection; everything except the reply body
  // (or the user bubble) is excluded so decorations never look like a command.
  const classifyText = (item, excludeSel) =>
    isAssistantItem(item) ? textWithout(item.querySelector(S.mdStream) || item, excludeSel)
                          : textWithout(userBubble(item), excludeSel);

  // No stable per-turn id is exposed in the DOM. Return null (the core treats a
  // missing id as "no identity available" and falls back to count-based checks).
  const lastAssistantId = () => null;

  // -- Composer --------------------------------------------------------------
  function getEditor() {
    const direct = document.querySelector(S.editor);
    if (direct) return direct;
    // Structure fallback (localised placeholder): the site's only composer
    // textarea that sits in the card next to the Send/Stop button.
    const btn = [...document.querySelectorAll("button")].find((b) => RE.sendOrStop.test((b.textContent || "").trim()));
    const card = btn && btn.closest('div[style*="border-radius: 16px"]');
    const ta = card && card.querySelector("textarea");
    if (ta) return ta;
    for (const t of document.querySelectorAll("textarea")) {
      if (!t.closest("#zs-root") && /Enter to send/i.test(t.getAttribute("placeholder") || "")) return t;
    }
    return null;
  }
  const editorText = () => {
    const e = getEditor();
    return e ? (e.value != null ? e.value : e.textContent || "") : "";
  };

  // The rounded composer CARD (holds the textarea + toolbar + send button).
  function composerCard() {
    const ed = getEditor();
    if (!ed) return null;
    return ed.closest('div[style*="border-radius: 16px"]') || ed.parentElement;
  }
  const composerFrame = () => composerCard();

  // The bar hugs the top edge of the composer CARD (same approach as GLM/Kimi).
  const barAnchor = () => composerCard();

  function sendButton() {
    const card = composerCard();
    const scope = (card && card.parentElement) || document;
    return [...scope.querySelectorAll("button")].find((b) => RE.sendOrStop.test((b.textContent || "").trim())) || null;
  }
  function stopButton() {
    const b = sendButton();
    return b && /^Stop$/i.test((b.textContent || "").trim()) ? b : null;
  }

  // -- Input lock ------------------------------------------------------------
  function setInputLock(on) {
    const ed = getEditor();
    if (!ed) return;
    if (on) {
      if (!ed.dataset.zsPlaceholder) ed.dataset.zsPlaceholder = ed.getAttribute("placeholder") || "";
      ed.setAttribute("readonly", "");
      ed.setAttribute("placeholder", "Agent working - please wait");
    } else {
      ed.removeAttribute("readonly");
      if (ed.dataset.zsPlaceholder != null) ed.setAttribute("placeholder", ed.dataset.zsPlaceholder);
    }
  }

  // -- Generation detection --------------------------------------------------
  const streamText = (item) => {
    const it = item === undefined ? lastAssistant() : item;
    return thinkingText(it) + "\n" + replyText(it);
  };
  const streamLen = (item) => streamText(item).length;

  let _streamMax = -1, _streamAt = 0, _streamItem = null;
  function sampleStream() {
    const item = lastAssistant();
    if (!item) return;
    const len = streamText(item).length;
    const now = Date.now();
    if (item !== _streamItem || len < _streamMax - 400) {
      _streamItem = item; _streamMax = len; _streamAt = now; return;
    }
    if (len > _streamMax) { _streamMax = len; _streamAt = now; }
  }
  const grewWithin = (ms) => _streamMax > 1 && Date.now() - _streamAt < ms;

  // The Send/Stop button is the primary signal (it is present and re-labelled for
  // the whole generation, thinking included). Growth only covers the brief tail
  // right after it flips back to "Send".
  function genActive() {
    sampleStream();
    if (stopButton()) return true;
    return grewWithin(timings.GEN_IDLE_MS);
  }
  const isGenerating = genActive;
  const isBusyNow = genActive;
  const isHardGenerating = () => !!stopButton();

  // AIHubMix exposes no reliable per-turn "stopped" marker -> never halted.
  const turnHalted = () => false;
  const findContinueBtn = () => null;
  const clickContinueBtn = () => false;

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
      await sleep(120);
    }
    return false;
  }

  // -- Sending ---------------------------------------------------------------
  // React reads .value through its onChange, so set the value with the native
  // prototype setter and dispatch an `input` event, then click "Send" once the
  // button re-enables (a fresh value leaves it disabled for a frame).
  function setTextareaValue(el, v) {
    const proto = window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (setter && setter.set) setter.set.call(el, v);
    else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }

  function clickSendButton() {
    if (isBusyNow()) return false;
    const btn = sendButton();
    if (btn && !btn.disabled && /^Send$/i.test((btn.textContent || "").trim())) { btn.click(); return true; }
    return false;
  }

  async function typeAndSend(text /*, images */) {
    const editor = getEditor();
    if (!editor) throw new Error("AIHubMix input box not found");
    editor.focus();
    setTextareaValue(editor, text);
    // Wait for React to re-enable the button (proof it registered the draft),
    // nudging the input event if a heavy re-render drops the value.
    let lastNudge = Date.now();
    const enabled = await waitFor(() => {
      const b = sendButton();
      if (b && !b.disabled && /^Send$/i.test((b.textContent || "").trim())) return true;
      if (Date.now() - lastNudge > 700) {
        lastNudge = Date.now();
        if (editorText() !== text) setTextareaValue(editor, text);
        else editor.dispatchEvent(new Event("input", { bubbles: true }));
      }
      return false;
    }, 8000);
    diag("aihubmix.send", { enabled, busy: isBusyNow() });
    if (!clickSendButton() && !isBusyNow()) {
      // The app's own shortcut is Cmd/Ctrl+Enter; use it if the click missed.
      for (const mod of [{ metaKey: true }, { ctrlKey: true }]) {
        const o = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, ...mod };
        editor.dispatchEvent(new KeyboardEvent("keydown", o));
        editor.dispatchEvent(new KeyboardEvent("keyup", o));
        if (isBusyNow()) break;
        await sleep(120);
      }
    }
  }

  function stopGeneration() {
    const b = stopButton();
    if (b) try { b.click(); } catch {}
  }

  // No site modes to enforce (model / reasoning / stream toggle left to the user).
  function enforceComposer() { return { ready: !!getEditor() }; }
  async function ensureComposerReady(reason) {
    diag("mode_ready", { reason, provider: "aihubmix" });
    return { ready: !!getEditor() };
  }

  // -- Error / limit detection ----------------------------------------------
  function scanError() {
    try {
      for (const el of document.querySelectorAll('[role="alert"],[role="dialog"]')) {
        if (el.offsetParent === null) continue;
        if (el.closest(S.thinking) || el.closest(S.mdStream)) continue; // model content
        const t = (el.innerText || "").trim();
        if (t.length > 8 && t.length < 600 && RE.contextLimit.test(t)) return t.slice(0, 240);
      }
    } catch {}
    if (!getEditor()) return "The input box disappeared (session ended?).";
    return null;
  }
  const isTooLongMsg = (text) => RE.contextLimit.test(text);
  const isBusyMsg = (text) => /something went wrong|try again|server is busy|rate limit|overloaded/i.test(text);

  // -- Attachments -----------------------------------------------------------
  // The composer accepts image/audio/video when the model allows it, but staging
  // it reliably (hidden file input + draft list) is not validated yet, so vision
  // stays OFF and these are inert no-ops rather than half-working.
  const attachImages = async () => false;
  function clearAttachments() {
    try {
      const card = composerCard();
      if (!card) return;
      for (const b of card.querySelectorAll('button[aria-label]')) {
        if (/remove attachment/i.test(b.getAttribute("aria-label") || "")) { try { b.click(); } catch {} }
      }
    } catch {}
  }

  // -- Session identity ------------------------------------------------------
  // No per-chat URL: derive a key from the first user message so switching tabs
  // (which swaps the whole turn list in place) registers as a different session.
  // A chat with no turns yet returns "" (transient), exactly like GLM's "/".
  function hashStr(s) {
    let h = 5381;
    for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }
  function conversationKey() {
    const items = allItems();
    if (!items.length) return "";
    const firstUser = items.find(isUserItem);
    const seed = (firstUser ? itemText(firstUser) : itemText(items[0])).slice(0, 240);
    return "ah-" + hashStr(seed || "empty");
  }

  const chatIsEmpty = () => allItems().length === 0;
  const isFreshChat = () => chatEmptyAndReady();
  function chatEmptyAndReady() {
    return allItems().length === 0 && !!getEditor();
  }

  // -- User-send interception ------------------------------------------------
  function installSendHooks(handlers) {
    // The site sends on Cmd/Ctrl+Enter (plain Enter is a newline).
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.isComposing) return;
        const ed = getEditor();
        if (!ed || !ed.contains(e.target)) return;
        if (editorText().trim() === "") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return; // existing conversation -> not ours to gate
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
        const btn = t && t.closest && t.closest("button");
        if (!btn || !getEditor()) return;
        const label = (btn.textContent || "").trim();
        // "Stop" while a turn generates = a native stop intent.
        if (/^Stop$/i.test(label)) { handlers.onNativeStop(); return; }
        if (!/^Send$/i.test(label)) return;
        if (btn.disabled) return;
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
  }

  // -- Chip placement / camouflage ------------------------------------------
  // React re-renders the markdown subtree on every stream tick, so chips are
  // anchored at the turn level and redirected into the reply column, appended
  // after the reply text (same approach as GLM/Qwen/Kimi).
  function chipAnchor(item) {
    if (!item) return item;
    const md = item.querySelector(S.mdStream);
    return (md && md.parentElement) || item;
  }
  // Nothing stable to pin against inside the re-rendered column -> null (the chip
  // simply appends after the reply, which is still below it).
  const chipTrailRef = () => null;

  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*lua|###mcp_tool###/i;
  // Hide the code wrapper(s) that carry a Titanium command so the raw JSON is not
  // left on screen. The site renders fenced code as <pre> inside a bordered card.
  function findToolBlockSpot(item /*, chip */) {
    if (!item) return null;
    const md = item.querySelector(S.mdStream);
    if (!md) return null;
    let hidAny = null;
    for (const pre of md.querySelectorAll("pre")) {
      if (pre.closest(".zs-chip") || pre.closest(S.thinking)) continue;
      const wrap = pre.closest('div[style*="border-radius: 12px"]') || pre.parentElement;
      const t = (pre.textContent || "");
      if (wrap && CMD_SHAPE.test(t)) {
        wrap.classList.add("zs-tool-hide");
        item.classList.add("zs-cmd-mask");
        hidAny = hidAny || { parent: wrap.parentElement, ref: wrap };
      }
    }
    return hidAny;
  }

  return {
    id: "aihubmix",
    displayName: "AIHubMix",
    // Vision is off until attachment staging is verified live (see Attachments).
    supportsVision: false,
    timings,
    thinkingSel: S.thinking,
    // Permanent, non-intrusive hint in the bar (mirrors the GLM warning slot).
    unstableWarning:
      "AIHubMix runs against YOUR key: pick a key in the composer first, and expect " +
      "per-model rate limits on free models. If a turn fails, retry or switch model.",
    chipAtItemLevel: true,
    chipAnchor,
    chipAppend: true,
    chipTrailRef,
    reliableCounts: true,
    init({ diag: d } = {}) { if (d) diag = d; },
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
  };
})();
