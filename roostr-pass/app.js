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

/** The app's address opening one object (`<app>/object/<id>`). */
export function objectUrl(app, objectId) {
  return `${app}/object/${encodeURIComponent(objectId)}`;
}

/**
 * The spaces a new Website object is offered in, in order: the space of the person's login for
 * the site first, else the space they picked last, then the rest as Roostr lists them.
 */
export function orderSpaces(spaces, suggested, remembered) {
  const first = [suggested, remembered].find((id) => id && spaces.some((s) => s.id === id)) ?? "";
  return first ? [...spaces.filter((s) => s.id === first), ...spaces.filter((s) => s.id !== first)] : [...spaces];
}
