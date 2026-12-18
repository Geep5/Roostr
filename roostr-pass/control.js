// Roostr Ext lets this computer's Roostr agents use this Chrome (the
// `browser` tool, harness/src/pass-browser.ts).
//
// The link: a one-use ticket from Roostr through the native host
// (`glon-odin`, which holds this computer's Roostr key), then a WebSocket to
// the harness. Messages both ways keep the service worker alive while Chrome
// runs - in the background or minimised too - and a dropped link is opened
// again with backoff (and on the minute alarm).
//
// The harness sends commands; each runs in the tabs agents opened here - the
// "🐓 Roostr" tab group - with Chrome's debugger attached while an agent
// works (Chrome's "is being debugged" bar), and answers with the page as the
// agent reads it (page.js). Stop in the popup (or Cancel on that bar) ends
// it at once: every command is refused until Resume.
//
// The side panel (sidepanel.js) asks Roostr over the same link for its web
// app and a session to open it with (linkRequest; harness/src/pass-browser.ts
// appPairing).

import { HOST } from "./pass.js";

export const GROUP_TITLE = "🐓 Roostr";
/** An agent idle this long no longer controls: its debugger is detached. */
export const IDLE_MS = 5 * 60_000;
const MAX_ELEMENTS = 200;
/** Elements with a click listener the debugger marks clickable per snapshot, at most. */
const MAX_LISTENED = 400;
const CLICK_EVENTS = new Set(["click", "mousedown", "mouseup", "pointerdown", "pointerup"]);
const MAX_TEXT = 60_000;
const PING_MS = 20_000;

/** Wait before reconnecting after `failures` failed tries: 1 s, doubling, at most a minute. */
export function backoff(failures) {
  return Math.min(60_000, 1000 * 2 ** Math.max(0, failures));
}

/** The popup's line for who controls this Chrome; "" when nobody does. */
export function controlLine(state, now = Date.now()) {
  if (state.stopped) return "Stopped - agents can't use this Chrome until you resume.";
  const c = state.controller;
  return c && now - c.at < IDLE_MS ? `🐓 Controlled by ${c.name}` : "";
}

/** A refusal or failure the harness passes on to the agent. */
class ControlError extends Error {
  constructor(message, code = "") {
    super(message);
    this.code = code;
  }
}

// ── State ───────────────────────────────────────────────────────

/** Tabs agents opened (ids, this browser session). */
async function agentTabs() {
  return (await chrome.storage.session.get("agentTabs")).agentTabs ?? [];
}

async function setAgentTabs(ids) {
  await chrome.storage.session.set({ agentTabs: ids });
}

export async function controlState() {
  const [{ stopped = false }, { controller = null, link = { connected: false } }] = await Promise.all([chrome.storage.local.get("stopped"), chrome.storage.session.get(["controller", "link"])]);
  return { stopped, controller, link };
}

// ── The debugger ────────────────────────────────────────────────

const attached = new Set();

async function cdp(tabId, method, params = {}) {
  if (!attached.has(tabId)) {
    try {
      await chrome.debugger.attach({ tabId }, "1.3");
    } catch (err) {
      // Still attached from before the service worker restarted.
      if (!/already attached/i.test(String(err?.message ?? err))) throw err;
    }
    attached.add(tabId);
  }
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

async function detachAll() {
  const ids = new Set([...attached, ...(await agentTabs())]);
  attached.clear();
  await Promise.all([...ids].map((tabId) => chrome.debugger.detach({ tabId }).catch(() => {})));
}

/** Chrome detached the debugger: the tab closed, or the person pressed Cancel on its bar - a Stop. */
export async function debuggerDetached(source, reason) {
  attached.delete(source.tabId);
  if (reason === "canceled_by_user") await stopControl();
}

/** Stop (the popup, or Cancel on Chrome's debugging bar): nothing more runs until Resume. */
export async function stopControl() {
  await chrome.storage.local.set({ stopped: true });
  await chrome.storage.session.remove("controller");
  await detachAll();
}

export async function resumeControl() {
  await chrome.storage.local.set({ stopped: false });
}

/** Past IDLE_MS without a command: the agent no longer controls, the bar goes. */
export async function idleCheck(now = Date.now()) {
  const { controller } = await chrome.storage.session.get("controller");
  if (!controller || now - controller.at < IDLE_MS) return;
  await chrome.storage.session.remove("controller");
  await detachAll();
}

// ── Tabs ────────────────────────────────────────────────────────

async function addToGroup(tab) {
  // A popup window has no tab strip: its tab is the agent's all the same.
  if ((await chrome.windows.get(tab.windowId).catch(() => null))?.type !== "normal") return;
  let { groupId } = await chrome.storage.session.get("groupId");
  if (groupId !== undefined) {
    const group = await chrome.tabGroups.get(groupId).catch(() => null);
    if (!group || group.windowId !== tab.windowId) groupId = undefined;
  }
  groupId = await chrome.tabs.group(groupId === undefined ? { tabIds: [tab.id], createProperties: { windowId: tab.windowId } } : { tabIds: [tab.id], groupId });
  await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: "yellow" });
  await chrome.storage.session.set({ groupId });
}

/** Whether a new tab is an agent's: one of its tabs opened it (a link to a new tab, an OAuth popup). */
export function adoptable(tab, agentTabIds) {
  return tab.openerTabId !== undefined && agentTabIds.includes(tab.openerTabId) && !agentTabIds.includes(tab.id);
}

/** A tab just made (background.js: a new tab, or a page's new window), `openerTabId` naming the tab it came from: an agent tab's child joins the agent's tabs and group. */
export async function adoptTab(tab) {
  const ids = await agentTabs();
  if (!adoptable(tab, ids)) return;
  await setAgentTabs([...ids, tab.id]);
  const full = await chrome.tabs.get(tab.id).catch(() => null);
  if (full) await addToGroup(full).catch(() => {});
}

/** The tabs an action opened: agent tabs now that weren't before it, newest last. */
export function openedSince(before, now) {
  return now.filter((id) => !before.includes(id));
}

async function requireTab(tab) {
  if (!(await agentTabs()).includes(tab)) throw new ControlError(`Tab ${tab} isn't one of the Roostr tabs - action tabs lists them; open makes one.`, "gone");
  const found = await chrome.tabs.get(tab).catch(() => null);
  if (!found) {
    await setAgentTabs((await agentTabs()).filter((id) => id !== tab));
    throw new ControlError(`Tab ${tab} was closed.`, "gone");
  }
  return found;
}

/** Until the tab has loaded (at most 15 s), then a moment for the page to draw. */
async function settle(tabId) {
  await new Promise((r) => setTimeout(r, 300));
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab || tab.status === "complete") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  await new Promise((r) => setTimeout(r, 400));
}

/** Run page.js's `name` in the tab. */
async function inPage(tabId, name, ...args) {
  try {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["page.js"] });
    const [res] = await chrome.scripting.executeScript({ target: { tabId }, func: (n, a) => globalThis.__roostrPage[n](...a), args: [name, args] });
    const value = res?.result;
    if (value?.error) throw new ControlError(value.error, value.code ?? "");
    return value;
  } catch (err) {
    if (err instanceof ControlError) throw err;
    throw new ControlError(`Chrome doesn't let extensions into this page (${String(err?.message ?? err)}).`);
  }
}

/**
 * Mark what has a click listener (when the debugger is on the tab already - attaching it just
 * to read would put Chrome's bar up for nothing): page.js lists them as clickable. A div the
 * page made clickable in script, with no pointer cursor, is found only this way.
 */
async function markListeners(tabId) {
  if (!attached.has(tabId)) return;
  try {
    const { result: doc } = await cdp(tabId, "Runtime.evaluate", { expression: "document", objectGroup: "roostr" });
    const { listeners } = await cdp(tabId, "DOMDebugger.getEventListeners", { objectId: doc.objectId, depth: -1, pierce: true });
    const nodes = [...new Set(listeners.filter((l) => CLICK_EVENTS.has(l.type) && l.backendNodeId).map((l) => l.backendNodeId))].slice(0, MAX_LISTENED);
    for (const backendNodeId of nodes) {
      const { object } = await cdp(tabId, "DOM.resolveNode", { backendNodeId, objectGroup: "roostr" }).catch(() => ({ object: null }));
      if (!object?.objectId) continue;
      await cdp(tabId, "Runtime.callFunctionOn", {
        objectId: object.objectId,
        functionDeclaration: "function () { if (this.nodeType === 1 && this !== document.body && this !== document.documentElement) this.setAttribute('data-roostr-click', ''); }",
      }).catch(() => {});
    }
  } catch {
    // A page that won't say: its pointer cursors and controls still list.
  } finally {
    await cdp(tabId, "Runtime.releaseObjectGroup", { objectGroup: "roostr" }).catch(() => {});
  }
}

async function snapshot(tabId) {
  await markListeners(tabId);
  const page = await inPage(tabId, "snapshot", MAX_ELEMENTS, MAX_TEXT);
  return { tab: tabId, ...page };
}

const NAMED_KEYS = {
  enter: ["Enter", "Enter", 13, "\r"],
  return: ["Enter", "Enter", 13, "\r"],
  escape: ["Escape", "Escape", 27],
  esc: ["Escape", "Escape", 27],
  tab: ["Tab", "Tab", 9],
  backspace: ["Backspace", "Backspace", 8],
  delete: ["Delete", "Delete", 46],
  arrowup: ["ArrowUp", "ArrowUp", 38],
  arrowdown: ["ArrowDown", "ArrowDown", 40],
  arrowleft: ["ArrowLeft", "ArrowLeft", 37],
  arrowright: ["ArrowRight", "ArrowRight", 39],
  up: ["ArrowUp", "ArrowUp", 38],
  down: ["ArrowDown", "ArrowDown", 40],
  left: ["ArrowLeft", "ArrowLeft", 37],
  right: ["ArrowRight", "ArrowRight", 39],
  home: ["Home", "Home", 36],
  end: ["End", "End", 35],
  pageup: ["PageUp", "PageUp", 33],
  pagedown: ["PageDown", "PageDown", 34],
  space: [" ", "Space", 32, " "],
};
const MODIFIERS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
/** Editing shortcuts Chrome runs only as commands when the key comes from the debugger. */
const SHORTCUTS = { a: "selectAll", c: "copy", v: "paste", x: "cut", z: "undo" };

/** A key or combination ("Enter", "Shift+Tab", "Meta+A") as Chrome's debugger presses it. */
export function parseKey(combo) {
  const parts = String(combo ?? "").split("+").map((p) => p.trim());
  const name = parts.pop() ?? "";
  let modifiers = 0;
  for (const part of parts) {
    const bit = MODIFIERS[part.toLowerCase()];
    if (!bit) throw new ControlError(`"${part}" isn't a modifier - use Shift, Ctrl, Alt or Meta.`);
    modifiers |= bit;
  }
  const named = NAMED_KEYS[name.toLowerCase()];
  const chord = (modifiers & 7) !== 0;
  if (named) {
    const [key, code, keyCode, text] = named;
    return { key, code, keyCode, modifiers, ...(text && !chord ? { text } : {}), commands: [] };
  }
  if ([...name].length !== 1) throw new ControlError(`"${name}" isn't a key - use one character or Enter, Escape, Tab, Backspace, Delete, arrows, Home, End, PageUp, PageDown, Space.`);
  const upper = name.toUpperCase();
  const key = modifiers & 8 ? upper : name;
  const code = /[a-z]/i.test(name) ? `Key${upper}` : /\d/.test(name) ? `Digit${name}` : "";
  const command = chord && (modifiers & 6) ? SHORTCUTS[name.toLowerCase()] : undefined;
  return { key, code, keyCode: upper.charCodeAt(0), modifiers, ...(chord ? {} : { text: key }), commands: command ? [command] : [] };
}

async function press(tabId, k) {
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.keyCode, nativeVirtualKeyCode: k.keyCode, modifiers: k.modifiers };
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: k.text ? "keyDown" : "rawKeyDown", ...(k.text ? { text: k.text } : {}), ...(k.commands.length ? { commands: k.commands } : {}) });
  await cdp(tabId, "Input.dispatchKeyEvent", { ...base, type: "keyUp" });
}

/** Where an action aims: element `ref`, the visible thing reading `text`, or viewport `x`, `y`. */
async function aim(tab, { ref, text, x, y }) {
  if (ref !== undefined) return inPage(tab, "point", ref);
  if (text) return inPage(tab, "findText", text);
  if (Number.isFinite(x) && Number.isFinite(y)) return { x, y, ...(await inPage(tab, "at", x, y)) };
  throw new ControlError("Say where: ref (from the latest page), text (what it reads), or x and y (from a screenshot).");
}

async function mouse(tab, x, y, click) {
  await cdp(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  if (!click) return;
  await cdp(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp(tab, "Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

/** The page after an action in `tab`: the tab it opened (a popup, a new tab) when it opened one, else `tab`'s. */
async function after(tab, before) {
  await settle(tab);
  const opened = openedSince(before, await agentTabs()).at(-1);
  if (opened === undefined || !(await chrome.tabs.get(opened).catch(() => null))) return snapshot(tab);
  await settle(opened);
  return { ...(await snapshot(opened)), opened: { from: tab } };
}

/** A PNG in the viewport's CSS pixels (Retina screens draw two per pixel): its x and y are what click takes. */
async function cssPixels(tab, png) {
  const { width, height } = await inPage(tab, "viewport");
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(png), (c) => c.charCodeAt(0))], { type: "image/png" }));
  if (bitmap.width === width) return png;
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext("2d").drawImage(bitmap, 0, 0, width, height);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

// ── Commands ────────────────────────────────────────────────────

const OPS = {
  async tabs() {
    const out = [];
    for (const id of await agentTabs()) {
      const tab = await chrome.tabs.get(id).catch(() => null);
      if (tab) out.push({ tab: id, title: tab.title ?? "", url: tab.url ?? "", active: tab.active });
    }
    await setAgentTabs(out.map((t) => t.tab));
    return out;
  },
  /** The tab the person opened this chat from: join it to the agent's tabs and make that visible. */
  async adopt({ tab }) {
    const found = await chrome.tabs.get(tab).catch(() => null);
    if (!found) throw new ControlError(`Tab ${tab} isn't open any more. Ask the person to reopen the chat from the page they mean.`, "gone");
    if (!(await agentTabs()).includes(tab)) await setAgentTabs([...(await agentTabs()), tab]);
    await addToGroup(found);
    return snapshot(tab);
  },
  /** `url` in `tab` (the agent's current tab) while it is still a Roostr tab, else in a new one in the group. */
  async open({ url, tab: into }) {
    if (!/^https?:\/\//i.test(url)) throw new ControlError("url must be absolute http(s)");
    if (into !== undefined && (await agentTabs()).includes(into) && (await chrome.tabs.get(into).catch(() => null))) {
      await chrome.tabs.update(into, { url });
      await settle(into);
      return snapshot(into);
    }
    const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
    const tab = window ? await chrome.tabs.create({ windowId: window.id, url, active: true }) : (await chrome.windows.create({ url, focused: false })).tabs[0];
    await setAgentTabs([...(await agentTabs()), tab.id]);
    await addToGroup(tab);
    await settle(tab.id);
    return snapshot(tab.id);
  },
  async snapshot({ tab }) {
    await requireTab(tab);
    return snapshot(tab);
  },
  async click({ tab, ...where }) {
    await requireTab(tab);
    const before = await agentTabs();
    const { x, y } = await aim(tab, where);
    await mouse(tab, x, y, true);
    return after(tab, before);
  },
  async hover({ tab, ...where }) {
    await requireTab(tab);
    const { x, y } = await aim(tab, where);
    await mouse(tab, x, y, false);
    await new Promise((r) => setTimeout(r, 400));
    return snapshot(tab);
  },
  async type({ tab, ref, text, submit }) {
    await requireTab(tab);
    const before = await agentTabs();
    await inPage(tab, "focus", ref);
    if (text) await cdp(tab, "Input.insertText", { text });
    else await press(tab, parseKey("Backspace"));
    if (submit) await press(tab, parseKey("Enter"));
    return after(tab, before);
  },
  async key({ tab, key }) {
    await requireTab(tab);
    const before = await agentTabs();
    await press(tab, parseKey(key));
    return after(tab, before);
  },
  async wait({ tab, text, ms }) {
    await requireTab(tab);
    if (!text) {
      await new Promise((r) => setTimeout(r, Math.min(Math.max(Number(ms) || 1000, 0), 15_000)));
      return snapshot(tab);
    }
    const until = Date.now() + 15_000;
    while (!(await inPage(tab, "hasText", text))) {
      if (Date.now() > until) throw new ControlError(`"${text}" didn't show within 15 seconds.`);
      await new Promise((r) => setTimeout(r, 400));
    }
    return snapshot(tab);
  },
  async select({ tab, ref, value }) {
    await requireTab(tab);
    await inPage(tab, "choose", ref, value);
    await settle(tab);
    return snapshot(tab);
  },
  async scroll({ tab, direction, ref }) {
    await requireTab(tab);
    await inPage(tab, "scroll", direction, ref);
    await new Promise((r) => setTimeout(r, 300));
    return snapshot(tab);
  },
  async back({ tab }) {
    await requireTab(tab);
    await chrome.tabs.goBack(tab).catch(() => {
      throw new ControlError("There is no page to go back to.");
    });
    await settle(tab);
    return snapshot(tab);
  },
  async capture({ tab }) {
    const found = await requireTab(tab);
    const shot = await Promise.race([
      cdp(tab, "Page.captureScreenshot", { format: "png" }),
      new Promise((_, reject) => setTimeout(() => reject(new ControlError("Chrome took too long to draw the tab (its window may be hidden).")), 15_000)),
    ]);
    const viewport = await inPage(tab, "viewport");
    return { png: await cssPixels(tab, shot.data), ...viewport, title: found.title ?? "", url: found.url ?? "" };
  },
  async close({ tab }) {
    await requireTab(tab);
    attached.delete(tab);
    await chrome.tabs.remove(tab);
    await setAgentTabs((await agentTabs()).filter((id) => id !== tab));
    return { ok: true };
  },
};

/** One command from the harness: what to answer. */
export async function runCommand(msg) {
  const { stopped } = await chrome.storage.local.get("stopped");
  if (stopped) return { ok: false, code: "stopped", error: "The person pressed Stop in Roostr Ext." };
  const op = OPS[msg.op];
  if (!op) return { ok: false, error: `Roostr Ext ${chrome.runtime.getManifest().version} can't "${msg.op}" - reload it in chrome://extensions.` };
  await chrome.storage.session.set({ controller: { id: msg.agent?.id ?? "", name: msg.agent?.name || "an agent", at: Date.now() } });
  try {
    return { ok: true, value: await op(msg.args ?? {}) };
  } catch (err) {
    return { ok: false, error: String(err?.message ?? err), code: err?.code ?? "" };
  }
}

// ── The link ────────────────────────────────────────────────────

let socket = null;
let opening = false;
let failures = 0;
let retry = null;

async function setLink(link) {
  await chrome.storage.session.set({ link });
}

function reconnectLater() {
  if (retry) return;
  retry = setTimeout(() => {
    retry = null;
    void ensureLink();
  }, backoff(failures++));
}

/** Open the link to this computer's Roostr unless it is open or opening. */
export async function ensureLink() {
  if (opening || retry || (socket && socket.readyState <= WebSocket.OPEN)) return;
  opening = true;
  try {
    let answer;
    try {
      answer = await chrome.runtime.sendNativeMessage(HOST, { type: "browser" });
    } catch (err) {
      answer = { error: String(err?.message ?? err) };
    }
    if (!answer?.ticket) {
      await setLink({ connected: false, error: answer?.error ?? "no answer" });
      return reconnectLater();
    }
    if (answer.machine) await chrome.storage.local.set({ browserComputer: { machine: answer.machine, host: answer.host ?? "" } });
    const ws = new WebSocket(`ws://127.0.0.1:${answer.port}/pass/browser?ticket=${answer.ticket}`);
    socket = ws;
    let ping = null;
    ws.onopen = () => {
      failures = 0;
      ws.send(JSON.stringify({ type: "hello", version: chrome.runtime.getManifest().version }));
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify({ type: "ping" })), PING_MS);
      void setLink({ connected: true });
    };
    ws.onmessage = async (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.type === "reply") return settleRequest(msg);
      if (msg.type !== "command") return;
      const answer = await runCommand(msg);
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "result", id: msg.id, ...answer }));
    };
    ws.onclose = () => {
      clearInterval(ping);
      if (socket === ws) socket = null;
      for (const id of [...requests.keys()]) settleRequest({ id, ok: false, error: "Roostr closed the link" });
      void setLink({ connected: false, error: "Roostr closed the link" });
      reconnectLater();
    };
  } finally {
    opening = false;
  }
}

// ── The side panel's requests (sidepanel.js, through background.js) ──

const REQUEST_TIMEOUT_MS = 30_000;
const requests = new Map();

function settleRequest(msg) {
  const r = requests.get(msg.id);
  if (!r) return;
  requests.delete(msg.id);
  clearTimeout(r.timer);
  if (msg.ok) r.resolve(msg.value);
  else r.reject(new Error(msg.error || "Roostr could not do that."));
}

/** Ask this computer's Roostr over the link (pass-browser.ts): its answer, or why there is none. */
export function linkRequest(method, params = {}) {
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    void ensureLink();
    return Promise.reject(new Error("Roostr isn't connected on this computer."));
  }
  const id = crypto.randomUUID();
  const { promise, resolve, reject } = Promise.withResolvers();
  const timer = setTimeout(() => settleRequest({ id, ok: false, error: "Roostr didn't answer in time." }), REQUEST_TIMEOUT_MS);
  requests.set(id, { resolve, reject, timer });
  socket.send(JSON.stringify({ type: "request", id, method, params }));
  return promise;
}
