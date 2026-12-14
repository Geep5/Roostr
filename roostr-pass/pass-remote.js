// Roostr Ext's logins from the person's host computer (remote mode, pass.js passMode, the
// default): a pass goes over the account's relay - the remote pipe of remote.js and relay.js,
// signed with the key pasted in the side panel - to the host's harness, which answers it as the
// native host would (harness/src/pass.ts passRequest, a panel request "pass": the watch list,
// and a sign-in made in this Chrome delivered there). The computer is the one the side panel
// picked (`remoteHost`), else the first to answer `who`. A client id of its own
// (`passClientId`): the side panel's answers and the pass's never cross.

import { DEFAULT_RELAYS, HOST_TIMEOUT_MS, Parts, addHost, identity, newClientId, pipeFilter, requestTags, seal, unseal } from "./remote.js";
import { RelayPipe } from "./relay.js";

/**
 * A link to the person's Roostr computer for one pass: `{ host, ask(message), close() }`; `{ error }`
 * when no computer answers; null without an account key in this Chrome.
 */
export async function openHost({ storage = chrome.storage.local, Pipe = RelayPipe, timeoutMs = HOST_TIMEOUT_MS, timers = globalThis } = {}) {
  const stored = await storage.get(["remoteKey", "remoteRelays", "remoteHost", "passClientId"]);
  if (!stored.remoteKey) return null;
  let id;
  try {
    id = identity(stored.remoteKey);
  } catch {
    return null;
  }
  let clientId = stored.passClientId;
  if (!clientId) {
    clientId = newClientId();
    await storage.set({ passClientId: clientId });
  }
  const parts = new Parts();
  const waiting = new Map();
  let onHere = null;
  const pipe = new Pipe(stored.remoteRelays?.length ? stored.remoteRelays : DEFAULT_RELAYS, () => pipeFilter(id, clientId), (event) => {
    const msg = unseal(id, clientId, event);
    if (!msg) return;
    if (msg.type === "here") return onHere?.(msg);
    const whole = parts.add(msg);
    if (whole?.type === "res") waiting.get(whole.id)?.(whole);
  }).start();
  const send = (msg, machine = "") => pipe.publish(seal(id, msg, requestTags(clientId, machine)));

  const host = stored.remoteHost?.machine
    ? stored.remoteHost
    : await new Promise((resolve) => {
        const timer = timers.setTimeout(() => resolve(null), timeoutMs);
        onHere = (msg) => {
          const [first] = addHost([], msg);
          if (!first) return;
          timers.clearTimeout(timer);
          onHere = null;
          resolve(first);
        };
        send({ type: "who" });
      });
  if (!host) {
    pipe.close();
    return { error: `No Roostr computer answered over your relay in ${timeoutMs / 1000} s. Roostr must be running on it, up to date, on the same relays.` };
  }

  let seq = 0;
  const ask = (message) =>
    new Promise((resolve) => {
      const rid = `pass-${Date.now().toString(36)}-${seq++}`;
      const timer = timers.setTimeout(() => {
        waiting.delete(rid);
        parts.drop("res", rid);
        resolve({ error: `${host.host} didn't answer in ${timeoutMs / 1000} s. Is it on, with Roostr running?` });
      }, timeoutMs);
      waiting.set(rid, (res) => {
        timers.clearTimeout(timer);
        waiting.delete(rid);
        // A Roostr from before 2.7 knows only the side panel's own requests.
        if (res.error === 'unknown request "pass"') return resolve({ error: `${host.host}'s Roostr is older than Roostr Ext: pull Roostr there and restart it (bun run service restart).` });
        if (res.error || res.status !== 200) return resolve({ error: res.error || `${host.host} answered ${res.status}` });
        try {
          resolve(JSON.parse(res.body));
        } catch {
          resolve({ error: `${host.host} answered with something that isn't JSON` });
        }
      });
      send({ type: "panel", id: rid, method: "pass", params: message }, host.machine);
    });

  return { host, ask, close: () => pipe.close() };
}
