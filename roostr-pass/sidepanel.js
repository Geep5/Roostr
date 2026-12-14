// Roostr in Chrome's side panel, in the view the popup (or the icon's menu,
// ⌥⇧R) asked this window for (app.js panelAsk, panelView):
//
// - Chat about this site, the main view: on a web page it first asks which
//   space - the space of the person's login for that site first, then the one
//   picked last, then the rest - then opens that space's 🌐 Website object for
//   the site, found or made there (harness/src/websites.ts), in the app's chat
//   page (/app/chat/<id>): a message that tags nobody goes to the space agent
//   (harness/src/surfaces.ts websiteAgentFor) and every agent of the space can
//   be @-tagged. The bar above it changes the space, or opens the object in
//   the whole app (Open in Roostr). A page that isn't a website opens Roostr.
// - Open Roostr: the whole web app, as it opens.
//
// Remote mode, the default (remote.js): the person's host computer - the one
// serving their agents - over their relay. The panel asks for the account key
// once, finds the account's computers there, frames https://roostr.space/app
// in bridge mode and carries the app's requests - and its own ("website",
// "website_open") - to the chosen computer and its answers back. Nothing in
// it asks this computer's Roostr.
//
// Local mode, only when the person chose it ("Use Roostr on this computer",
// offered while this computer's web app answers at 127.0.0.1:5190, kept as
// `useLocalRoostr`; "Use my host computer" goes back): this computer's own web
// app, served by `bun run service install --web`. It opens signed in: Roostr
// mints a session for the app's origin through Roostr Ext's link
// (harness/src/pass-browser.ts appPairing), kept here until it nears its end,
// and the panel hands it to the app in the address's fragment
// (`#roostr-pair=`), which the app stores and clears. The panel's own requests
// go over the same link. The popup's logins follow the same choice (pass.js
// passMode).

import { appRoute, chatRoute, objectRoute, orderSpaces, pairingUrl, panelView, sessionUsable } from "./app.js";
import { RelayPipe } from "./relay.js";
import { Bridge, DEFAULT_RELAYS, HOST_TIMEOUT_MS, LOCAL_APP, addHost, appMessage, appOrigin, identity, newClientId, offersLocal, panelMode, parseKey, parseRelays, pipeFilter, remoteAppAddress, requestTags, seal, unseal } from "./remote.js";

const APP = LOCAL_APP;
let frame = document.getElementById("app");
const message = document.getElementById("message");
const chatbar = document.getElementById("chatbar");
const bar = document.getElementById("bar");
const windowId = (await chrome.windows.getCurrent()).id;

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

/** The panel's own words instead of Roostr: the app's frame and the chat bar hidden. */
function say(...children) {
  frame.hidden = true;
  chatbar.hidden = true;
  message.replaceChildren(...children);
}

function show(title, text, command = "") {
  const copy = command ? el("button", { textContent: "Copy", onclick: () => navigator.clipboard.writeText(command) }) : "";
  say(el("strong", { textContent: title }), text, command ? el("code", { textContent: command }) : "", copy);
}

/**
 * Roostr in a new frame at `src`: a fresh document each time, so the app reads its address again
 * (`#roostr-pair=`, `#roostr-bridge=1`) and an old document's messages never reach a new bridge.
 */
function frameAt(src) {
  const fresh = frame.cloneNode(false);
  fresh.hidden = false;
  fresh.src = src;
  frame.replaceWith(fresh);
  frame = fresh;
  message.replaceChildren();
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

/** The page the panel is on: its window's active tab. */
async function pageUrl() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab?.url ?? "";
}

let opened = false;
/** Roostr once it can be reached: `ask(method, params)` its panel requests, `frame(route)` the app at a route ("" as it opens). */
let roostr = null;
/** What was last asked of this window's panel (app.js panelAsk); null: nothing yet, the chat. */
let asked = null;

/** The view asked for, in Roostr. */
async function go() {
  if (panelView(asked, windowId) === "app") return roostr.frame("");
  await chatAbout(await pageUrl());
}

/** Chat about the site at `url`: which space first; a page that isn't a website opens Roostr. */
async function chatAbout(url) {
  say("Finding this site in Roostr…");
  let found;
  try {
    found = await roostr.ask("website", { url });
  } catch (err) {
    return trouble("Roostr couldn't look this site up", err);
  }
  if (!found?.site) return roostr.frame("");
  const spaces = found.spaces ?? [];
  if (spaces.length === 0) {
    return say(el("strong", { textContent: `🌐 ${found.site}` }), "None of your spaces is yours to keep this site's chat in.", el("div", { className: "spaces" }, el("button", { textContent: "Open Roostr", onclick: () => roostr.frame("") })));
  }
  await pickSpace(url, found.site, spaces, found.suggested);
}

/** Which space the site's chat is in: its Website object there is opened, or made there. */
async function pickSpace(url, site, spaces, suggested) {
  const { websiteSpace = "" } = await chrome.storage.local.get("websiteSpace");
  const status = el("p");
  const choose = async (space) => {
    status.textContent = space.website ? `Opening ${site}'s chat in ${space.name}…` : `Making ${site} in ${space.name}…`;
    try {
      const website = await roostr.ask("website_open", { url, space: space.id });
      await chrome.storage.local.set({ websiteSpace: space.id });
      showChat(url, site, space, website.id);
    } catch (err) {
      status.textContent = String(err?.message ?? err);
    }
  };
  say(
    el("strong", { textContent: `🌐 ${site}` }),
    "Which space should this chat be in?",
    el(
      "div",
      { className: "spaces" },
      ...orderSpaces(spaces, suggested, websiteSpace).map((s, i) =>
        el("button", { className: i === 0 ? "" : "secondary", title: s.website ? `${site}'s Website object in ${s.name}` : `Makes ${site}'s Website object in ${s.name}`, onclick: () => void choose(s) }, s.name, s.website ? "" : el("span", { className: "hint", textContent: " · new" })),
      ),
    ),
    status,
    el("button", { textContent: "Just open Roostr", className: "plain", onclick: () => roostr.frame("") }),
  );
}

/** The Website object's chat, under a bar naming the site and space, with Change space and Open in Roostr. */
function showChat(url, site, space, objectId) {
  roostr.frame(chatRoute(objectId));
  chatbar.replaceChildren(
    el("span", { className: "where", textContent: `🌐 ${site} · ${space.name}`, title: `${site}'s chat in ${space.name}` }),
    el("button", { textContent: "Change space", className: "plain", onclick: () => void chatAbout(url) }),
    el("button", { textContent: "Open in Roostr", className: "secondary", title: "This Website object in the whole Roostr app", onclick: () => roostr.frame(objectRoute(objectId)) }),
  );
  chatbar.hidden = false;
}

/** Something went wrong on the way to the chat: what, with Try again and Just open Roostr. */
function trouble(title, err) {
  say(
    el("strong", { textContent: title }),
    String(err?.message ?? err),
    el("div", { className: "spaces" }, el("button", { textContent: "Try again", onclick: () => void go() }), el("button", { textContent: "Just open Roostr", className: "secondary", onclick: () => roostr.frame("") })),
  );
}

/** Which Roostr the panel shows from now on (remote.js panelMode): kept, and the panel starts again with it. */
async function useRoostrHere(local) {
  await chrome.storage.local.set({ useLocalRoostr: local });
  location.reload();
}

/** "Use Roostr on this computer", while this computer's web app answers. */
const localSwitch = () => (localOffered ? el("button", { textContent: "Use Roostr on this computer", className: "plain", title: "This computer's own Roostr instead of your host computer's", onclick: () => void useRoostrHere(true) }) : "");

/** Whether this computer's web app answered when the panel opened (remote mode then offers it). */
let localOffered = false;
let opening = false;

async function open() {
  if (opened || opening) return;
  opening = true;
  try {
    const [localAnswers, { remoteApp = "", useLocalRoostr = false }] = await Promise.all([served(), chrome.storage.local.get(["remoteApp", "useLocalRoostr"])]);
    if (panelMode({ localAnswers, useLocal: useLocalRoostr, remoteApp }) === "remote") {
      opened = true;
      localOffered = offersLocal({ localAnswers, remoteApp });
      remoteAddress = remoteAppAddress(remoteApp);
      return await remote();
    }
    await local();
  } finally {
    opening = false;
  }
}

/** Roostr on this computer, as the person chose: signed in through Roostr Ext's link, under a line with the way back. */
async function local() {
  bar.replaceChildren(el("span", { textContent: "💻 Roostr on this computer" }), el("span", { className: "status" }), el("button", { textContent: "Use my host computer", className: "plain", onclick: () => void useRoostrHere(false) }));
  bar.hidden = false;
  let pairing;
  try {
    pairing = await session();
  } catch (err) {
    return show("Roostr isn't connected on this computer", `${err.message ?? err} It connects by itself once Roostr runs here.`);
  }
  opened = true;
  roostr = {
    ask: request,
    frame: (route) => {
      chatbar.hidden = true;
      frameAt(pairingUrl(appRoute(APP, route), pairing));
    },
  };
  await go();
}

// ── Remote mode ──────────────────────────────────────────────────────────

const SETUP_COMMAND = "cd harness && bun run service install --web <path to the website repo>";

/** The address remote mode frames (remote.js remoteAppAddress), set when the panel opens in remote mode. */
let remoteAddress = "";
/** The pipe to the account's computers while the panel has the key: { id, clientId, pipe }. */
let pipe = null;
/** The chosen computer's link: the app's daemon while Roostr is framed, and the panel's own requests. */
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
  if (stored.remoteHost?.machine) return hostReady(stored.remoteHost);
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
  roostr = null;
  onHere = null;
  frame.hidden = true;
  frame.src = "about:blank";
  chatbar.hidden = true;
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
    "Roostr Ext shows Roostr from your host computer - the one serving your agents - through your relay. Paste your account's private key to reach it. Whoever holds the key is your account: paste it only into your own Chrome.",
    el(
      "form",
      { onsubmit: (event) => void submit(event) },
      el("label", {}, "Private key", key),
      el("small", { textContent: "On your Roostr computer: ./glon-odin key-export, or the app's Settings → Reveal private key." }),
      el("label", {}, "Relays", relayList),
      el("button", { type: "submit", textContent: "Connect" }),
    ),
    status,
    ...(localOffered
      ? [el("small", { textContent: "Or this computer's own Roostr (its web app is on):" }), localSwitch()]
      : [el("small", { textContent: "This computer runs Roostr itself? Turn on its web app, then open this panel again to use it:" }), el("code", { textContent: SETUP_COMMAND })]),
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
    hostReady(host);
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
  message.replaceChildren(el("strong", { textContent: "Your computers" }), status, list, el("button", { textContent: "Forget key", className: "plain", onclick: () => void forgetKey() }), localSwitch());
  send({ type: "who" });
}

/** A new link to `host` (the old one's waits end), under the line naming it. */
function linkTo(host) {
  bridge?.close();
  const origin = appOrigin(remoteAddress);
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
    localSwitch(),
  );
  bar.hidden = false;
}

/** `host` answers this panel: Roostr in bridge mode, its requests - and the panel's own - answered there. */
function hostReady(host) {
  linkTo(host);
  roostr = {
    ask: (method, params) => bridge.ask(method, params),
    frame: (route) => {
      chatbar.hidden = true;
      linkTo(host);
      frameAt(appRoute(remoteAddress, route));
    },
  };
  void go();
}

// A new ask for this window (the popup's Chat about this site or Open Roostr, the icon's menu,
// ⌥⇧R), and - in local mode - the link coming up (Roostr started, Chrome woke): the panel follows.
chrome.storage.onChanged.addListener((change, area) => {
  if (area !== "session") return;
  if (change.link?.newValue?.connected) void open();
  const next = change.panelAsk?.newValue;
  if (next?.windowId === windowId && next.at !== asked?.at) {
    asked = next;
    if (roostr) void go();
  }
});

const { panelAsk } = await chrome.storage.session.get("panelAsk");
if (panelAsk?.windowId === windowId && panelAsk.at !== asked?.at) asked = panelAsk;
void open();
