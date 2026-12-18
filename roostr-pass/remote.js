// Remote Roostr (sidepanel.js on a computer without Roostr): the side panel
// shows https://roostr.space/app in bridge mode and carries every request the
// app makes to the person's serving computer over their Nostr relay, where
// Roostr's harness answers it from its own store. The key is the
// account: whoever holds it reaches the account's computers, so it stays in
// chrome.storage.local and is never logged. Pure, so bun can test it
// (harness/src/pass-extension.test.ts).
//
// App ↔ panel (postMessage): bridge-hello → bridge-ready, bridge-req →
// bridge-res, bridge-events-open → bridge-event. Panel ↔ host (kind 25081,
// NIP-44 to the account itself, `c` = this extension, `m` = the host): who →
// here, req → res, panel → res (the panel's own requests: the page's Website
// object, harness/src/websites.ts), events → event; bodies over 24 000 chars
// come in parts.

import { finalizeEvent, getPublicKey, nip19, nip44, verifyEvent } from "./vendor/nostr.js";

/** Ephemeral: relays pass it on and keep nothing. */
export const REMOTE_KIND = 25081;
export const DEFAULT_RELAYS = ["wss://roostr-relay.fly.dev"];
/** This computer's own web app: answering here means local mode. */
export const LOCAL_APP = "http://127.0.0.1:5190/app";
export const REMOTE_APP = "https://roostr.space/app#roostr-bridge=1";
/** The only origins the panel talks to: the hosted app, and the local one for testing bridge mode. */
export const APP_ORIGINS = ["https://roostr.space", "http://127.0.0.1:5190"];
/** A request (or who) with no answer by then: the host is unreachable. */
export const HOST_TIMEOUT_MS = 30_000;
/** The events subscription is renewed this often while the panel is open, for this long each time. */
export const EVENTS_RENEW_MS = 60_000;
export const EVENTS_TTL_MS = 120_000;
/** Unfinished parts older than this are dropped: a part was lost on the way. */
export const PARTS_MAX_AGE_MS = 2 * 60_000;

/**
 * Which Roostr the side panel shows: the person's host computer over the relay (remote), unless
 * they chose Roostr on this computer ("Use Roostr on this computer", `useLocal`) and its web app
 * answers. A `remoteApp` set by hand (chrome.storage.local, for testing bridge mode against a local
 * app) forces remote mode.
 */
export function panelMode({ localAnswers, useLocal = false, remoteApp = "" }) {
  if (remoteApp && appOrigin(remoteApp)) return "remote";
  return useLocal && localAnswers ? "local" : "remote";
}

/** Whether the panel offers "Use Roostr on this computer": in remote mode, while this computer's web app answers (never under a testing override). */
export function offersLocal({ localAnswers, remoteApp = "" }) {
  return localAnswers && !(remoteApp && appOrigin(remoteApp));
}

/** The address the remote panel frames: a valid testing override, else the hosted app. */
export function remoteAppAddress(remoteApp = "") {
  return remoteApp && appOrigin(remoteApp) ? remoteApp : REMOTE_APP;
}

/** The origin of an app address when the panel may talk to it, else "". */
export function appOrigin(address) {
  try {
    const origin = new URL(address).origin;
    return APP_ORIGINS.includes(origin) ? origin : "";
  } catch {
    return "";
  }
}

/** A message from the framed app, or null: only from that frame's window, on an allowed origin, shaped as a bridge message. */
export function appMessage(event, frameWindow) {
  if (!frameWindow || event.source !== frameWindow || !APP_ORIGINS.includes(event.origin)) return null;
  const data = event.data;
  return data && typeof data === "object" && typeof data.roostr === "string" && data.roostr.startsWith("bridge-") ? data : null;
}

function bytesToHex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function hexToBytes(hex) {
  return Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16));
}

/** The account key as pasted (`nsec1…` or 64 hex characters), as hex; throws without echoing it. */
export function parseKey(text) {
  const key = String(text ?? "").trim();
  if (/^[0-9a-fA-F]{64}$/.test(key)) return key.toLowerCase();
  if (key.startsWith("nsec1")) {
    try {
      const decoded = nip19.decode(key);
      if (decoded.type === "nsec") return bytesToHex(decoded.data);
    } catch {}
  }
  throw new Error("That isn't a private key: paste the one starting nsec1 (or its 64 hex characters).");
}

/** Relay addresses, one per line (or comma-separated); blank = the default relay. */
export function parseRelays(text) {
  const relays = [
    ...new Set(
      String(text ?? "")
        .split(/[\s,]+/)
        .filter(Boolean),
    ),
  ];
  for (const relay of relays) {
    let url;
    try {
      url = new URL(relay);
    } catch {}
    if (!url || (url.protocol !== "wss:" && url.protocol !== "ws:") || url.username || url.password || url.hash) throw new Error(`"${relay}" isn't a relay address (wss://…).`);
  }
  return relays.length > 0 ? relays : [...DEFAULT_RELAYS];
}

/** The account from its hex key: keys and the NIP-44 conversation key with itself. */
export function identity(keyHex) {
  const sk = hexToBytes(parseKey(keyHex));
  const pk = getPublicKey(sk);
  return { sk, pk, conversationKey: nip44.getConversationKey(sk, pk) };
}

/** This extension's id on the pipe (`c` tag), made once and kept as `remoteClientId`. */
export function newClientId() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
}

/** Tags on everything the panel sends: its client id, and the host when it is meant for one. */
export function requestTags(clientId, machine = "") {
  return machine ? [["c", clientId], ["m", machine]] : [["c", clientId]];
}

/** What the panel listens to: the account's own kind-25081 events for this client. */
export function pipeFilter(id, clientId, now = Date.now()) {
  return { kinds: [REMOTE_KIND], authors: [id.pk], "#c": [clientId], since: Math.floor(now / 1000) - 60 };
}

/** A message to the account's computers, encrypted to the account itself and signed with its key. */
export function seal(id, message, tags, now = Date.now()) {
  return finalizeEvent({ kind: REMOTE_KIND, created_at: Math.floor(now / 1000), tags, content: nip44.encrypt(JSON.stringify(message), id.conversationKey) }, id.sk);
}

/** The message in a relay event, or null: only the account's own, signed, for this client, decryptable JSON with a type. */
export function unseal(id, clientId, event) {
  if (!event || event.kind !== REMOTE_KIND || event.pubkey !== id.pk) return null;
  if (!event.tags?.some((t) => t[0] === "c" && t[1] === clientId)) return null;
  if (!verifyEvent(event)) return null;
  try {
    const message = JSON.parse(nip44.decrypt(event.content, id.conversationKey));
    return message && typeof message === "object" && typeof message.type === "string" ? message : null;
  } catch {
    return null;
  }
}

/** The hosts that answered `who`, one per machine, in order of answer - the account's main computer first. */
export function addHost(hosts, message) {
  if (message?.type !== "here" || typeof message.machine !== "string" || !message.machine) return hosts;
  if (hosts.some((h) => h.machine === message.machine)) return hosts;
  const host = { machine: message.machine, host: typeof message.host === "string" && message.host ? message.host : message.machine };
  return message.main === true ? [host, ...hosts] : [...hosts, host];
}

/**
 * Puts split answers back together: a `res` (by id) or `event` (by eid) with `part`/`parts` is kept
 * until every part arrived, then given back whole with its body (data) joined in order. A message
 * without parts is given back as it is.
 */
export class Parts {
  constructor(now = Date.now) {
    this.now = now;
    this.open = new Map();
  }

  add(message) {
    if (message.parts === undefined) return message;
    const parts = Number(message.parts);
    const part = Number(message.part);
    const field = message.type === "event" ? "data" : "body";
    const key = message.type === "event" ? `event:${message.eid}` : `${message.type}:${message.id}`;
    if (!Number.isInteger(parts) || parts < 1 || !Number.isInteger(part) || part < 0 || part >= parts) return null;
    this.prune();
    let entry = this.open.get(key);
    if (!entry || entry.chunks.length !== parts) {
      entry = { at: this.now(), chunks: new Array(parts), got: 0 };
      this.open.set(key, entry);
    }
    if (entry.chunks[part] === undefined) {
      entry.chunks[part] = String(message[field] ?? "");
      entry.got++;
    }
    if (entry.got < parts) return null;
    this.open.delete(key);
    const whole = { ...message, [field]: entry.chunks.join("") };
    delete whole.part;
    delete whole.parts;
    return whole;
  }

  /** Forgets one request's unfinished parts (it timed out). */
  drop(type, id) {
    this.open.delete(`${type}:${id}`);
  }

  prune() {
    const cutoff = this.now() - PARTS_MAX_AGE_MS;
    for (const [key, entry] of this.open) if (entry.at < cutoff) this.open.delete(key);
  }
}

/** The host request for the app's bridge-req, under the panel's own id; null when it isn't one. */
export function hostRequest(appRequest, id) {
  const { method, path, body } = appRequest;
  if (method !== "GET" && method !== "POST") return null;
  if (typeof path !== "string" || !path.startsWith("/")) return null;
  return { type: "req", id, method, path, body: body == null ? null : String(body), zip: "gzip" };
}

/** The app's bridge-res for the host's whole res. */
export function bridgeResponse(appId, res) {
  const status = Number(res.status) || 0;
  if (status === 0) return { roostr: "bridge-res", id: appId, status: 0, error: String(res.error ?? res.body ?? "The computer gave no answer.") };
  return { roostr: "bridge-res", id: appId, status, body: String(res.body ?? "") };
}

/**
 * The panel as the app's daemon: forwards the app's requests to the chosen host and its answers back,
 * and asks the host the panel's own questions (`ask`). `send(message, machine)` puts a message on the
 * pipe, `post(message)` hands one to the app, `status(text)` sets the panel's status line ("" when
 * all is well).
 */
export class Bridge {
  constructor({ host, send, post, status = () => {}, timers = globalThis, now = Date.now }) {
    this.host = host;
    this.send = send;
    this.post = post;
    this.status = status;
    this.timers = timers;
    this.parts = new Parts(now);
    this.prefix = newClientId().slice(0, 8);
    this.next = 0;
    /** Host request id → { timer, answer(whole res), fail(error text), panel: the panel's own }. */
    this.pending = new Map();
    this.renew = null;
  }

  fromApp(message) {
    switch (message.roostr) {
      case "bridge-hello":
        this.post({ roostr: "bridge-ready", host: this.host.host });
        return;
      case "bridge-req": {
        const appId = message.id;
        const id = `${this.prefix}-${++this.next}`;
        const req = hostRequest(message, id);
        if (!req) return this.post({ roostr: "bridge-res", id: appId, status: 0, error: "Not a request Roostr Ext can pass on." });
        this.expect(id, {
          answer: (res) => this.post(bridgeResponse(appId, res)),
          fail: (error) => this.post({ roostr: "bridge-res", id: appId, status: 0, error }),
        });
        this.send(req, this.host.machine);
        return;
      }
      case "bridge-events-open":
        this.subscribe();
        if (!this.renew) this.renew = this.timers.setInterval(() => this.subscribe(), EVENTS_RENEW_MS);
        return;
    }
  }

  /**
   * The panel's own request to the host (harness/src/websites.ts: "website", "website_open"), as
   * the extension's link answers it on a computer with Roostr: its value, or an Error saying why not.
   */
  ask(method, params = {}) {
    const id = `${this.prefix}-${++this.next}`;
    const { promise, resolve, reject } = Promise.withResolvers();
    this.expect(id, {
      answer: (res) => {
        if (Number(res.status) !== 200) return reject(new Error(String(res.error ?? res.body ?? "The computer gave no answer.")));
        try {
          resolve(JSON.parse(String(res.body)));
        } catch {
          reject(new Error("The computer's answer wasn't readable."));
        }
      },
      fail: (error) => reject(new Error(error)),
      panel: true,
    });
    this.send({ type: "panel", id, method, params }, this.host.machine);
    return promise;
  }

  /** Waits for the host's answer to request `id`, failing it after HOST_TIMEOUT_MS of silence. */
  expect(id, waiting) {
    this.pending.set(id, { ...waiting, timer: this.deadline(id) });
  }

  fromHost(message) {
    if (message.type === "res" && !this.pending.has(message.id)) return;
    if (message.type === "res" && message.parts !== undefined) {
      // Parts still coming: the host answers, so its clock restarts.
      const waiting = this.pending.get(message.id);
      this.timers.clearTimeout(waiting.timer);
      waiting.timer = this.deadline(message.id);
    }
    const whole = this.parts.add(message);
    if (!whole) return;
    if (whole.type === "res") {
      const { answer, fail, timer } = this.pending.get(whole.id);
      this.timers.clearTimeout(timer);
      this.pending.delete(whole.id);
      this.status("");
      this.deliver(whole, answer, fail);
    } else if (whole.type === "event" && typeof whole.data === "string") {
      this.status("");
      this.deliver(whole, (m) => this.post({ roostr: "bridge-event", data: m.data }), () => {});
    }
  }

  /** Hands `whole` to `take` (unzipped first when the host gzipped it), in arrival order; `fail` when it won't unpack. */
  deliver(whole, take, fail) {
    if (!whole.zip && !this.unzipping) return take(whole);
    this.unzipping = (this.unzipping ?? 0) + 1;
    const field = whole.type === "event" ? "data" : "body";
    this.order = (this.order ?? Promise.resolve())
      .then(async () => (whole.zip ? { ...whole, [field]: await unzip(whole[field]) } : whole))
      .then(take, (err) => fail(`Couldn't unpack the answer: ${err?.message ?? err}`))
      .finally(() => this.unzipping--);
  }

  subscribe() {
    this.send({ type: "events", ttl: EVENTS_TTL_MS, zip: "gzip" }, this.host.machine);
  }

  deadline(id) {
    return this.timers.setTimeout(() => {
      const { fail } = this.pending.get(id);
      this.pending.delete(id);
      this.parts.drop("res", id);
      this.status(`${this.host.host} isn't answering. Is it on, with Roostr running?`);
      fail(`${this.host.host} unreachable: no answer in ${HOST_TIMEOUT_MS / 1000} s.`);
    }, HOST_TIMEOUT_MS);
  }

  /** Stops waiting: the app's requests go unanswered (its frame is going), the panel's own fail. */
  close() {
    for (const { timer, fail, panel } of this.pending.values()) {
      this.timers.clearTimeout(timer);
      if (panel) fail("Roostr Ext stopped waiting for that computer.");
    }
    this.pending.clear();
    if (this.renew) this.timers.clearInterval(this.renew);
    this.renew = null;
  }
}

/** A gzipped, base64 body back to its text (DecompressionStream: Chrome and Bun). */
export async function unzip(base64) {
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return await new Response(stream).text();
}
