// Roostr in Chrome's side panel: this computer's own web app
// (http://127.0.0.1:5190/app, served by `bun run service install --web`), in
// full. It opens signed in: Roostr mints a session for the app's origin
// through Roostr Ext's link (harness/src/pass-browser.ts appPairing), kept
// here until it nears its end, and the panel hands it to the app in the
// address's fragment (`#roostr-pair=`), which the app stores and clears.
//
// It opens on the page the panel was opened on: that site's Website object
// (harness/src/websites.ts), or - a site without one yet - a choice of the
// space to make it in, the space of your login for it (else the one you
// picked last) first. A page that isn't a website opens Roostr as it is.
//
// No Roostr on this computer (nothing answers at 127.0.0.1:5190): remote mode
// (remote.js). The panel asks for the account key once, finds the account's
// computers over its relay, frames https://roostr.space/app in bridge mode and
// carries the app's requests to the chosen computer and its answers back.

import { objectUrl, orderSpaces, pairingUrl, sessionUsable } from "./app.js";
import { RelayPipe } from "./relay.js";
import { Bridge, DEFAULT_RELAYS, HOST_TIMEOUT_MS, LOCAL_APP, addHost, appMessage, appOrigin, identity, newClientId, panelMode, parseKey, parseRelays, pipeFilter, remoteAppAddress, requestTags, seal, unseal } from "./remote.js";

const APP = LOCAL_APP;
const frame = document.getElementById("app");
const message = document.getElementById("message");
const bar = document.getElementById("bar");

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

/** The page the panel was opened on: its window's active tab. */
async function pageUrl() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url ?? "";
}

/** Roostr in the panel: at `objectId` when given. */
function load(pairing, objectId = "") {
  message.replaceChildren();
  frame.hidden = false;
  frame.src = pairingUrl(objectId ? objectUrl(APP, objectId) : APP, pairing);
}

/** A site without a Website object yet: which space to make it in, or just Roostr. */
async function pickSpace(pairing, url, { site, spaces, suggested }) {
  const { websiteSpace = "" } = await chrome.storage.local.get("websiteSpace");
  const ordered = orderSpaces(spaces, suggested, websiteSpace);
  const status = el("p");
  const choose = async (space) => {
    status.textContent = `Making ${site} in ${space.name}…`;
    try {
      const made = await request("website_create", { url, space: space.id });
      await chrome.storage.local.set({ websiteSpace: space.id });
      load(pairing, made.id);
    } catch (err) {
      status.textContent = String(err.message ?? err);
    }
  };
  frame.hidden = true;
  message.replaceChildren(
    el("strong", { textContent: `🌐 ${site}` }),
    "Which space should this site's Website object go in?",
    el("div", { className: "spaces" }, ...ordered.map((s, i) => el("button", { textContent: s.name, className: i === 0 ? "" : "secondary", onclick: () => void choose(s) }))),
    status,
    el("button", { textContent: "Just open Roostr", className: "plain", onclick: () => load(pairing) }),
  );
}

async function open() {
  if (opened) return;
  const { remoteApp = "" } = await chrome.storage.local.get("remoteApp");
  if (panelMode(await served(), remoteApp) === "remote") {
    opened = true;
    return remote();
  }
  let pairing;
  try {
    pairing = await session();
  } catch (err) {
    return show("Roostr isn't connected on this computer", `${err.message ?? err} It connects by itself once Roostr runs here.`);
  }
  opened = true;
  const url = await pageUrl();
  let found = null;
  try {
    found = await request("website", { url });
  } catch (err) {
    console.warn("Roostr Ext: the page's Website object:", err);
  }
  if (found?.id) return load(pairing, found.id);
  if (found?.site && found.spaces.length > 0) return pickSpace(pairing, url, found);
  load(pairing);
}

// ── Remote mode ──────────────────────────────────────────────────────────

const SETUP_COMMAND = "cd harness && bun run service install --web <path to the website repo>";

/** The pipe to the account's computers while the panel has the key: { id, clientId, pipe }. */
let pipe = null;
/** The app's daemon while Roostr is framed. */
let bridge = null;
/** Who gets `here` answers while the panel lists the account's computers. */
let onHere = null;

window.addEventListener("message", (event) => {
  const msg = bridge && appMessage(event, frame.contentWindow);
  if (msg) bridge.fromApp(msg);
});

async function remote() {
  const stored = await chrome.storage.local.get(["remoteKey", "remoteRelays", "remoteHost", "remoteClientId"]);
  if (!stored.remoteKey) return setup(stored.remoteRelays);
  let id;
  try {
    id = identity(stored.remoteKey);
  } catch {
    await chrome.storage.local.remove(["remoteKey", "remoteHost"]);
    return setup(stored.remoteRelays);
  }
  let clientId = stored.remoteClientId;
  if (!clientId) {
    clientId = newClientId();
    await chrome.storage.local.set({ remoteClientId: clientId });
  }
  connect(id, clientId, stored.remoteRelays?.length ? stored.remoteRelays : DEFAULT_RELAYS);
  if (stored.remoteHost?.machine) return frameRemote(stored.remoteHost);
  pickHost();
}

function connect(id, clientId, relays) {
  pipe?.pipe.close();
  const relayPipe = new RelayPipe(relays, () => pipeFilter(id, clientId), (event) => {
    const msg = unseal(id, clientId, event);
    if (!msg) return;
    if (msg.type === "here") onHere?.(msg);
    else bridge?.fromHost(msg);
  });
  pipe = { id, clientId, pipe: relayPipe.start() };
}

function send(msg, machine = "") {
  pipe.pipe.publish(seal(pipe.id, msg, requestTags(pipe.clientId, machine)));
}

function closeApp() {
  bridge?.close();
  bridge = null;
  onHere = null;
  frame.hidden = true;
  frame.src = "about:blank";
  bar.hidden = true;
}

/** The revoke: this Chrome forgets the key and reaches no computer until it is pasted again. */
async function forgetKey() {
  closeApp();
  pipe?.pipe.close();
  pipe = null;
  await chrome.storage.local.remove(["remoteKey", "remoteHost"]);
  const { remoteRelays } = await chrome.storage.local.get("remoteRelays");
  setup(remoteRelays);
}

function setup(relays) {
  closeApp();
  const key = el("input", { type: "password", placeholder: "nsec1…", autocomplete: "off", spellcheck: false });
  const relayList = el("textarea", { rows: 2, spellcheck: false, value: (relays?.length ? relays : DEFAULT_RELAYS).join("\n") });
  const status = el("p");
  const submit = async (event) => {
    event.preventDefault();
    let keyHex, relayUrls;
    try {
      keyHex = parseKey(key.value);
      relayUrls = parseRelays(relayList.value);
    } catch (err) {
      status.textContent = err.message;
      return;
    }
    key.value = "";
    await chrome.storage.local.set({ remoteKey: keyHex, remoteRelays: relayUrls });
    await chrome.storage.local.remove("remoteHost");
    void remote();
  };
  message.replaceChildren(
    el("strong", { textContent: "Open your Roostr from this Chrome" }),
    "No Roostr runs on this computer. Paste your account's private key to reach Roostr on your own computer through your relay. Whoever holds the key is your account: paste it only into your own Chrome.",
    el(
      "form",
      { onsubmit: (event) => void submit(event) },
      el("label", {}, "Private key", key),
      el("small", { textContent: "On your Roostr computer: ./glon-odin key-export, or the app's Settings → Reveal private key." }),
      el("label", {}, "Relays", relayList),
      el("button", { type: "submit", textContent: "Connect" }),
    ),
    status,
    el("small", { textContent: "Roostr runs on this computer? Turn on its web app, then open this panel again:" }),
    el("code", { textContent: SETUP_COMMAND }),
  );
}

/** Asks the account's computers who is there and lets the person pick one (the first to answer leads). */
function pickHost() {
  closeApp();
  let hosts = [];
  const list = el("div", { className: "spaces" });
  const status = el("p", { textContent: "Looking for your computers…" });
  const choose = async (host) => {
    clearTimeout(timer);
    await chrome.storage.local.set({ remoteHost: host });
    void frameRemote(host);
  };
  const timer = setTimeout(() => {
    if (hosts.length > 0) return;
    status.replaceChildren(
      `No computer answered in ${HOST_TIMEOUT_MS / 1000} s. Roostr must be running on it, up to date, on the same relays.`,
      el("br"),
      el("button", { textContent: "Ask again", className: "secondary", onclick: pickHost }),
    );
  }, HOST_TIMEOUT_MS);
  onHere = (msg) => {
    const before = hosts.length;
    hosts = addHost(hosts, msg);
    if (hosts.length === before) return;
    status.textContent = "Which computer should this panel use?";
    list.replaceChildren(...hosts.map((h, i) => el("button", { textContent: `🖥 ${h.host}`, className: i === 0 ? "" : "secondary", onclick: () => void choose(h) })));
  };
  message.replaceChildren(el("strong", { textContent: "Your computers" }), status, list, el("button", { textContent: "Forget key", className: "plain", onclick: () => void forgetKey() }));
  send({ type: "who" });
}

/** Roostr in bridge mode, its requests answered by `host`. */
async function frameRemote(host) {
  closeApp();
  const { remoteApp = "" } = await chrome.storage.local.get("remoteApp");
  const address = remoteAppAddress(remoteApp);
  const origin = appOrigin(address);
  const line = el("span", { className: "status" });
  bridge = new Bridge({
    host,
    send,
    post: (msg) => frame.contentWindow?.postMessage(msg, origin),
    status: (text) => {
      line.textContent = text;
    },
  });
  bar.replaceChildren(
    el("span", { textContent: `🖥 ${host.host}` }),
    line,
    el("button", { textContent: "Change computer", className: "plain", onclick: () => void chrome.storage.local.remove("remoteHost").then(pickHost) }),
    el("button", { textContent: "Forget key", className: "plain", onclick: () => void forgetKey() }),
  );
  bar.hidden = false;
  message.replaceChildren();
  frame.hidden = false;
  frame.src = address;
}

// The link came up (Roostr started, Chrome woke): try again.
chrome.storage.onChanged.addListener((change, area) => {
  if (area === "session" && change.link?.newValue?.connected) void open();
});

void open();
