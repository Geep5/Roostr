// Roostr Ext's service worker: runs a pass (pass.js) when Chrome starts,
// every minute while it is open, a few seconds after a watched site's
// signed-in cookie changes (the person just signed in), and whenever where
// Roostr is changes (the account key, its relays or computer, or the choice
// of Roostr on this computer). A pass asks the person's host computer over
// the relay, or this computer's Roostr once the person chose it; the badge,
// chime and notifications follow whichever answered. While a login waits on
// the person the badge counts them, a chime sounds and a notification says
// which (again every 10 minutes while any still waits). A click on the
// toolbar icon always opens the popup (popup.js): every login and what it
// needs, and Open Roostr. Open Roostr - there, on the icon's right-click menu
// and ⌥⇧R alike - opens the side panel on the page's site: which space, then
// its Website object's chat (sidepanel.js). It also keeps the link agents use
// this Chrome through (control.js) open.

import { loginOfNotification, needingYou, notificationFor, remindDue, waitingSince } from "./attention.js";
import { panelAsk } from "./app.js";
import { runPass, siteOf, waitingOnYou } from "./pass.js";
import { adoptTab, controlState, debuggerDetached, ensureLink, idleCheck, linkRequest, resumeControl, stopControl } from "./control.js";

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

/** Stop and Resume on the icon's menu, whichever applies. */
async function refreshMenu() {
  const { stopped } = await controlState();
  await chrome.contextMenus.update("roostr-stop", { visible: !stopped }).catch(() => {});
  await chrome.contextMenus.update("roostr-resume", { visible: stopped }).catch(() => {});
}

/** Take the person to the login `id`'s page: its site's open tab if there is one, else a new tab. */
async function goToLogin(id) {
  const { last } = await chrome.storage.session.get("last");
  const login = needingYou(last).find((l) => l.id === id);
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

/** Open Roostr: the side panel of `tab`, on the page's site (a menu item or the shortcut is the user gesture it needs). The panel is that tab's: another tab shows none, back again it's there. */
function openRoostr(tab) {
  void chrome.storage.session.set({ panelAsk: panelAsk(tab.windowId, tab.id) });
  void chrome.sidePanel.open({ tabId: tab.id }).catch((err) => console.warn("Roostr Ext side panel:", err));
}

/**
 * A tab-specific panel on every tab, enabled or not: open({tabId}) keeps a panel tab-scoped
 * only where one is enabled; where it isn't, Chrome's global panel opens everywhere and the
 * panel followed you across tabs. Enabled per tab once Open Roostr was used there; switching
 * to a tab with none hides the panel, back to one with one shows it (sidePanel docs).
 */
async function panelFor(tabId, on) {
  await chrome.sidePanel.setOptions({ tabId, path: "sidepanel.html", enabled: on }).catch(() => {});
}

// New tabs start with no tab-specific panel: the global one never shows Roostr where it was
// never opened. A tab that had Open Roostr used on it is marked on first open (below).
chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined) void panelFor(tab.id, false);
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  const { panelTabs = {} } = await chrome.storage.session.get("panelTabs");
  // Explicitly off for a tab that never had Open Roostr: without tab-specific options Chrome
  // would show its global panel there.
  await panelFor(tabId, !!panelTabs[tabId]);
});

// Open Roostr marks the tab's panel as tab-specific, so it stays this tab's on later switches.
chrome.storage.onChanged.addListener((change, area) => {
  if (area !== "session") return;
  const ask = change.panelAsk?.newValue;
  if (ask?.tabId) {
    void (async () => {
      const { panelTabs = {} } = await chrome.storage.session.get("panelTabs");
      if (!panelTabs[ask.tabId]) {
        await chrome.storage.session.set({ panelTabs: { ...panelTabs, [ask.tabId]: true } });
      }
      await panelFor(ask.tabId, true);
    })();
  }
});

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
      await refreshMenu();
      return result;
    } finally {
      running = null;
    }
  })();
  return running;
}

function setUp() {
  chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  // The icon opens the popup, whatever 2.5 and earlier set (the side panel on a click while nothing waited).
  void chrome.action.setPopup({ popup: "popup.html" });
  void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: "roostr-open", title: "Open Roostr", contexts: ["action"] });
    chrome.contextMenus.create({ id: "roostr-stop", title: "Stop agents using this Chrome", contexts: ["action"] });
    chrome.contextMenus.create({ id: "roostr-resume", title: "Let agents use this Chrome again", contexts: ["action"], visible: false });
    void refreshMenu();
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
  if (menuItemId === "roostr-open" && tab?.id !== undefined) openRoostr(tab);
  if (menuItemId === "roostr-stop") void stopControl();
  if (menuItemId === "roostr-resume") void resumeControl();
});

// ⌥⇧R: Open Roostr.
chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "open-roostr" && tab?.id !== undefined) openRoostr(tab);
});

/** What a pass depends on, in chrome.storage.local: which Roostr, and how to reach the host computer. */
const PASS_SOURCE = ["useLocalRoostr", "remoteKey", "remoteRelays", "remoteHost"];

chrome.storage.onChanged.addListener((change, area) => {
  // Stop and Resume: the icon's menu follows.
  if (change.stopped) void refreshMenu();
  // The key just pasted (or forgotten), another computer picked, Roostr on this computer chosen: a pass from there now.
  if (area === "local" && PASS_SOURCE.some((key) => key in change)) void pass();
});

chrome.debugger.onDetach.addListener((source, reason) => void debuggerDetached(source, reason));
// A tab or popup an agent's tab opens (a link to a new tab, an OAuth sign-in) is the agent's too.
chrome.tabs.onCreated.addListener((tab) => void adoptTab(tab));
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => void adoptTab({ id: tabId, openerTabId: sourceTabId }));

chrome.runtime.onMessage.addListener((message, _sender, reply) => {
  const handlers = { pass, control: controlState, stop: stopControl, resume: resumeControl, login: () => goToLogin(message.id) };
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
