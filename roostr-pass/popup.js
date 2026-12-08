import { controlLine } from "./control.js";
import { needingYou } from "./attention.js";

// The popup, shown only while something needs the person (attention.js
// actionMode): the logins waiting for them to sign in, an agent's control of
// this Chrome with Stop, or the one-time setup; and Open Roostr. The rest of
// the time the toolbar icon opens Roostr in the side panel.

const out = document.getElementById("out");
const summary = document.getElementById("summary");

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) node[key] = value;
  for (const child of children) if (child !== null) node.append(child);
  return node;
}

const site = (login) => login.host.replace(/^www\./, "");
const signIn = (login, label = "Sign in") => el("button", { textContent: label, onclick: () => chrome.tabs.create({ url: login.loginUrl }) });

/** Per state: the button, and the line under the name. */
const STATES = {
  sign_in: { side: (login) => signIn(login), note: (login) => `Signed out - sign in to ${site(login)} here.` },
  other_account: {
    side: (login) => signIn(login, "Switch"),
    note: (login) => `Chrome is signed in to a different ${site(login)} account${login.account ? ` - sign in as ${login.account}` : ""}.`,
  },
};

/** The site's icon as Chrome keeps it (`favicon` permission: Chrome's cache, no network). */
function tile(login) {
  const url = new URL(chrome.runtime.getURL("/_favicon/"));
  url.searchParams.set("pageUrl", login.loginUrl);
  url.searchParams.set("size", "32");
  return el("div", { className: "tile" }, el("img", { src: url.href, alt: "" }));
}

function row(login) {
  const state = STATES[login.state];
  const note = login.problem || state.note(login);
  return el(
    "div",
    { className: "login needs" },
    tile(login),
    el(
      "div",
      { className: "text" },
      el("div", { className: "name", textContent: login.name, title: login.name }),
      el("div", { className: "sub", textContent: login.account || site(login) }),
      el("div", { className: login.problem ? "note problem" : "note", textContent: note }),
    ),
    state.side(login),
  );
}

function unreachable(result) {
  const command = `./glon-odin pass install ${chrome.runtime.id}`;
  const copy = el("button", { className: "quiet", textContent: "Copy" });
  copy.onclick = async () => {
    await navigator.clipboard.writeText(command);
    copy.textContent = "Copied";
  };
  summary.textContent = "Not connected to this computer";
  summary.className = "attention";
  out.replaceChildren(
    el(
      "div",
      { className: "message" },
      result.unreachable
        ? el("div", {}, el("strong", { textContent: "Connect Roostr Ext to Roostr" }), "Run this once in your Roostr folder, then reload Roostr Ext in chrome://extensions:")
        : el("div", {}, el("strong", { textContent: "Roostr didn't answer" }), result.error),
      result.unreachable ? el("div", { className: "command" }, el("code", { textContent: command }), copy) : null,
    ),
  );
}

function render(result) {
  if (result.error) return unreachable(result);
  const needing = needingYou(result);
  if (needing.length === 0) {
    summary.textContent = "Nothing needs you";
    out.replaceChildren();
    return;
  }
  summary.textContent = `${needing.length} login${needing.length === 1 ? " needs" : "s need"} you`;
  summary.className = "attention";
  out.replaceChildren(...needing.map(row));
}

chrome.runtime.sendMessage({ type: "pass" }).then(render, (err) => render({ error: String(err?.message ?? err), logins: [] }));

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

// Open Roostr: Chrome's side panel (sidepanel.html), in this window. The window is known before
// the click: Chrome opens a side panel only straight from the person's click.
const openButton = document.getElementById("roostr");
const windowId = (await chrome.windows.getCurrent()).id;
openButton.onclick = () => {
  void chrome.sidePanel.open({ windowId }).then(() => window.close());
};
