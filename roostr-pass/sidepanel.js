// Roostr in Chrome's side panel: in the space you pick, a chat with this
// computer's own agent there - its own page's chat, the same one the app
// shows on every device. Your message tags that agent (as the app's composer
// does); @ brings in any other agent of the space. Replies, their live
// progress and their screenshots show as they come. Everything goes through
// background.js over Roostr Ext's link (harness/src/pass-chat.ts).

import { aboutPage, blocks, displayText, foldLive, insertMention, liveLine, matchAgents, mentionQuery, spaceIcon } from "./chat.js";

const $ = (id) => document.getElementById(id);
const log = $("log");
const draft = $("draft");
const send = $("send");
const menu = $("menu");
const live = $("live");
const spaceBtn = $("spaceBtn");
const spaceList = $("spaceList");
let spaces = [];
const about = $("about");

let space = "";
let agents = [];
let chatAgent = null;
let messages = [];
let sending = null;
let runs = new Map();
let menuState = null;
const images = new Map();

// ── Talking to Roostr (through background.js) ──

let port = null;
let nextId = 0;
const waiting = new Map();

function connect() {
  port = chrome.runtime.connect({ name: "chat" });
  port.onMessage.addListener((msg) => {
    if (msg.type === "reply") {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (w) msg.ok ? w.resolve(msg.value) : w.reject(new Error(msg.error));
    } else if (msg.type === "event") onEvent(msg);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const w of waiting.values()) w.reject(new Error("Roostr Ext restarted"));
    waiting.clear();
  });
}

function request(method, params = {}) {
  if (!port) connect();
  const id = String(++nextId);
  const { promise, resolve, reject } = Promise.withResolvers();
  waiting.set(id, { resolve, reject });
  port.postMessage({ id, method, params });
  return promise;
}

// ── Drawing ──

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node[key] = value;
  for (const child of children) if (child !== null && child !== undefined) node.append(child);
  return node;
}

function drawInline(tokens) {
  return tokens.map((t) => {
    if (t.t === "b") return el("strong", { textContent: t.text });
    if (t.t === "i") return el("em", { textContent: t.text });
    if (t.t === "code") return el("code", { textContent: t.text });
    if (t.t === "link") return el("a", { textContent: t.text, href: t.href, target: "_blank", rel: "noopener" });
    if (t.t === "mention") return el("span", { className: "mention", textContent: t.text });
    return document.createTextNode(t.text);
  });
}

function drawText(text) {
  const names = agents.map((a) => a.name);
  return blocks(text, names).map((b) => {
    if (b.type === "code") return el("pre", { textContent: b.text });
    if (b.type === "ul" || b.type === "ol") return el(b.type, {}, ...b.items.map((item) => el("li", {}, ...drawInline(item))));
    return el("p", {}, ...drawInline(b.inline));
  });
}

function image(fileId) {
  const img = el("img", { alt: "" });
  const show = (src) => {
    img.src = src;
    img.onclick = () => window.open(src, "_blank");
  };
  if (images.has(fileId)) show(images.get(fileId));
  else
    request("file", { id: fileId }).then(
      (f) => {
        images.set(fileId, `data:${f.mime};base64,${f.data}`);
        show(images.get(fileId));
      },
      () => img.remove(),
    );
  return img;
}

/** You, as your Roostr profile shows you (the `me` request); "You" until it answers. */
let me = { name: "You", picture: "" };

/** Who wrote a message: your avatar and name, or the agent's emoji and name. */
function who(m) {
  if (m.agent) {
    const icon = agents.find((a) => a.id === m.agent)?.icon || "🤖";
    return el("div", { className: "who" }, el("span", { className: "avatar emoji", textContent: icon }), el("span", { textContent: m.name }));
  }
  const avatar = me.picture ? el("img", { className: "avatar", src: me.picture, alt: "" }) : el("span", { className: "avatar letter", textContent: (me.name[0] ?? "?").toUpperCase() });
  return el("div", { className: "who" }, avatar, el("span", { textContent: me.name }));
}

function bubble(m, extra = "") {
  const mine = !m.agent;
  // Your words only: an older message's tag and page line are left out (displayText).
  const text = mine ? displayText(m.text, chatAgent?.name ?? "") : m.text;
  return el("div", { className: `row${mine ? " mine" : ""}${extra}` }, who(m), el("div", { className: `msg${mine ? " mine" : ""}` }, ...drawText(text), ...m.files.map(image)));
}

function render() {
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const shown = messages.map((m) => bubble(m));
  if (sending) shown.push(bubble({ agent: "", name: "You", text: sending, files: [] }, " sending"));
  if (shown.length === 0) shown.push(el("div", { className: "empty", textContent: chatAgent ? `Ask ${chatAgent.name} anything - it works on this computer and can use this Chrome.` : "" }));
  log.replaceChildren(...shown);
  if (atBottom || sending) log.scrollTop = log.scrollHeight;
  live.textContent = [...runs.values()].map((r) => liveLine(r, agents.find((a) => a.id === r.agent)?.name ?? "Agent")).join(" · ");
}

function problem(text) {
  log.replaceChildren(el("div", { className: "problem", textContent: text }));
}

// ── The chat ──

function onEvent(msg) {
  if (!chatAgent || msg.object !== chatAgent.id) return;
  if (msg.kind === "messages") {
    messages = msg.messages;
    if (sending && messages.some((m) => !m.agent && displayText(m.text, chatAgent.name) === sending)) sending = null;
  } else if (msg.kind === "live") runs = foldLive(runs, msg.live);
  render();
}

async function open(id) {
  space = id;
  await chrome.storage.local.set({ chatSpace: id });
  chatAgent = null;
  messages = [];
  runs = new Map();
  log.replaceChildren(el("div", { className: "empty", textContent: "Opening…" }));
  try {
    const [chat, list] = await Promise.all([request("open", { space: id }), request("agents", { space: id })]);
    if (space !== id) return;
    chatAgent = chat.agent;
    agents = list.some((a) => a.id === chat.agent.id) ? list : [chat.agent, ...list];
    messages = chat.messages;
    $("with").textContent = `with ${chat.agent.icon ? `${chat.agent.icon} ` : ""}${chat.agent.name}`;
    render();
    log.scrollTop = log.scrollHeight;
  } catch (err) {
    problem(String(err.message ?? err));
  }
  updateSend();
}

async function start() {
  try {
    spaces = await request("spaces");
    void request("me").then((p) => {
      me = p;
      render();
    }, () => {});
    const { chatSpace } = await chrome.storage.local.get("chatSpace");
    const pick = spaces.some((s) => s.id === chatSpace) ? chatSpace : spaces[0]?.id;
    if (!pick) return problem("You have no spaces yet.");
    showSpace(pick);
    await open(pick);
  } catch (err) {
    problem(`${err.message ?? err} Roostr must be running on this computer, with Roostr Ext connected (its popup says so).`);
  }
}

async function submit() {
  const raw = draft.value.trim();
  if (!raw || !chatAgent || sending) return;
  const tab = about.checked ? (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0] : null;
  sending = raw;
  draft.value = "";
  closeMenu();
  updateSend();
  render();
  try {
    // The page goes beside your words (context), for the agent only.
    await request("post", { space, text: raw, context: aboutPage(tab) });
  } catch (err) {
    sending = null;
    draft.value = raw;
    render();
    log.append(el("div", { className: "problem", textContent: `Not sent: ${err.message ?? err}` }));
  }
  updateSend();
}

// ── The composer ──

function updateSend() {
  send.disabled = !draft.value.trim() || !chatAgent || !!sending;
  draft.style.height = "auto";
  draft.style.height = `${Math.min(draft.scrollHeight + 2, 160)}px`;
}

function closeMenu() {
  menuState = null;
  menu.replaceChildren();
}

function updateMenu() {
  const hit = mentionQuery(draft.value, draft.selectionStart);
  const options = hit ? matchAgents(agents, hit.query) : [];
  if (!hit || options.length === 0) return closeMenu();
  const index = menuState && menuState.query === hit.query ? Math.min(menuState.index, options.length - 1) : 0;
  menuState = { ...hit, options, index };
  menu.replaceChildren(
    ...options.map((a, i) =>
      el("div", {
        className: i === index ? "on" : "",
        textContent: `${a.icon ? `${a.icon} ` : ""}${a.name}`,
        onmousedown: (e) => {
          e.preventDefault();
          pickMention(i);
        },
      }),
    ),
  );
}

function pickMention(i) {
  const option = menuState.options[i];
  const next = insertMention(draft.value, menuState.start, draft.selectionStart, option.name);
  draft.value = next.text;
  draft.setSelectionRange(next.caret, next.caret);
  closeMenu();
  updateSend();
}

draft.addEventListener("input", () => {
  updateSend();
  updateMenu();
});
draft.addEventListener("click", updateMenu);
draft.addEventListener("keydown", (e) => {
  if (menuState) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      menuState.index = (menuState.index + (e.key === "ArrowDown" ? 1 : menuState.options.length - 1)) % menuState.options.length;
      [...menu.children].forEach((c, i) => (c.className = i === menuState.index ? "on" : ""));
      return;
    }
    if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      return pickMention(menuState.index);
    }
    if (e.key === "Escape") return closeMenu();
  }
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void submit();
  }
});
send.addEventListener("click", () => void submit());
// The space picker: the chosen space's icon and name; a list of every space with its own icon.
function iconOf(s) {
  const icon = spaceIcon(s);
  if (icon.kind === "image") return el("span", { className: "sicon" }, el("img", { src: icon.src, alt: "" }));
  return el("span", { className: icon.kind === "letter" ? "sicon letter" : "sicon", textContent: icon.text });
}
function showSpace(id) {
  const s = spaces.find((x) => x.id === id);
  if (!s) return;
  spaceBtn.replaceChildren(iconOf(s), el("span", { className: "sname", textContent: s.name }), el("span", { className: "chev", textContent: "▾" }));
}
function closeSpaces() {
  spaceList.hidden = true;
  spaceBtn.setAttribute("aria-expanded", "false");
}
spaceBtn.addEventListener("click", () => {
  if (!spaceList.hidden) return closeSpaces();
  spaceList.replaceChildren(
    ...spaces.map((s) => {
      const item = el("button", { className: s.id === space ? "on" : "", role: "option" }, iconOf(s), el("span", { textContent: s.name }));
      item.addEventListener("click", () => {
        closeSpaces();
        showSpace(s.id);
        if (s.id !== space) void open(s.id);
      });
      return item;
    }),
  );
  spaceList.hidden = false;
  spaceBtn.setAttribute("aria-expanded", "true");
});
document.addEventListener("click", (e) => !spaceList.hidden && !e.target.closest("#spacePick") && closeSpaces());
document.addEventListener("keydown", (e) => e.key === "Escape" && closeSpaces());

// "About this page": on unless the person turned it off; it shows which page it is.
const { aboutOn = true } = await chrome.storage.local.get("aboutOn");
about.checked = aboutOn;
about.addEventListener("change", () => chrome.storage.local.set({ aboutOn: about.checked }));
async function showTab() {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const line = aboutPage(tab);
  $("aboutText").textContent = line ? `About this page: ${tab.title || new URL(tab.url).hostname}` : "About this page";
}
chrome.tabs.onActivated.addListener(() => void showTab());
chrome.tabs.onUpdated.addListener((_id, change) => (change.title || change.url) && void showTab());
void showTab();

// The link came back (Roostr restarted, Chrome woke): open the chat again so it follows.
chrome.storage.onChanged.addListener((change, area) => {
  if (area === "session" && change.link?.newValue?.connected && !change.link?.oldValue?.connected) void (space ? open(space) : start());
});

connect();
void start();
