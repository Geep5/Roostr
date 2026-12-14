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
 * What the popup says instead of the board when a pass didn't reach Roostr (pass.js runPass): the
 * line under its title, a title and words, whether the native host's install command goes under
 * them, and its buttons - "setup" (the side panel's key form), "retry", "local" (Use Roostr on this
 * computer) and "host" (Use my host computer).
 */
export function connectionNotice(result) {
  if (result.mode === "local") {
    return result.unreachable
      ? { summary: "Not connected to this computer", title: "Connect Roostr Ext to Roostr", text: "You chose Roostr on this computer. Run this once in your Roostr folder, then reload Roostr Ext in chrome://extensions:", command: true, actions: ["host"] }
      : { summary: "Not connected to this computer", title: "Roostr didn't answer", text: result.error, command: false, actions: ["host"] };
  }
  if (result.mode !== "remote") return { summary: "Roostr Ext didn't answer", title: "Roostr Ext didn't answer", text: result.error, command: false, actions: ["retry"] };
  const local = result.localOffered ? ["local"] : [];
  if (result.needsKey) {
    return {
      summary: "Not connected to your host computer",
      title: "Connect to your host computer",
      text: "Your logins come from your host computer - the one serving your agents - over your relay. Paste your account's private key in the side panel once.",
      command: false,
      actions: ["setup", ...local],
    };
  }
  return { summary: "Not connected to your host computer", title: `No logins from ${result.via || "your host computer"}`, text: result.error, command: false, actions: ["retry", ...local] };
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
