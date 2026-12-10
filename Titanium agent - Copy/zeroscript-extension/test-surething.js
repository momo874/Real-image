// SPDX-License-Identifier: GPL-3.0-or-later
// Smoke test for providers/surething.js against stub chat DOMs (no live site).
// Needs jsdom:  npm install jsdom   (then)   node test-surething.js
// Run from this folder, or set NODE_PATH to where jsdom is installed.
"use strict";
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const SRC = fs.readFileSync(path.join(__dirname, "providers", "surething.js"), "utf8");
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log("PASS ", msg); } else { fail++; console.log("FAIL ", msg); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function load(html, { pre } = {}) {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://app.surething.io/project/abc/chat", pretendToBeVisual: true });
  const w = dom.window;
  if (pre) pre(w);
  w.eval(SRC + "\n;window.ZSProvider = ZSProvider;");
  const P = w.ZSProvider;
  const log = [];
  P.init({ diag: (e, d) => log.push([e, d]) });
  return { w, d: w.document, P, log };
}

// Simulated chat app: on send, append the user turn, show a stop button and
// stream an assistant reply in chunks, then flip back to send.
function wireApp(w, { mkUser, mkAssistant, getText, clear, sendBtn, stopHost, enterSends }) {
  const d = w.document;
  async function onSend() {
    const text = getText();
    if (!text.trim()) return;
    mkUser(text);
    clear();
    const stop = d.createElement("button");
    stop.setAttribute("aria-label", "Stop generating");
    stopHost.appendChild(stop);
    if (sendBtn) sendBtn.style.display = "none";
    const body = mkAssistant("");
    const chunks = ["Sure, ", "here is ", "the answer ", "to: " + text];
    for (const c of chunks) { await sleep(120); body.textContent += c; }
    await sleep(50);
    stop.remove();
    if (sendBtn) sendBtn.style.display = "";
    w.__done = true;
  }
  if (sendBtn) sendBtn.addEventListener("click", () => { if (!sendBtn.disabled) onSend(); });
  if (enterSends) enterSends.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); onSend(); } });
}

async function scenarioStructural() {
  console.log("\n# Scenario A: textarea + Send button, no role attributes (structural/alignment)");
  const html = `<!doctype html><body>
    <nav><div data-role="user">Sidebar user menu</div></nav>
    <main>
      <div class="scroll"><div class="list" id="list">
        <div class="row" style="display:flex; justify-content: flex-end"><div class="bubble">hello there</div></div>
        <div class="row"><div class="name">SureThing</div><div class="markdown"><p>Hi! How can I help?</p></div></div>
        <div class="row" style="display:flex; justify-content: flex-end"><div class="bubble">list files</div></div>
        <div class="row"><div class="name">SureThing</div><div class="markdown"><p>Here:</p><pre><code>{"command":"ls"}</code></pre></div></div>
      </div></div>
      <form class="composer"><textarea placeholder="Message SureThing..."></textarea>
        <button type="button" aria-label="Attach"><svg></svg></button>
        <button type="submit" aria-label="Send message" disabled><svg></svg></button></form>
    </main></body>`;
  const { w, d, P, log } = load(html);
  const ta = d.querySelector("textarea"), send = d.querySelector('button[type="submit"]');
  const form = d.querySelector("form");
  form.addEventListener("submit", (e) => e.preventDefault());
  ta.addEventListener("input", () => { send.disabled = !ta.value.trim(); });
  const list = d.getElementById("list");
  wireApp(w, {
    mkUser: (t) => { const r = d.createElement("div"); r.className = "row"; r.style.cssText = "display:flex; justify-content: flex-end"; r.innerHTML = '<div class="bubble"></div>'; r.firstChild.textContent = t; list.appendChild(r); },
    mkAssistant: () => { const r = d.createElement("div"); r.className = "row"; r.innerHTML = '<div class="name">SureThing</div><div class="markdown"></div>'; list.appendChild(r); return r.querySelector(".markdown"); },
    getText: () => ta.value, clear: () => { ta.value = ""; send.disabled = true; },
    sendBtn: send, stopHost: form,
  });

  ok(P.getEditor() === ta, "getEditor finds the textarea");
  const items = P.allItems();
  ok(items.length === 4, `allItems = 4 (got ${items.length}); sidebar [data-role=user] ignored`);
  ok(P.isUserItem(items[0]) && P.isAssistantItem(items[1]) && P.isUserItem(items[2]) && P.isAssistantItem(items[3]), "user/assistant alternate correctly");
  ok(P.userCount() === 2 && P.assistantCount() === 2, "userCount/assistantCount = 2/2");
  ok(P.itemText(items[0]) === "hello there", `user itemText (got "${P.itemText(items[0])}")`);
  const ra = P.readAssistant();
  ok(ra.present && /Here:/.test(ra.reply) && /"command":"ls"/.test(ra.reply) && !/SureThing/.test(ra.reply), `readAssistant reply = markdown body only (got ${JSON.stringify(ra.reply)})`);
  ok(P.chatIsEmpty() === false && P.conversationKey() === "st-/project/abc/chat", "chatIsEmpty false, conversationKey from path");
  ok(P.composerFrame() === form, "composerFrame = form");
  const spot = P.findToolBlockSpot(items[3]);
  ok(spot && d.querySelector("pre").classList.contains("zs-tool-hide"), "findToolBlockSpot hides command code block");
  ok(P.isGenerating() === false && P.isHardGenerating() === false, "idle: isGenerating false");

  P.setInputLock(true);
  ok(ta.hasAttribute("readonly"), "setInputLock(true) -> readonly");
  await P.typeAndSend("run dir");
  P.setInputLock(false);
  ok(!ta.hasAttribute("readonly"), "setInputLock(false) restored");
  await sleep(150);
  ok(P.userCount() === 3, `typeAndSend delivered a user turn (users=${P.userCount()})`);
  ok(ta.value === "", "composer cleared after send");
  ok(P.isHardGenerating() === true && P.isGenerating() === true, "while streaming: stop button -> isGenerating true");
  while (!w.__done) await sleep(50);
  await sleep(50);
  ok(P.isHardGenerating() === false, "after stream: stop button gone");
  ok(P.isGenerating() === true, "right after stream: growth window still reports generating");
  await sleep(P.timings.GEN_IDLE_MS + 200);
  ok(P.isGenerating() === false, "after GEN_IDLE_MS of no growth: isGenerating false");
  ok(/to: run dir/.test(P.readAssistant().reply), `readAssistant has new reply (got ${JSON.stringify(P.readAssistant().reply)})`);
  ok(log.some(([e]) => e === "surething.detect"), "diag logged surething.detect");
  const det = log.find(([e]) => e === "surething.detect")[1];
  console.log("      detect:", JSON.stringify({ composer: det.composer, send: det.send, strategy: det.strategy, items: det.items }));
  w.close();
}

async function scenarioRoleAttrs() {
  console.log("\n# Scenario B: role attributes + stop flips with growth-only fallback");
  const html = `<!doctype html><body><main><div id="list">
      <div data-message-author-role="user" data-message-id="m1"><div>ping</div></div>
      <div data-message-author-role="assistant" data-message-id="m2"><details><summary>Thinking</summary>{"command":"secret"}</details><div class="prose">pong</div><button>Copy</button></div>
    </div>
    <div class="chat-input"><textarea aria-label="Ask anything"></textarea><button aria-label="Send">Send</button></div></main></body>`;
  const { d, P } = load(html);
  ok(P.allItems().length === 2, "role-attr: 2 items");
  ok(P.isUserItem(P.allItems()[0]) && P.isAssistantItem(P.allItems()[1]), "role-attr: roles");
  const ra = P.readAssistant();
  ok(ra.reply === "pong" && /secret/.test(ra.thinking), `reply excludes thinking + buttons (reply=${JSON.stringify(ra.reply)})`);
  ok(!/secret/.test(P.classifyText(P.lastAssistant())), "classifyText excludes thinking box");
  ok(P.lastAssistantId() === "data-message-id:m2", `lastAssistantId (got ${P.lastAssistantId()})`);
  // Growth-only generation (no stop button).
  P.isGenerating();
  P.lastAssistant().querySelector(".prose").textContent += " more text";
  ok(P.isGenerating() === true && P.isHardGenerating() === false, "text growth alone -> isGenerating true (soft)");
}

async function scenarioContentEditable() {
  console.log("\n# Scenario C: contenteditable (ProseMirror-like) composer, Enter sends, class-based turns");
  const html = `<!doctype html><body><main><div id="list">
      <div class="user-message">first</div><div class="assistant-message"><div class="markdown">reply one</div></div>
    </div>
    <div class="composer"><div class="ProseMirror" contenteditable="true"><p><br></p></div><button aria-label="Voice"><svg></svg></button></div>
    <div class="msg-edit"><textarea>edit box elsewhere</textarea></div>
    </main></body>`;
  const { w, d, P } = load(html);
  const ce = d.querySelector(".ProseMirror");
  const list = d.getElementById("list");
  wireApp(w, {
    mkUser: (t) => { const r = d.createElement("div"); r.className = "user-message"; r.textContent = t; list.appendChild(r); },
    mkAssistant: () => { const r = d.createElement("div"); r.className = "assistant-message"; r.innerHTML = '<div class="markdown"></div>'; list.appendChild(r); return r.firstChild; },
    getText: () => ce.textContent, clear: () => { ce.innerHTML = "<p><br></p>"; },
    sendBtn: null, stopHost: d.querySelector(".composer"), enterSends: ce,
  });
  ok(P.getEditor() === ce, `getEditor finds contenteditable root over the lower-scored textarea (got ${P.getEditor() && P.getEditor().className})`);
  ok(P.allItems().length === 2 && P.isUserItem(P.allItems()[0]), "class-based turns detected");
  P.setInputLock(true);
  ok(ce.getAttribute("contenteditable") === "false" && P.getEditor() === ce, "lock flips contenteditable=false, editor still found");
  await P.typeAndSend("line1\nline2");
  P.setInputLock(false);
  await sleep(150);
  ok(P.userCount() === 2 && /line1/.test(P.itemText(P.allItems()[2])), `contenteditable typeAndSend via Enter fallback (users=${P.userCount()})`);
  ok(P.isHardGenerating(), "stop button detected while streaming");
  while (!w.__done) await sleep(50);
  ok(/to: line1/.test(P.readAssistant().reply), "reply read after stream");
}

async function scenarioOverride() {
  console.log("\n# Scenario D: localStorage selector override");
  const html = `<!doctype html><body><main>
      <div class="thread"><section class="q">question?</section><section class="a">answer!</section></div>
      <textarea id="other" placeholder="Search chats"></textarea>
      <div id="box"><textarea id="real"></textarea><button id="go">Go!</button></div></main></body>`;
  const { P, d, log } = load(html, { pre: (w) => w.localStorage.setItem("zs_surething_selectors", JSON.stringify({
    composer: "#real", sendBtn: "#go", list: ".thread", userTurn: "section.q", assistantTurn: "section.a", replyBody: "section.a", bogus: "x", stopBtn: "[[bad",
  })) });
  ok(P.getEditor() === d.getElementById("real"), "override composer");
  ok(P.allItems().length === 2 && P.isUserItem(P.allItems()[0]) && P.isAssistantItem(P.allItems()[1]), "override list/userTurn/assistantTurn");
  ok(P.readAssistant().reply === "answer!", "override replyBody");
  await sleep(20); // provider diag lines are flushed one tick after init()
  ok(log.some(([e, x]) => e === "surething.override.invalid" && x.invalid.includes("stopBtn")), "invalid selector rejected + logged");
  ok(P._selectors.stopBtn !== "[[bad", "invalid selector not applied");
}

(async () => {
  await scenarioStructural();
  await scenarioRoleAttrs();
  await scenarioContentEditable();
  await scenarioOverride();
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
