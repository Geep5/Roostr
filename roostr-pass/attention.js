// When Roostr Ext asks for the person, and how: what the toolbar icon does
// (its popup only while something needs them, else Roostr in the side panel)
// and the alerts for a login that needs a sign-in. Pure, so bun can test it
// (harness/src/pass-extension.test.ts); background.js applies it.

/** The chime and the notifications come back at most this often while a login still waits. */
export const REMIND_EVERY_MS = 10 * 60_000;

/** The logins waiting on the person: signed out here, or signed in to another account. */
export function needingYou(result) {
  return (result?.logins ?? []).filter((l) => l.state === "sign_in" || l.state === "other_account");
}

/**
 * What a click on the toolbar icon opens: the popup while something needs the person - a login
 * to sign in to, Roostr unreachable (the one-time setup), an agent in control of this Chrome
 * (its Stop), control stopped (Resume) - and otherwise Roostr itself, in the side panel.
 */
export function actionMode({ result, controlled, stopped }) {
  return result?.error || needingYou(result).length > 0 || controlled || stopped ? "popup" : "panel";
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
