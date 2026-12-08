// Roostr in Chrome's side panel: this computer's own web app
// (http://127.0.0.1:5190/app, served by `bun run service install --web`), in
// full. It opens signed in: Roostr mints a session for the app's origin
// through Roostr Ext's link (harness/src/pass-browser.ts appPairing), kept
// here until it nears its end, and the panel hands it to the app in the
// address's fragment (`#roostr-pair=`), which the app stores and clears.

import { pairingUrl, sessionUsable } from "./app.js";

const APP = "http://127.0.0.1:5190/app";
const frame = document.getElementById("app");
const message = document.getElementById("message");

let port = null;
let nextId = 0;
const waiting = new Map();

function request(method, params = {}) {
  if (!port) {
    port = chrome.runtime.connect({ name: "roostr" });
    port.onMessage.addListener((msg) => {
      const w = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (w) msg.ok ? w.resolve(msg.value) : w.reject(new Error(msg.error));
    });
    port.onDisconnect.addListener(() => {
      port = null;
      for (const w of waiting.values()) w.reject(new Error("Roostr Ext restarted."));
      waiting.clear();
    });
  }
  const id = String(++nextId);
  const { promise, resolve, reject } = Promise.withResolvers();
  waiting.set(id, { resolve, reject });
  port.postMessage({ id, method, params });
  return promise;
}

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, attrs);
  node.append(...children);
  return node;
}

function show(title, text, command = "") {
  frame.hidden = true;
  const copy = command ? el("button", { textContent: "Copy", onclick: () => navigator.clipboard.writeText(command) }) : "";
  message.replaceChildren(el("strong", { textContent: title }), text, command ? el("code", { textContent: command }) : "", copy);
}

async function served() {
  try {
    return (await fetch(APP, { method: "HEAD", cache: "no-store" })).ok;
  } catch {
    return false;
  }
}

/** A session for the app: the kept one while it has an hour left, else a new one from Roostr. */
async function session() {
  const { appSession } = await chrome.storage.local.get("appSession");
  if (sessionUsable(appSession)) return appSession;
  const { session: fresh } = await request("app");
  await chrome.storage.local.set({ appSession: fresh });
  return fresh;
}

let opened = false;

async function open() {
  if (opened) return;
  if (!(await served())) {
    return show("Turn on Roostr's web app on this computer", "Run this in the Roostr folder, then open this panel again:", "cd harness && bun run service install --web <path to the website repo>");
  }
  let pairing;
  try {
    pairing = await session();
  } catch (err) {
    return show("Roostr isn't connected on this computer", `${err.message ?? err} It connects by itself once Roostr runs here.`);
  }
  opened = true;
  message.replaceChildren();
  frame.hidden = false;
  frame.src = pairingUrl(APP, pairing);
}

// The link came up (Roostr started, Chrome woke): try again.
chrome.storage.onChanged.addListener((change, area) => {
  if (area === "session" && change.link?.newValue?.connected) void open();
});

void open();
