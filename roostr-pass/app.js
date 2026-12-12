// The side panel's Roostr (sidepanel.js): which session it opens the local
// web app with and how it hands it over, which of its two modes it shows,
// and where in the app each goes. Pure, so bun can test it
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

/**
 * The app's address at `route` ("chat/<id>", "object/<id>"; "" for the app as it opens): after its
 * `/app`, before any fragment the address carries (remote mode's `#roostr-bridge=1`).
 */
export function appRoute(app, route) {
  if (!route) return app;
  const hash = app.indexOf("#");
  const [base, fragment] = hash < 0 ? [app, ""] : [app.slice(0, hash), app.slice(hash)];
  return `${base.replace(/\/$/, "")}/${route}${fragment}`;
}

/** "Chat about this site": the Website object's chat alone, the app's chat page (`/app/chat/<id>`). */
export const chatRoute = (objectId) => `chat/${encodeURIComponent(objectId)}`;

/** "Open in Roostr": the whole app on that object (`/app/object/<id>`). */
export const objectRoute = (objectId) => `object/${encodeURIComponent(objectId)}`;

/**
 * What the popup (or the icon's menu, ⌥⇧R) asks of the side panel of window `windowId`: "chat"
 * (Chat about this site) or "app" (Open Roostr). Kept as `panelAsk` in chrome.storage.session,
 * where the panel finds it when it opens and hears it when it is already open.
 */
export function panelAsk(windowId, view, now = Date.now()) {
  return { windowId, view, at: now };
}

/** The view the panel of `windowId` shows for `ask`: what was asked of this window, else chat - the panel's main mode. */
export function panelView(ask, windowId) {
  return ask?.windowId === windowId && (ask.view === "chat" || ask.view === "app") ? ask.view : "chat";
}

/**
 * The spaces a site's chat is offered in, in order: the space of the person's login for the site
 * first, then the space they picked last, then the rest as Roostr lists them.
 */
export function orderSpaces(spaces, suggested, remembered) {
  const first = [suggested, remembered].filter((id, i, ids) => id && ids.indexOf(id) === i && spaces.some((s) => s.id === id));
  return [...first.map((id) => spaces.find((s) => s.id === id)), ...spaces.filter((s) => !first.includes(s.id))];
}
