// Roostr in Chrome's side panel. However it is opened - the popup's Open
// Roostr, the icon's right-click menu, ⌥⇧R (app.js panelAsk) - it starts on
// the page's site: it asks which space - the space last picked for that site
// first, then the space of the person's login for it, then the one picked
// last for any site, then the rest - then opens that space's 🌐 Website
// object for the site, found or made there (harness/src/websites.ts), in the
// app's chat page (/app/chat/<id>) alone - its messages and composer, the
// app's tab strip, back button and title left out (`roostr-embed=1`, app.js
// embedded): a message that tags nobody goes to the Website's agent, else the
// space agent (harness/src/surfaces.ts websiteAgentFor), and every agent of
// the space can be @-tagged.
//
// One slim header over it: 🌐 the site, a chip naming the space (its menu
// switches the chat to another space in place), ↗ Open in Roostr (the whole
// app on the Website object - the one way to the whole app, but for a page
// that isn't a website (a new tab, chrome://), which simply opens Roostr; 💬
// goes back to the chat) and ⋯: which computer answers (a red dot on ⋯ while
// it doesn't), Change computer, Forget key, and the switch between this
// computer's Roostr and the host computer's.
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

import { appRoute, askedAgain, browserUrl, chatRoute, embedded, objectRoute, orderSpaces, pairingUrl, rememberedSpace, sessionUsable, spaceIconOf } from "./app.js";
import { RelayPipe } from "./relay.js";
import { Bridge, DEFAULT_RELAYS, HOST_TIMEOUT_MS, LOCAL_APP, addHost, appMessage, appOrigin, identity, newClientId, offersLocal, panelMode, parseKey, parseRelays, pipeFilter, remoteAppAddress, requestTags, seal, unseal } from "./remote.js";

const APP = LOCAL_APP;
let frame = document.getElementById("app");
const message = document.getElementById("message");
const header = document.getElementById("header");
const menu = document.getElementById("menu");
const windowId = (await chrome.windows.getCurrent()).id;
/** The tab this panel is open in (the panel is per tab): its site is what the chat is about. */
const tabId = (await chrome.tabs.getCurrent().catch(() => undefined))?.id;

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

/** A space's icon beside its name: its picture, emoji or first letter. */
function spaceIcon(space) {
  const icon = spaceIconOf(space);
  if (icon.image) return el("img", { className: "space-icon", src: icon.image, alt: "" });
  return el("span", { className: icon.letter ? "space-icon letter" : "space-icon", textContent: icon.text });
}

/** The panel's own words instead of Roostr: the app's frame hidden, the header kept. */
function say(...children) {
  closeMenu();
  frame.hidden = true;
  message.replaceChildren(...children);
}

function show(title, text, command = "") {
  const copy = command ? el("button", { textContent: "Copy", onclick: () => navigator.clipboard.writeText(command) }) : "";
  say(el("strong", { textContent: title }), text, command ? el("code", { textContent: command }) : "", copy);
}

/**
 * Roostr in a new frame at `src`: a fresh document each time, so the app reads its address again
 * (`#roostr-pair=`, `#roostr-bridge=1`, `roostr-embed=1`) and an old document's messages never
 * reach a new bridge.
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

/** This Chrome's computer, from the live link or the identity its native ticket cached earlier. */
async function computerIdentity() {
  const { browserComputer = null } = await chrome.storage.local.get("browserComputer");
  const live = await request("computer").catch(() => null);
  if (live?.machine) await chrome.storage.local.set({ browserComputer: live });
  return live ?? browserComputer;
}

/** The page the panel is on: its window's active tab, with the id the browser tool can adopt. */
async function pageTab() {
  const tab = await chrome.tabs.getCurrent().catch(() => undefined);
  if (tab?.url) return tab;
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  return active;
}

let opened = false;
/** Roostr once it can be reached: `ask(method, params)` its panel requests, `frame(address)` the app at a route's address. */
let roostr = null;
/** The Open Roostr this window's panel last followed (app.js panelAsk); null: none yet. */
let asked = null;

// ── The header ───────────────────────────────────────────────────────────

/**
 * What the header names: the page's site and the spaces it can be kept in, once Roostr looked it
 * up ({ url, site, spaces, suggested }), with the space and Website object once opened (`space`,
 * `objectId`) and whether the chat or the whole app shows (`chat`). Null: no site (looking it up,
 * or a page that isn't a website).
 */
let place = null;
/** Who answers the panel: `name` ("Mac mini", "this computer"), `local` for this computer's Roostr, `trouble` while it doesn't answer. */
let link = null;
/** The ⋯ button while the header shows: its red dot follows `link.trouble`. */
let more = null;

function iconButton(glyph, label, onclick) {
  return el("button", { className: "icon", textContent: glyph, title: label, ariaLabel: label, onclick });
}

/** The header for `place` and `link`: shown while the panel has a Roostr to talk to. */
function showHeader() {
  closeMenu();
  const items = [];
  if (place?.site) {
    items.push(el("span", { className: "site", textContent: `🌐 ${place.site}`, title: place.site }));
    if (place.space) {
      items.push(
        el(
          "button",
          { className: "chip", title: `${place.site}'s chat is in ${place.space.name}. Change space`, onclick: (event) => toggleMenu(event, spaceMenu) },
          spaceIcon(place.space),
          el("span", { className: "name", textContent: place.space.name }),
          el("span", { className: "caret", textContent: "▾" }),
        ),
      );
    }
  } else {
    items.push(el("span", { className: "site", textContent: "Roostr" }));
  }
  items.push(el("span", { className: "grow" }));
  if (place?.objectId) {
    items.push(place.chat ? iconButton("↗", "Open in Roostr", () => openWhole()) : iconButton("💬", `Back to ${place.site}'s chat`, () => openChat()));
  }
  more = iconButton("⋯", "Connection", (event) => toggleMenu(event, linkMenu));
  items.push(more);
  header.replaceChildren(...items);
  header.hidden = false;
  showTrouble();
}

/** The red dot on ⋯ while the computer isn't answering. */
function showTrouble() {
  more?.classList.toggle("warn", !!link?.trouble);
  if (!menu.hidden && menu.dataset.kind === "link") menu.replaceChildren(...linkMenu());
}

/** The space chip's menu: the site's spaces, the shown one ticked; picking one switches the chat there. */
function spaceMenu() {
  return orderSpaces(place.spaces, { forSite: place.space.id }).map((s) =>
    el(
      "button",
      { className: s.id === place.space.id ? "item current" : "item", onclick: () => void switchSpace(s) },
      spaceIcon(s),
      el("span", { className: "name", textContent: s.name }),
      s.id === place.space.id ? el("span", { className: "tick", textContent: "✓" }) : s.website ? "" : el("span", { className: "hint", textContent: "new" }),
    ),
  );
}

/** ⋯'s menu: who answers (green, or red while it doesn't), Change computer, Forget key, the other Roostr. */
function linkMenu() {
  const items = [
    el(
      "div",
      { className: "item status" },
      el("span", { className: link.trouble ? "dot bad" : "dot ok" }),
      el("span", { className: "name", textContent: link.local ? "Roostr on this computer" : link.trouble || `Connected to ${link.name}` }),
    ),
  ];
  items.push(el("hr"));
  if (link.local) {
    items.push(el("button", { className: "item", textContent: "Use my host computer", onclick: () => void useRoostrHere(false) }));
  } else {
    items.push(
      el("button", { className: "item", textContent: "Change computer", onclick: () => void chrome.storage.local.remove("remoteHost").then(pickHost) }),
      el("button", { className: "item", textContent: "Forget key", onclick: () => void forgetKey() }),
    );
    if (localOffered) items.push(el("button", { className: "item", textContent: "Use Roostr on this computer", title: "This computer's own Roostr instead of your host computer's", onclick: () => void useRoostrHere(true) }));
  }
  return items;
}

/** Opens `build`'s menu under the button pressed, or closes it when it is already open there. */
function toggleMenu(event, build) {
  const anchor = event.currentTarget;
  const kind = build === linkMenu ? "link" : "space";
  if (!menu.hidden && menu.dataset.kind === kind) return closeMenu();
  event.stopPropagation();
  menu.dataset.kind = kind;
  menu.replaceChildren(...build());
  const box = anchor.getBoundingClientRect();
  menu.style.top = `${box.bottom + 4}px`;
  if (kind === "link") {
    menu.style.left = "";
    menu.style.right = `${document.documentElement.clientWidth - box.right}px`;
  } else {
    menu.style.right = "";
    menu.style.left = `${box.left}px`;
  }
  menu.hidden = false;
}

function closeMenu() {
  menu.hidden = true;
  menu.replaceChildren();
}

// A click elsewhere - in the panel, or in Roostr's frame (the panel loses focus) - or Escape closes a menu.
document.addEventListener("click", (event) => {
  if (!menu.hidden && !menu.contains(event.target)) closeMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeMenu();
});
window.addEventListener("blur", closeMenu);

// ── The site's chat ──────────────────────────────────────────────────────

/** The page's site in Roostr: which space, then its Website object's chat; a page that isn't a website opens Roostr. */
async function go() {
  const tab = await pageTab();
  const url = tab?.url ?? "";
  place = null;
  showHeader();
  say("Finding this site in Roostr…");
  let found;
  try {
    found = await roostr.ask("website", { url });
  } catch (err) {
    return trouble("Roostr couldn't look this site up", err);
  }
  if (!found?.site) return roostr.frame(roostr.address(""));
  place = { url, tabId: tab?.id, site: found.site, spaces: found.spaces ?? [], suggested: found.suggested };
  showHeader();
  if (place.spaces.length === 0) {
    return say(el("strong", { textContent: "No space for this site" }), "None of your spaces is yours to keep this site's chat in.", el("div", { className: "spaces" }, el("button", { textContent: "Open Roostr", onclick: () => roostr.frame(roostr.address("")) })));
  }
  // Once this site has a space, open its chat at once. The chip switches it later; the picker is
  // only for a first choice (or a remembered space that no longer exists).
  const { siteSpaces = {} } = await chrome.storage.local.get("siteSpaces");
  const remembered = rememberedSpace(place.spaces, siteSpaces[place.site]);
  if (remembered) {
    try {
      return await openIn(remembered);
    } catch (err) {
      return trouble(`Roostr couldn't open the chat in ${remembered.name}`, err);
    }
  }
  await pickSpace();
}

/** First choice for this site; afterwards `go` opens its remembered chat directly. */
async function pickSpace() {
  const { site, spaces, suggested } = place;
  const { websiteSpace = "", siteSpaces = {} } = await chrome.storage.local.get(["websiteSpace", "siteSpaces"]);
  const status = el("p");
  const choose = async (space) => {
    status.textContent = space.website ? `Opening the chat in ${space.name}…` : `Making ${site} in ${space.name}…`;
    try {
      await openIn(space);
    } catch (err) {
      status.textContent = String(err?.message ?? err);
    }
  };
  say(
    el("strong", { textContent: "Which space should this chat be in?" }),
    el(
      "div",
      { className: "spaces" },
      ...orderSpaces(spaces, { forSite: siteSpaces[site], suggested, lastPicked: websiteSpace }).map((s) =>
        el(
          "button",
          { title: s.website ? `${site}'s Website object in ${s.name}` : `Makes ${site}'s Website object in ${s.name}`, onclick: () => void choose(s) },
          spaceIcon(s),
          el("span", { className: "name", textContent: s.name }),
          s.website ? "" : el("span", { className: "hint", textContent: "new" }),
        ),
      ),
    ),
    status,
  );
  // The first space is the one to pick: Enter picks it.
  message.querySelector(".spaces button")?.focus();
}

/** The site's Website object in `space` - found, or made there - in its chat; kept as the site's space. */
async function openIn(space) {
  const website = await roostr.ask("website_open", { url: place.url, space: space.id });
  const { siteSpaces = {} } = await chrome.storage.local.get("siteSpaces");
  await chrome.storage.local.set({ websiteSpace: space.id, siteSpaces: { ...siteSpaces, [place.site]: space.id } });
  place = { ...place, space, objectId: website.id };
  openChat();
}

/** The space chip's menu picked another space: the chat there, in place. */
async function switchSpace(space) {
  closeMenu();
  if (space.id === place.space?.id) return;
  try {
    await openIn(space);
  } catch (err) {
    trouble(`Roostr couldn't open the chat in ${space.name}`, err);
  }
}

/** The Website object's chat alone, under the header. */
function openChat() {
  place = { ...place, chat: true };
  roostr.frame(embedded(roostr.address(chatRoute(place.objectId))));
  showHeader();
}

/** "Open in Roostr": the whole app on the Website object; 💬 comes back. */
function openWhole() {
  place = { ...place, chat: false };
  roostr.frame(roostr.address(objectRoute(place.objectId)));
  showHeader();
}

/** Something went wrong on the way to the chat: what, with Try again. */
function trouble(title, err) {
  say(el("strong", { textContent: title }), String(err?.message ?? err), el("div", { className: "spaces" }, el("button", { textContent: "Try again", onclick: () => void go() })));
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

/** Roostr on this computer, as the person chose: signed in through Roostr Ext's link; ⋯ has the way back. */
async function local() {
  link = { name: "this computer", local: true, trouble: "" };
  place = null;
  showHeader();
  let pairing;
  try {
    // The session opens the app; the identity tells its agents which Chrome this chat is from.
    [pairing, browser] = await Promise.all([session(), computerIdentity()]);
  } catch (err) {
    return show("Roostr isn't connected on this computer", `${err.message ?? err} It connects by itself once Roostr runs here.`);
  }
  opened = true;
  roostr = {
    ask: request,
    address: (route) => browserUrl(pairingUrl(appRoute(APP, route), pairing), browser, place?.url, place?.tabId),
    frame: (address) => frameAt(address),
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
/** This Chrome's computer ({machine, host}) when its own Roostr answers; chats carry it for browser tools. */
let browser = null;
/** Who gets `here` answers while the panel lists the account's computers. */
let onHere = null;

window.addEventListener("message", (event) => {
  const msg = bridge && appMessage(event, frame.contentWindow);
  if (msg) bridge.fromApp(msg);
});

async function remote() {
  const stored = await chrome.storage.local.get(["remoteKey", "remoteRelays", "remoteHost", "remoteClientId"]);
  if (!stored.remoteKey) return setup(stored.remoteRelays);
  // Remote Roostr answers the chat, but browser work still belongs in this computer's Chrome.
  browser = await computerIdentity();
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
  link = null;
  place = null;
  closeMenu();
  frame.hidden = true;
  frame.src = "about:blank";
  header.hidden = true;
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
      el("button", { type: "submit", className: "primary", textContent: "Connect" }),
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
      el("button", { textContent: "Ask again", onclick: pickHost }),
    );
  }, HOST_TIMEOUT_MS);
  onHere = (msg) => {
    const before = hosts.length;
    hosts = addHost(hosts, msg);
    if (hosts.length === before) return;
    status.textContent = "Which computer should this panel use?";
    list.replaceChildren(...hosts.map((h) => el("button", { onclick: () => void choose(h) }, el("span", { className: "space-icon", textContent: "🖥" }), el("span", { className: "name", textContent: h.host }))));
  };
  message.replaceChildren(el("strong", { textContent: "Your computers" }), status, list, el("div", { className: "links" }, el("button", { textContent: "Forget key", className: "plain", onclick: () => void forgetKey() }), localSwitch()));
  send({ type: "who" });
}

/** A new link to `host` (the old one's waits end); ⋯ names it and goes red while it doesn't answer. */
function linkTo(host) {
  bridge?.close();
  const origin = appOrigin(remoteAddress);
  link = { name: host.host, local: false, trouble: "" };
  showTrouble();
  bridge = new Bridge({
    host,
    send,
    post: (msg) => frame.contentWindow?.postMessage(msg, origin),
    status: (text) => {
      if (!link || link.trouble === text) return;
      link.trouble = text;
      showTrouble();
    },
  });
}

/** `host` answers this panel: Roostr in bridge mode, its requests - and the panel's own - answered there. */
function hostReady(host) {
  linkTo(host);
  roostr = {
    ask: (method, params) => bridge.ask(method, params),
    address: (route) => browserUrl(appRoute(remoteAddress, route), browser, place?.url, place?.tabId),
    frame: (address) => {
      linkTo(host);
      frameAt(address);
    },
  };
  void go();
}

// Open Roostr again for this window (the popup, the icon's menu, ⌥⇧R): the panel starts over on
// the page's site; and - in local mode - the link coming up (Roostr started, Chrome woke).
chrome.storage.onChanged.addListener((change, area) => {
  if (area !== "session") return;
  if (change.link?.newValue?.connected) void open();
  const next = change.panelAsk?.newValue;
  if (askedAgain(next, windowId, tabId ?? 0, asked)) {
    asked = next;
    if (roostr) void go();
  }
});

// The Open Roostr that opened the panel is followed by its first go().
const { panelAsk } = await chrome.storage.session.get("panelAsk");
if (askedAgain(panelAsk, windowId, tabId ?? 0, asked)) asked = panelAsk;
void open();
