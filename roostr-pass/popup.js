import { controlLine } from "./control.js";
import { board, boardSummary, connectionNotice, loginStatus, turnedDownNote } from "./attention.js";
import { panelAsk } from "./app.js";

// The popup, the toolbar icon's click: a board of every browser login Roostr
// Ext handles - Connected ✅, Checking ⏳, or Sign in / Switch (its login page:
// its site's open tab, else a new one) - the ones waiting on the person first,
// the one waiting longest first, then the rest by name; an agent's control of
// this Chrome with Stop (or Resume); what is missing while Roostr can't be
// reached (the account key for the host computer, or - once the person chose
// Roostr on this computer - the native host's one-time setup), with the switch
// between the two; and the side panel's two ways in: Chat about this site (the
// page's Website object's chat, after asking which space) and Open Roostr (the
// whole app).

const out = document.getElementById("out");
const summary = document.getElementById("summary");

// The side panel, in this window, showing what was asked (app.js panelAsk). The window is known
// before the click: Chrome opens a side panel only straight from the person's click, so nothing is
// awaited before the open.
const windowId = (await chrome.windows.getCurrent()).id;
const openPanel = (view) => {
  void chrome.storage.session.set({ panelAsk: panelAsk(windowId, view) });
  void chrome.sidePanel.open({ windowId }).then(() => window.close());
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node[key] = value;
  for (const child of children) if (child !== null) node.append(child);
  return node;
}

const site = (login) => login.host.replace(/^www\./, "");
/** Its login page, through the service worker (which reuses the site's open tab); the popup closes. */
const goTo = (login) => chrome.runtime.sendMessage({ type: "login", id: login.id }).then(() => window.close());

/** The line under a login waiting on the person: what it needs. */
const NOTES = {
  sign_in: (login) => `Signed out - sign in to ${site(login)} here.`,
  other_account: (login) => `Chrome is signed in to a different ${site(login)} account${login.account ? ` - sign in as ${login.account}` : ""}.`,
};

/** The site's icon as Chrome keeps it (`favicon` permission: Chrome's cache, no network). */
function tile(login) {
  const url = new URL(chrome.runtime.getURL("/_favicon/"));
  url.searchParams.set("pageUrl", login.loginUrl);
  url.searchParams.set("size", "32");
  return el("div", { className: "tile" }, el("img", { src: url.href, alt: "" }));
}

function row(login) {
  const status = loginStatus(login);
  const needs = !!status.button;
  const side = needs
    ? el("button", {
        textContent: status.button,
        onclick: (event) => {
          event.stopPropagation();
          void goTo(login);
        },
      })
    : el("span", { className: `pill ${status.pill}`, textContent: status.text });
  const note = needs ? (login.problem ? turnedDownNote(login) : NOTES[login.state](login)) : "";
  return el(
    "div",
    needs ? { className: "login needs", title: `Open ${site(login)}'s login page`, onclick: () => void goTo(login) } : { className: "login" },
    tile(login),
    el(
      "div",
      { className: "text" },
      el("div", { className: "name", textContent: login.name, title: login.name }),
      el("div", { className: "sub", textContent: login.account || site(login) }),
      note ? el("div", { className: login.problem ? "note problem" : "note", textContent: note }) : null,
    ),
    side,
  );
}

/** The popup's buttons under a notice (attention.js connectionNotice). */
const ACTIONS = {
  // The side panel opens on its key form while this Chrome has no key (sidepanel.js setup).
  setup: () => el("button", { textContent: "Paste your key", title: "The side panel's setup: your account's private key, once", onclick: () => openPanel("app") }),
  retry: () => el("button", { textContent: "Try again", onclick: recheck }),
  local: () => el("button", { className: "quiet", textContent: "Use Roostr on this computer", title: "This computer's own Roostr instead of your host computer's", onclick: () => void useRoostrHere(true) }),
  host: () => el("button", { className: "quiet", textContent: "Use my host computer", title: "Your host computer's Roostr, over your relay", onclick: () => void useRoostrHere(false) }),
};

function notice(result) {
  const { summary: line, title, text, command, actions } = connectionNotice(result);
  summary.textContent = line;
  summary.className = "attention";
  let commandRow = null;
  if (command) {
    const install = `./glon-odin pass install ${chrome.runtime.id}`;
    const copy = el("button", { className: "quiet", textContent: "Copy" });
    copy.onclick = async () => {
      await navigator.clipboard.writeText(install);
      copy.textContent = "Copied";
    };
    commandRow = el("div", { className: "command" }, el("code", { textContent: install }), copy);
  }
  out.replaceChildren(el("div", { className: "message" }, el("div", {}, el("strong", { textContent: title }), text), commandRow, el("div", { className: "buttons" }, ...actions.map((a) => ACTIONS[a]()))));
}

async function render(result) {
  if (result.error) return notice(result);
  const { since = {} } = await chrome.storage.session.get("since");
  const logins = board(result, since);
  summary.textContent = result.via ? `${boardSummary(result)} · via ${result.via}` : boardSummary(result);
  summary.className = logins.some((l) => loginStatus(l).button) ? "attention" : "";
  out.replaceChildren(...(logins.length > 0 ? logins.map(row) : [el("div", { className: "message", textContent: "Roostr's logins show here once a space has one: a Credential with a browser sign-in." })]));
}

/** A fresh pass, shown once `shown` (what the popup showed before it) is - never under it. */
function refresh(shown = Promise.resolve()) {
  chrome.runtime.sendMessage({ type: "pass" }).then(
    (result) => shown.then(() => render(result)),
    (err) => shown.then(() => render({ error: String(err?.message ?? err), logins: [] })),
  );
}

/** "Checking…" until a fresh pass answers. */
function recheck() {
  summary.textContent = "Checking…";
  summary.className = "";
  out.replaceChildren();
  refresh();
}

/** Which Roostr the logins (and the side panel) come from, kept as `useLocalRoostr`; a pass from it follows. */
async function useRoostrHere(local) {
  await chrome.storage.local.set({ useLocalRoostr: local });
  recheck();
}

// The last pass at once, then a fresh one.
const { last } = await chrome.storage.session.get("last");
refresh(last && !last.error ? render(last) : Promise.resolve());

// Who controls this Chrome: "Controlled by <agent>" with Stop, or Stopped with Resume.
const control = document.getElementById("control");

async function renderControl() {
  const state = await chrome.runtime.sendMessage({ type: "control" });
  const line = controlLine(state);
  if (!line) return control.replaceChildren();
  const button = state.stopped
    ? el("button", { textContent: "Resume", onclick: () => chrome.runtime.sendMessage({ type: "resume" }).then(renderControl) })
    : el("button", { className: "stop", textContent: "Stop", onclick: () => chrome.runtime.sendMessage({ type: "stop" }).then(renderControl) });
  control.replaceChildren(el("span", { textContent: line }), button);
}

void renderControl();
chrome.storage.onChanged.addListener(() => void renderControl());

document.getElementById("chat").onclick = () => openPanel("chat");
document.getElementById("roostr").onclick = () => openPanel("app");
