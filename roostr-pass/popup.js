import { controlLine } from "./control.js";

// The popup: every Roostr login this Chrome looks after, and what each needs -
// the ones waiting on the person first.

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

/** Per state: what shows on the right, and a line under the name when it needs saying. */
const STATES = {
  connected: { side: () => el("span", { className: "pill ok", textContent: "Connected" }) },
  waiting: { side: () => el("span", { className: "pill wait", textContent: "Checking…" }), note: () => "Roostr is trying the new login." },
  sent: { side: () => el("span", { className: "pill wait", textContent: "Sent" }), note: () => "Roostr is checking it." },
  sign_in: { needs: true, side: (login) => signIn(login), note: (login) => `Signed out - sign in to ${site(login)} here.` },
  other_account: {
    needs: true,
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
  const state = STATES[login.state] ?? STATES.connected;
  const note = login.problem || state.note?.(login);
  return el(
    "div",
    { className: state.needs ? "login needs" : "login" },
    tile(login),
    el(
      "div",
      { className: "text" },
      el("div", { className: "name", textContent: login.name, title: login.name }),
      el("div", { className: "sub", textContent: login.account || site(login) }),
      note ? el("div", { className: login.problem ? "note problem" : state.needs ? "note" : "note quiet", textContent: note }) : null,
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
        ? el("div", {}, el("strong", { textContent: "Connect Roostr Pass to Roostr" }), "Run this once in your Roostr folder, then reload Roostr Pass in chrome://extensions:")
        : el("div", {}, el("strong", { textContent: "Roostr didn't answer" }), result.error),
      result.unreachable ? el("div", { className: "command" }, el("code", { textContent: command }), copy) : null,
    ),
  );
}

function render(result) {
  if (result.error) return unreachable(result);
  const logins = [...result.logins].sort((a, b) => Number(!!STATES[b.state]?.needs) - Number(!!STATES[a.state]?.needs));
  const needing = logins.filter((l) => STATES[l.state]?.needs).length;
  if (logins.length === 0) {
    summary.textContent = "No browser logins yet";
    out.replaceChildren(el("div", { className: "message", textContent: "When a login in your Roostr spaces signs in through a website, it shows here." }));
    return;
  }
  summary.textContent = needing
    ? `${needing} login${needing === 1 ? " needs" : "s need"} you`
    : `All ${logins.length} login${logins.length === 1 ? "" : "s"} connected`;
  summary.className = needing ? "attention" : "";
  out.replaceChildren(...logins.map(row));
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

// Chat: Chrome's side panel (sidepanel.html), opened in this window. The window is known before
// the click: Chrome opens a side panel only straight from the person's click.
const chatButton = document.getElementById("chat");
const windowId = (await chrome.windows.getCurrent()).id;
chatButton.onclick = () => {
  void chrome.sidePanel.open({ windowId }).then(() => window.close());
};
