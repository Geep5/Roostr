// The remote panel's relay connection (remote.js has the messages): one
// WebSocket per relay, one subscription on each, every event published to all
// of them. A dropped relay reconnects (1 s, doubling to 30 s) and subscribes
// again. Events published while a relay is down wait for it, but only as long
// as the app waits for an answer - a request the app already gave up on must
// not run later. The WebSocket is passed in so bun can test it.

/** A queued event older than this is dropped: the app has given up on it (remote.js HOST_TIMEOUT_MS). */
export const QUEUE_MAX_AGE_MS = 30_000;
const SEEN_MAX = 2000;

export function relayBackoff(failures) {
  return Math.min(1000 * 2 ** failures, 30_000);
}

export class RelayPipe {
  /**
   * `filter()` is the subscription (asked again on each connect); `onEvent(event)` gets each event
   * once, whichever relays carried it.
   */
  constructor(relays, filter, onEvent, { WebSocket: Socket = globalThis.WebSocket, timers = globalThis, now = Date.now } = {}) {
    this.filter = filter;
    this.onEvent = onEvent;
    this.Socket = Socket;
    this.timers = timers;
    this.now = now;
    this.sub = `roostr-${Math.random().toString(36).slice(2, 10)}`;
    this.seen = new Set();
    this.closed = false;
    this.relays = relays.map((url) => ({ url, ws: null, open: false, failures: 0, retry: null, queue: [] }));
  }

  start() {
    for (const relay of this.relays) this.connect(relay);
    return this;
  }

  /** Sends `event` to every relay; returns how many had it right away (the rest get it on reconnect). */
  publish(event) {
    let sent = 0;
    const frame = JSON.stringify(["EVENT", event]);
    for (const relay of this.relays) {
      if (relay.open) {
        relay.ws.send(frame);
        sent++;
      } else relay.queue.push({ frame, at: this.now() });
    }
    return sent;
  }

  close() {
    this.closed = true;
    for (const relay of this.relays) {
      if (relay.retry) this.timers.clearTimeout(relay.retry);
      relay.queue = [];
      relay.ws?.close();
    }
  }

  connect(relay) {
    relay.retry = null;
    let ws;
    try {
      ws = new this.Socket(relay.url);
    } catch {
      return this.again(relay);
    }
    relay.ws = ws;
    ws.onopen = () => {
      relay.open = true;
      relay.failures = 0;
      ws.send(JSON.stringify(["REQ", this.sub, this.filter()]));
      const fresh = this.now() - QUEUE_MAX_AGE_MS;
      for (const item of relay.queue) if (item.at >= fresh) ws.send(item.frame);
      relay.queue = [];
    };
    ws.onmessage = (message) => {
      let data;
      try {
        data = JSON.parse(message.data);
      } catch {
        return;
      }
      if (!Array.isArray(data)) return;
      if (data[0] === "EVENT" && data[1] === this.sub && data[2]?.id) this.receive(data[2]);
      // The relay ended the subscription: reconnecting asks again.
      else if (data[0] === "CLOSED" && data[1] === this.sub) ws.close();
    };
    ws.onclose = () => {
      if (relay.ws !== ws) return;
      relay.open = false;
      relay.ws = null;
      this.again(relay);
    };
    ws.onerror = () => {};
  }

  again(relay) {
    if (this.closed || relay.retry) return;
    relay.retry = this.timers.setTimeout(() => this.connect(relay), relayBackoff(relay.failures++));
  }

  receive(event) {
    if (this.seen.has(event.id)) return;
    this.seen.add(event.id);
    if (this.seen.size > SEEN_MAX) this.seen.delete(this.seen.values().next().value);
    this.onEvent(event);
  }
}
