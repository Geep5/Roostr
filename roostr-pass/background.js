// Roostr Pass's service worker: runs a pass (pass.js) when Chrome starts,
// every minute while it is open, and a few seconds after a watched site's
// signed-in cookie changes (the person just signed in); the badge counts the
// logins waiting on the person, and a chime sounds when one starts waiting and
// every 10 minutes while any still is. It also keeps the link agents use this
// Chrome through (control.js) open.

import { runPass, siteOf, waitingOnYou } from "./pass.js";
import { adoptTab, controlState, debuggerDetached, ensureLink, idleCheck, linkRequest, onLinkEvent, resumeControl, stopControl } from "./control.js";

const ALARM = "roostr-pass";
const CHIME_EVERY_MS = 10 * 60_000;

/** Sound the chime through the offscreen page (made once, kept). */
async function chime() {
  if (!(await chrome.offscreen.hasDocument())) {
    await chrome.offscreen.createDocument({ url: "offscreen.html", reasons: ["AUDIO_PLAYBACK"], justification: "A chime when a login needs you to sign in." });
  }
  await chrome.runtime.sendMessage({ type: "chime" });
}

/** A chime when logins start waiting on the person, then every 10 minutes until none do. */
async function remind(count) {
  const { chimedAt = 0 } = await chrome.storage.session.get("chimedAt");
  if (count === 0) {
    if (chimedAt) await chrome.storage.session.remove("chimedAt");
    return;
  }
  if (Date.now() - chimedAt < CHIME_EVERY_MS) return;
  await chrome.storage.session.set({ chimedAt: Date.now() });
  await chime().catch((err) => console.warn("Roostr Pass chime:", err));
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
      await remind(result.error ? 0 : count);
      return result;
    } finally {
      running = null;
    }
  })();
  return running;
}

// Every wake of the service worker (re)opens the link.
void ensureLink();

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  void pass();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: 1 });
  void pass();
});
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

// The side panel's chat (sidepanel.js): its requests go to Roostr over the link, and what
// Roostr pushes about its chat comes back - the panel never talks to Roostr itself.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "chat") return;
  void ensureLink();
  const stop = onLinkEvent((event) => port.postMessage(event));
  port.onDisconnect.addListener(stop);
  port.onMessage.addListener(({ id, method, params }) => {
    linkRequest(method, params).then(
      (value) => port.postMessage({ type: "reply", id, ok: true, value }),
      (err) => port.postMessage({ type: "reply", id, ok: false, error: String(err?.message ?? err) }),
    );
  });
});
