// Roostr Ext's service worker: runs a pass (pass.js) when Chrome starts,
// every minute while it is open, and a few seconds after a watched site's
// signed-in cookie changes (the person just signed in). While a login waits
// on the person the badge counts them, a chime sounds and a notification says
// which (again every 10 minutes while any still waits), and a click on the
// toolbar icon takes them to the login page that has waited longest; otherwise
// the icon opens Roostr itself in the side panel (sidepanel.js) - which is
// also always on the icon's right-click menu and ⌥⇧R. It also keeps the link
// agents use this Chrome through (control.js) open.

import { actionMode, loginOfNotification, needingYou, nextLogin, notificationFor, remindDue, waitingSince } from "./attention.js";
import { runPass, siteOf, waitingOnYou } from "./pass.js";
import { IDLE_MS, adoptTab, controlState, debuggerDetached, ensureLink, idleCheck, linkRequest, resumeControl, stopControl } from "./control.js";

const ALARM = "roostr-pass";

/** Sound the chime through the offscreen page (made once, kept). */
async function chime() {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["AUDIO_PLAYBACK"], justification: "A chime when a login needs you to sign in." });
  }
  await chrome.runtime.sendMessage({ type: "chime" });
}

/**
 * Tell the person which logins wait on them: a chime and one notification each when one starts
 * waiting, then every 10 minutes until none do; a login that no longer waits loses its notice.
 */
async function remind(waiting) {
  const { remindedAt = 0, notified = [], since = {} } = await chrome.storage.session.get(["remindedAt", "notified", "since"]);
  await chrome.storage.session.set({ since: waitingSince(waiting, since) });
  const ids = waiting.map((l) => notificationFor(l).id);
  for (const id of notified) if (!ids.includes(id)) await chrome.notifications.clear(id).catch(() => {});
  if (waiting.length === 0) {
    await chrome.storage.session.set({ remindedAt: 0, notified: [] });
    return;
  }
  await chrome.storage.session.set({ notified: ids });
  if (!remindDue(waiting.length, remindedAt)) return;
  await chrome.storage.session.set({ remindedAt: Date.now() });
  await chime().catch((err) => console.warn("Roostr Ext chime:", err));
  for (const login of waiting) {
    const { id, title, message } = notificationFor(login);
    await chrome.notifications.create(id, { type: "basic", iconUrl: "icons/icon-128.png", title, message, priority: 2 }).catch((err) => console.warn("Roostr Ext notification:", err));
  }
}

/** The toolbar icon: a waiting login's page, the popup while something else needs the person, else Roostr in the side panel. */
async function refreshAction() {
  const [{ last }, state] = await Promise.all([chrome.storage.session.get("last"), controlState()]);
  const controlled = !!state.controller && Date.now() - state.controller.at < IDLE_MS;
  const mode = actionMode({ result: last, controlled, stopped: state.stopped });
  await chrome.action.setPopup({ popup: mode === "popup" ? "popup.html" : "" });
  await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: mode === "panel" }).catch(() => {});
  await chrome.action.setTitle({ title: mode === "login" ? "Roostr Ext - sign in (right-click: Open Roostr)" : "Roostr Ext" });
  // Stop and Resume are on the icon's menu too, whatever its click does.
  await chrome.contextMenus.update("roostr-stop", { visible: !state.stopped }).catch(() => {});
  await chrome.contextMenus.update("roostr-resume", { visible: state.stopped }).catch(() => {});
}

/** Take the person to the login that has waited longest: its open tab if there is one, else a new tab. */
async function goToNextLogin() {
  const { last, since = {} } = await chrome.storage.session.get(["last", "since"]);
  const login = nextLogin(needingYou(last), since);
  if (!login) return;
  const host = new URL(login.loginUrl).host;
  const [open] = await chrome.tabs.query({ url: `*://${host}/*` });
  if (open?.id !== undefined) {
    await chrome.tabs.update(open.id, { active: true, url: login.loginUrl });
    await chrome.windows.update(open.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url: login.loginUrl });
  }
}

/** Roostr in the side panel of `windowId` (a click, a menu item or the shortcut is the user gesture it needs). */
function openRoostr(windowId) {
  void chrome.sidePanel.open({ windowId }).catch((err) => console.warn("Roostr Ext side panel:", err));
}

let running = null;
let again = false;

async function pass() {
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    try {
      let result;
      do {
        again = false;
        result = await runPass();
      } while (again);
      await chrome.storage.session.set({ last: { ...result, at: Date.now() } });
      const count = waitingOnYou(result);
      await chrome.action.setBadgeBackgroundColor({ color: result.error ? "#888888" : "#d97706" });
      await chrome.action.setBadgeText({ text: result.error ? "!" : count > 0 ? String(count) : "" });
      await remind(result.error ? [] : needingYou(result));
      await refreshAction();
      return result;
    } finally {
      running = null;
    }
  })();
  return running;
}

function setUp() {
  chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "roostr-open", title: "Open Roostr", contexts: ["action"] });
    chrome.contextMenus.create({ id: "roostr-stop", title: "Stop agents using this Chrome", contexts: ["action"] });
    chrome.contextMenus.create({ id: "roostr-resume", title: "Let agents use this Chrome again", contexts: ["action"], visible: false });
    void refreshAction();
  });
  void pass();
}

// Every wake of the service worker (re)opens the link.
void ensureLink();

chrome.runtime.onInstalled.addListener(setUp);
chrome.runtime.onStartup.addListener(setUp);
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== ALARM) return;
  void pass();
  void ensureLink();
  void idleCheck();
});

let cookieTimer = null;
chrome.cookies.onChanged.addListener(async ({ cookie, removed }) => {
  if (removed) return;
  const { last } = await chrome.storage.session.get("last");
  const watched = (last?.logins ?? []).some((l) => l.needs && l.cookie === cookie.name && cookie.domain.replace(/^\./, "").endsWith(siteOf(l)));
  if (!watched) return;
  // The site sets its other cookies right after the signed-in one.
  clearTimeout(cookieTimer);
  cookieTimer = setTimeout(() => void pass(), 3000);
});

chrome.notifications.onClicked.addListener(async (id) => {
  const loginId = loginOfNotification(id);
  if (!loginId) return;
  const { last } = await chrome.storage.session.get("last");
  const login = (last?.logins ?? []).find((l) => l.id === loginId);
  if (login) await chrome.tabs.create({ url: login.loginUrl });
  await chrome.notifications.clear(id);
});

chrome.contextMenus.onClicked.addListener(({ menuItemId }, tab) => {
  if (menuItemId === "roostr-open" && tab?.windowId !== undefined) openRoostr(tab.windowId);
  if (menuItemId === "roostr-stop") void stopControl();
  if (menuItemId === "roostr-resume") void resumeControl();
});

// A click on the icon while a login waits (no popup, no panel set): its login page.
chrome.action.onClicked.addListener(() => void goToNextLogin());

// ⌥⇧R: Roostr in the side panel, whatever the icon's click does.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "open-roostr" && tab?.windowId !== undefined) openRoostr(tab.windowId);
});

// An agent taking or leaving control, Stop and Resume: the icon follows.
chrome.storage.onChanged.addListener((change) => {
  if (change.controller || change.stopped) void refreshAction();
});

chrome.debugger.onDetach.addListener((source, reason) => void debuggerDetached(source, reason));
// A tab or popup an agent's tab opens (a link to a new tab, an OAuth sign-in) is the agent's too.
chrome.tabs.onCreated.addListener((tab) => void adoptTab(tab));
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => void adoptTab({ id: tabId, openerTabId: sourceTabId }));

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  const handlers = { pass, control: controlState, stop: stopControl, resume: resumeControl };
  const handler = handlers[message?.type];
  if (!handler) return false;
  handler().then(reply);
  return true;
});

// The side panel (sidepanel.js) asks Roostr for its web app and a session through the link -
// the panel never holds a key of its own.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "roostr") return;
  void ensureLink();
  port.onMessage.addListener(({ id, method, params }) => {
    linkRequest(method, params).then(
      (value) => port.postMessage({ type: "reply", id, ok: true, value }),
      (err) => port.postMessage({ type: "reply", id, ok: false, error: String(err?.message ?? err) }),
    );
  });
});
