// The side panel's Roostr (sidepanel.js): which session it opens the local
// web app with, and how it hands it over. Pure, so bun can test it
// (harness/src/pass-extension.test.ts).

/** A kept session is used until it has less than this left; then Roostr mints a new one. */
export const SESSION_MARGIN_MS = 60 * 60_000;

/** Whether a kept session still opens the app: the shape the store mints, an hour or more to go. */
export function sessionUsable(session, now = Date.now()) {
  return !!session && /^[0-9a-f]{64}$/.test(session.token ?? "") && session.role === "ui" && Number(session.expiresAt) - now > SESSION_MARGIN_MS;
}

/** The app's address carrying `session` in its fragment (`#roostr-pair=`): the app keeps it and clears the fragment. */
export function pairingUrl(app, session) {
  return `${app}#roostr-pair=${encodeURIComponent(JSON.stringify({ token: session.token, expiresAt: session.expiresAt, role: session.role }))}`;
}
