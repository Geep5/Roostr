// When Roostr Ext asks for the person, and how: the popup's board of every
// browser login (what each needs, the ones waiting on the person first) and
// the alerts for a login that needs a sign-in. Pure, so bun can test it
// (harness/src/pass-extension.test.ts); background.js and popup.js apply it.

/** The chime and the notifications come back at most this often while a login still waits. */
export const REMIND_EVERY_MS = 10 * 60_000;

/** Whether a login waits on the person: signed out here, or signed in to another account. */
const needsYou = (login) => login.state === "sign_in" || login.state === "other_account";

/** The logins waiting on the person. */
export function needingYou(result) {
  return (result?.logins ?? []).filter(needsYou);
}

/**
 * What the popup shows on a login's row for its state (pass.js runPass): Connected ✅, Checking ⏳
 * (sent, or another delivery waits for its check), or the button that opens its login page.
 */
export function loginStatus(login) {
  if (login.state === "sign_in") return { button: "Sign in" };
  if (login.state === "other_account") return { button: "Switch" };
  if (login.state === "connected") return { pill: "ok", text: "Connected ✅" };
  return { pill: "wait", text: "Checking ⏳" };
}

/** The popup's board: every login, those waiting on the person first (the one waiting longest first), then the rest by name. */
export function board(result, since = {}) {
  const logins = result?.logins ?? [];
  const rest = logins.filter((l) => !needsYou(l)).sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.id.localeCompare(b.id));
  return [...oldestFirst(logins.filter(needsYou), since), ...rest];
}

/** The line under the popup's title for `result` (one that reached Roostr). */
export function boardSummary(result) {
  const logins = result?.logins ?? [];
  const needing = logins.filter(needsYou).length;
  if (needing > 0) return `${needing} login${needing === 1 ? " needs" : "s need"} you`;
  if (logins.length === 0) return "No browser logins yet";
  return `Nothing needs you · ${logins.length} login${logins.length === 1 ? "" : "s"}`;
}

/**
 * When each waiting login started waiting: `since` kept, logins no longer waiting dropped, new
 * ones stamped `now` - so the icon takes the person to them first in, first out.
 */
export function waitingSince(waiting, since = {}, now = Date.now()) {
  const next = {};
  for (const l of waiting) next[l.id] = since[l.id] ?? now;
  return next;
}

/** The waiting logins as the popup lists them: the one waiting longest first (then the list's order). */
export function oldestFirst(waiting, since = {}) {
  return [...waiting].sort((a, b) => (since[a.id] ?? Infinity) - (since[b.id] ?? Infinity));
}

/**
 * The line under a login the site turned down although Chrome holds its session: the site's
 * reason, and that its login page may just send the person back while that dead session is there.
 */
export function turnedDownNote(login) {
  const site = login.host.replace(/^www\./, "");
  return `${login.problem} If ${site} doesn't ask you to sign in, log out there first, then sign in again.`;
}

/** Whether the chime and notifications are due: something waits, and the last reminder is 10 minutes old. */
export function remindDue(count, lastAt, now = Date.now()) {
  return count > 0 && now - lastAt >= REMIND_EVERY_MS;
}

/** A login's notification: what it needs; clicking it opens the login page. */
export function notificationFor(login) {
  const message =
    login.state === "other_account"
      ? `Chrome is signed in to another ${login.host.replace(/^www\./, "")} account${login.account ? ` - sign in as ${login.account}` : ""}.`
      : `${login.name} needs you to sign in.`;
  return { id: `login:${login.id}`, title: login.state === "other_account" ? `${login.name}: wrong account` : "Roostr", message };
}

/** The login a notification is about, from its id; "" for any other notification. */
export function loginOfNotification(id) {
  return id.startsWith("login:") ? id.slice("login:".length) : "";
}
