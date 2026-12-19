// The side panel's Roostr (sidepanel.js): which session it opens the local
// web app with and how it hands it over, where in the app it goes, and which
// space a site's chat is offered in first. Pure, so bun can test it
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

/** The site's chat: the Website object's chat alone, the app's chat page (`/app/chat/<id>`). */
export const chatRoute = (objectId) => `chat/${encodeURIComponent(objectId)}`;

/**
 * Which Chrome the person is chatting from: this computer's machine id and name, and the page
 * they were on. The framed app puts it in the message's hidden context, so an agent answering on
 * another computer drives this Chrome instead of its own. The fragment never goes to the site.
 */
export function browserUrl(address, browser, page = "", tab) {
  const handover = JSON.stringify({ machine: browser?.machine ?? "unidentified", host: browser?.host ?? "this computer (Roostr Ext's local link is not connected)", url: page, ...(Number.isInteger(tab) ? { tab } : {}) });
  return `${address}${address.includes("#") ? "&" : "#"}roostr-browser=${encodeURIComponent(handover)}`;
}

/**
 * The chat page's address with `roostr-embed=1` beside the hand-over in its fragment
 * (`#roostr-pair=…`, `#roostr-bridge=1`): the app then shows its messages and composer alone,
 * under the panel's own header - no tab strip, back button or title.
 */
export function embedded(address) {
  return `${address}${address.includes("#") ? "&" : "#"}roostr-embed=1`;
}

/** "Open in Roostr": the whole app on that object (`/app/object/<id>`). */
export const objectRoute = (objectId) => `object/${encodeURIComponent(objectId)}`;

/** The chat to open without asking: this site's remembered space, or the only possible one. */
export function rememberedSpace(spaces, rememberedId) {
  return spaces.find((space) => space.id === rememberedId) ?? (spaces.length === 1 ? spaces[0] : null);
}

/**
 * Open Roostr (the popup, the icon's menu, ⌥⇧R) asks the side panel of window `windowId` to start
 * over on the page's site: which space, then that space's Website object's chat. Kept as
 * `panelAsk` in chrome.storage.session, where the panel finds it when it opens and hears it when
 * it is already open. The panel is per tab (sidepanel.js): `tabId` keeps a window's panels apart.
 */
export function panelAsk(windowId, tabId = 0, now = Date.now()) {
  return { windowId, tabId, at: now };
}

/** Whether `ask` is a new Open Roostr for the panel of that tab (not another's, not the one it followed). */
export function askedAgain(ask, windowId, tabId, followed) {
  return ask?.windowId === windowId && (ask.tabId ?? 0) === tabId && ask.at !== followed?.at;
}

/**
 * The spaces a site's chat is offered in, in order: the space last picked for this site first,
 * then the space of the person's login for it, then the space picked last for any site, then the
 * rest as Roostr lists them.
 */
export function orderSpaces(spaces, { forSite = "", suggested = "", lastPicked = "" } = {}) {
  const first = [forSite, suggested, lastPicked].filter((id, i, ids) => id && ids.indexOf(id) === i && spaces.some((s) => s.id === id));
  return [...first.map((id) => spaces.find((s) => s.id === id)), ...spaces.filter((s) => !first.includes(s.id))];
}

/**
 * How a space's icon shows in the panel: its picture (`image`, a data: or http(s) address), else
 * its emoji (`text`), else the first letter of its name - as the app's rail shows it.
 */
export function spaceIconOf(space) {
  const icon = String(space?.icon ?? "").trim();
  if (/^(data:image\/|https?:\/\/)/i.test(icon)) return { image: icon };
  if (icon) return { text: icon };
  return { text: (String(space?.name ?? "").trim()[0] ?? "?").toUpperCase(), letter: true };
}
