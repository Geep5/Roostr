/**
 * Remote Roostr, the host side: Roostr Ext on a computer without Roostr
 * reaches this computer's store over the account's relays.
 *
 * Kind 25081 (ephemeral), content NIP-44 self-encrypted with the account
 * key (the same conversation key as nostrsync.ts), signed by it: only the
 * account's own key is heard - holding the key is the access. A client
 * tags everything it sends `["c", <client id>]`, a request to one computer
 * also `["m", <machine_id>]`; every answer carries the client's `c`.
 *
 *   who                    → here {machine, host}
 *   panel {id,method,params} → res {id,status:200,body: the value as JSON}
 *                            | {id,status:0,error}: Roostr Ext's own
 *                            requests (remotePanel): the side panel's
 *                            (websites.ts websiteRequest - the spaces for
 *                            the page's site, its Website object in one)
 *                            and the popup's logins ("pass", pass.ts
 *                            passRequest: the watch list, a sign-in made in
 *                            that Chrome), as the extension's link and
 *                            native host have them
 *
 * A body over 24 000 characters (or too big for one event) goes in parts
 * `{part, parts}` (0-based); an event's parts share an `eid`.
 *
 * One store event-stream subscription serves every subscribed client; it
 * opens with the first and closes when the last one's ttl runs out.
 * Runs in the sync process, next to the sync loop (sync.ts), with its own
 * relay connection, in either sync mode.
 */

import { SimplePool, finalizeEvent, nip44, verifyEvent, type Event, type Filter } from "nostr-tools";
import { hostname } from "node:os";
import { API, apiFetch, deleteField, flag, setField, str, sv } from "./api";
import { websiteRequest } from "./websites";
import { MAIN_KEY, ownMachine } from "./machine";
import { loadIdentity, type Identity } from "./nostrsync";
import { passRequest } from "./pass";
import { browserAct, type BrowserTurn } from "./pass-browser";
import { machineId } from "./roster";

export const REMOTE_KIND = 25081;
/** A body (or event payload) longer than this goes in parts. */
export const REMOTE_PART_CHARS = 60_000;
/** A body (or event payload) longer than this goes gzipped, base64 (`zip: "gzip"`): store JSON shrinks about tenfold, so far fewer relay events. */
export const REMOTE_ZIP_CHARS = 16_000;
/** NIP-44 takes at most 65 535 bytes of plaintext; a part's whole message stays under this. */
const NIP44_MAX_BYTES = 65_000;
/** The relay takes at most 30 events a second per connection (relay/src/nostr.odin MAX_EVENTS_PER_WINDOW): stay under it. */
export const REMOTE_EVENTS_PER_S = 20;
/** A refused ("rate-limited") event is sent again after a second, at most this many times. */
const RATE_RETRIES = 6;
/** Older (or further ahead) than this: a stale or replayed request, ignored. */
export const REMOTE_STALE_S = 60;
const DEFAULT_TTL_MS = 120_000;
const MAX_TTL_MS = 10 * 60_000;
const REQUEST_TIMEOUT_MS = 60_000;
/** Error-badge prefix this module owns on the Computer object. */
export const REMOTE_BADGE = "Remote Roostr can't start";

const log = (message: string): void => console.log(`[remote] ${message}`);

/** Split a body into parts of at most REMOTE_PART_CHARS characters whose message still fits one NIP-44 event; one part when it fits whole. */
export function remoteParts(body: string, fits: (part: string) => boolean): string[] {
	const parts: string[] = [];
	let at = 0;
	do {
		let end = Math.min(body.length, at + REMOTE_PART_CHARS);
		while (end - at > 1 && !fits(body.slice(at, end))) end = at + Math.ceil((end - at) / 2);
		// Never cut between the two halves of a surrogate pair.
		const code = body.charCodeAt(end - 1);
		if (end < body.length && end - at > 1 && code >= 0xd800 && code <= 0xdbff) end--;
		parts.push(body.slice(at, end));
		at = end;
	} while (at < body.length);
	return parts;
}

export interface RemoteDeps {
	/** The account key: requests are heard from it only, answers signed and self-encrypted with it. */
	id: Pick<Identity, "sk" | "pk" | "conversationKey">;
	/** This computer's machine_id. */
	machine: string;
	/** This computer's name, as `here` shows it, and whether it is the account's main computer (its Computer's "Main computer"). */
	host: () => Promise<{ host: string; main: boolean }>;
	/** A request to the store, authenticated; `path` starts with /api/. */
	store: (path: string, init?: RequestInit) => Promise<Response>;
	/** Roostr Ext's own request (remotePanel): its value, or an error saying why not. */
	panel: (method: string, params: Record<string, unknown>) => Promise<unknown>;
	/** Hand a signed event to the relays. */
	send: (event: Event) => Promise<void>;
	/** The clock (ms); a test seam. */
	now?: () => number;
}

interface RemoteMessage {
	type?: unknown;
	id?: unknown;
	method?: unknown;
	path?: unknown;
	body?: unknown;
	params?: unknown;
	ttl?: unknown;
	/** "gzip": the client unpacks gzipped bodies. */
	zip?: unknown;
}

export class RemoteAnswerer {
	private readonly deps: RemoteDeps;
	/** Request event ids already handled, by created_at: a relay's echo or a replay is heard once. */
	private readonly seen = new Map<string, number>();
	/** Event-stream clients: client id → when its subscription ends (ms). */
	private readonly clients = new Map<string, number>();
	/** Clients that said they unpack gzip (`zip: "gzip"` on a request or subscription); older ones get plain parts. */
	private readonly gzipClients = new Set<string>();
	private stream: AbortController | null = null;
	private sweep: Timer | undefined;

	private readonly now: () => number;

	constructor(deps: RemoteDeps) {
		this.deps = deps;
		this.now = deps.now ?? Date.now;
	}

	/** The relay subscription: this account's own remote messages. */
	filter(now = Math.floor(this.now() / 1000)): Filter {
		return { kinds: [REMOTE_KIND], authors: [this.deps.id.pk], since: now - REMOTE_STALE_S };
	}

	/** Clients whose event subscription is still running. */
	subscribers(): string[] {
		this.prune();
		return [...this.clients.keys()];
	}

	/** One relay event. Anything not for this computer, from another key, stale or seen before is dropped without a word. */
	async receive(event: Event): Promise<void> {
		if (event.kind !== REMOTE_KIND || event.pubkey !== this.deps.id.pk) return;
		const now = Math.floor(this.now() / 1000);
		if (Math.abs(now - event.created_at) > REMOTE_STALE_S || this.seen.has(event.id)) return;
		const client = event.tags.find((t) => t[0] === "c")?.[1];
		if (!client) return;
		const target = event.tags.find((t) => t[0] === "m")?.[1];
		if (target !== undefined && target !== this.deps.machine) return;
		if (!verifyEvent(event)) return;
		this.remember(event.id, event.created_at, now);
		let message: RemoteMessage;
		try {
			message = JSON.parse(nip44.decrypt(event.content, this.deps.id.conversationKey)) as RemoteMessage;
		} catch {
			return;
		}
		if (message.type === "who") {
			await this.reply(client, { type: "here", machine: this.deps.machine, ...(await this.deps.host()) });
			return;
		}
		// Requests and subscriptions name their computer; `who` alone goes to every one.
		if (target !== this.deps.machine) return;
		if (message.zip === "gzip") this.gzipClients.add(client);
		if (message.type === "req") await this.answer(client, message);
		else if (message.type === "panel") await this.answerPanel(client, message);
		else if (message.type === "events") this.subscribe(client, message.ttl);
	}

	private remember(id: string, createdAt: number, now: number): void {
		if (this.seen.size >= 1024) for (const [seenId, at] of this.seen) if (now - at > REMOTE_STALE_S) this.seen.delete(seenId);
		this.seen.set(id, createdAt);
	}

	private async answer(client: string, message: RemoteMessage): Promise<void> {
		const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
		if (id === null) return;
		const method = message.method === "POST" ? "POST" : message.method === "GET" || message.method === undefined ? "GET" : null;
		const path = typeof message.path === "string" ? message.path : "";
		const body = typeof message.body === "string" ? message.body : null;
		if (!method) return this.reply(client, { type: "res", id, status: 0, error: `unsupported method ${String(message.method)}` });
		if (!path.startsWith("/") || !new URL(path, "http://store").pathname.startsWith("/api/")) {
			return this.reply(client, { type: "res", id, status: 0, error: `not a store path: ${path.slice(0, 120)}` });
		}
		if (new URL(path, "http://store").pathname === "/api/events") {
			return this.reply(client, { type: "res", id, status: 0, error: "the event stream comes through an events subscription" });
		}
		let status: number;
		let text: string;
		try {
			const res = await this.deps.store(path, {
				method,
				...(method === "POST" && body !== null ? { body, headers: { "Content-Type": "application/json" } } : {}),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
			status = res.status;
			text = await res.text();
		} catch (err) {
			return this.reply(client, { type: "res", id, status: 0, error: `store unreachable: ${err instanceof Error ? err.message : String(err)}` });
		}
		await this.replyParts(client, { type: "res", id, status }, text);
	}

	/** A panel request: answered like a store request, its value as the body. */
	private async answerPanel(client: string, message: RemoteMessage): Promise<void> {
		const id = typeof message.id === "string" || typeof message.id === "number" ? message.id : null;
		if (id === null) return;
		const params = message.params && typeof message.params === "object" ? (message.params as Record<string, unknown>) : {};
		let body: string;
		try {
			body = JSON.stringify(await this.deps.panel(typeof message.method === "string" ? message.method : "", params));
		} catch (err) {
			return this.reply(client, { type: "res", id, status: 0, error: err instanceof Error ? err.message : String(err) });
		}
		await this.replyParts(client, { type: "res", id, status: 200 }, body);
	}

	private subscribe(client: string, ttlValue: unknown): void {
		const ttl = typeof ttlValue === "number" && Number.isFinite(ttlValue) ? Math.min(ttlValue, MAX_TTL_MS) : DEFAULT_TTL_MS;
		if (ttl <= 0) {
			this.clients.delete(client);
			this.prune();
			return;
		}
		if (!this.clients.has(client)) log(`client ${client.slice(0, 8)} subscribed to events (${Math.round(ttl / 1000)}s, renewed while its panel is open)`);
		this.clients.set(client, this.now() + ttl);
		this.openStream();
		this.scheduleSweep();
	}

	/** Drop clients past their ttl; nobody left closes the store subscription. */
	private prune(): void {
		const now = this.now();
		for (const [client, until] of this.clients) if (until <= now) this.clients.delete(client);
		if (this.clients.size === 0) {
			this.stream?.abort();
			this.stream = null;
		}
	}

	private scheduleSweep(): void {
		clearTimeout(this.sweep);
		if (this.clients.size === 0) return;
		const next = Math.min(...this.clients.values());
		this.sweep = setTimeout(() => {
			this.prune();
			this.scheduleSweep();
		}, Math.max(0, next - this.now()) + 5);
	}

	/** Stop everything: the store subscription and the ttl timer. */
	close(): void {
		this.clients.clear();
		this.prune();
		clearTimeout(this.sweep);
	}

	/** The store's event stream while anyone is subscribed; reopened after a store restart. */
	private openStream(): void {
		if (this.stream) return;
		const abort = new AbortController();
		this.stream = abort;
		void (async () => {
			while (!abort.signal.aborted) {
				try {
					const res = await this.deps.store("/api/events", { signal: abort.signal });
					if (!res.ok || !res.body) throw new Error(`events: ${res.status}`);
					const decoder = new TextDecoder();
					let buf = "";
					for await (const chunk of res.body) {
						buf += decoder.decode(chunk as Uint8Array, { stream: true });
						let idx: number;
						while ((idx = buf.indexOf("\n\n")) >= 0) {
							const frame = buf.slice(0, idx);
							buf = buf.slice(idx + 2);
							const data = frame.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(line.startsWith("data: ") ? 6 : 5));
							if (data.length > 0) await this.forward(data.join("\n"));
						}
					}
				} catch {
					/* the store restarted, or nobody is subscribed any more */
				}
				if (abort.signal.aborted) return;
				await Bun.sleep(1000);
			}
		})();
	}

	/** One store event-stream payload to every client still subscribed. */
	private async forward(data: string): Promise<void> {
		this.prune();
		// Direct-line WebRTC is disabled on bridge/remote backends. Its signals are frequent and
		// would starve object commits at the relay's 20-events/s cap, so never forward them.
		try {
			const frame = JSON.parse(data) as { type?: unknown; signal?: unknown };
			if (frame.type === "signal" || frame.signal !== undefined) return;
		} catch {
			// A malformed frame is the app's to ignore, not a reason to hold up later commits.
		}
		const eid = crypto.randomUUID();
		for (const client of this.clients.keys()) await this.replyParts(client, { type: "event", eid }, data, "data");
	}

	/** A message whose `field` (body/data) may need parts; a whole one carries no part fields (nor `eid`). */
	private async replyParts(client: string, head: Record<string, unknown>, text: string, field = "body"): Promise<void> {
		if (text.length > REMOTE_ZIP_CHARS && this.gzipClients.has(client)) {
			head = { ...head, zip: "gzip" };
			text = Buffer.from(Bun.gzipSync(Buffer.from(text))).toString("base64");
		}
		const parts = remoteParts(text, (part) => Buffer.byteLength(JSON.stringify({ ...head, part: 0, parts: 1, [field]: part })) <= NIP44_MAX_BYTES);
		if (parts.length === 1) {
			const { eid: _eid, ...whole } = head;
			return this.reply(client, { ...whole, [field]: text });
		}
		for (let i = 0; i < parts.length; i++) await this.reply(client, { ...head, part: i, parts: parts.length, [field]: parts[i] });
	}

	private async reply(client: string, message: Record<string, unknown>): Promise<void> {
		const event = finalizeEvent({
			kind: REMOTE_KIND,
			created_at: Math.floor(this.now() / 1000),
			tags: [["c", client]],
			content: nip44.encrypt(JSON.stringify(message), this.deps.id.conversationKey),
		}, this.deps.id.sk);
		// Our own answers come back from the relay; they are no request.
		this.seen.set(event.id, event.created_at);
		try {
			await this.deps.send(event);
		} catch {
			/* no relay took it: the client asks again */
		}
	}
}

/** This computer's Error says the answerer could not start; a later start clears what it wrote. Never over a crash report or a person's note. */
async function reportStart(problem: string): Promise<void> {
	try {
		const mine = await ownMachine();
		if (!mine) return;
		const current = str(mine.fields, "error");
		const ours = current.startsWith(REMOTE_BADGE);
		if (problem) {
			const next = `${REMOTE_BADGE} - ${problem}`.slice(0, 600);
			if ((!current || ours) && current !== next) await setField(mine.id, "error", sv(next));
		} else if (ours) await deleteField(mine.id, "error");
	} catch (err) {
		log(`could not update this computer's Error: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * `publish` paced under the relay's per-connection limit: sends take turns at most `perSecond` a
 * second, and one the relay refuses as rate-limited goes again a second later (RATE_RETRIES times).
 */
export function pacedSend(
	publish: (event: Event) => Promise<unknown>,
	{ perSecond = REMOTE_EVENTS_PER_S, sleep = (ms: number) => Bun.sleep(ms), now = Date.now }: { perSecond?: number; sleep?: (ms: number) => Promise<unknown>; now?: () => number } = {},
): (event: Event) => Promise<void> {
	const gap = 1000 / perSecond;
	let next = 0;
	return async (event) => {
		for (let attempt = 0; ; attempt++) {
			const at = Math.max(now(), next);
			next = at + gap;
			if (at > now()) await sleep(at - now());
			try {
				await publish(event);
				return;
			} catch (err) {
				const why = err instanceof AggregateError ? err.errors.map((e) => String(e?.message ?? e)).join("; ") : String(err);
				if (!/rate-limited/i.test(why) || attempt >= RATE_RETRIES) throw err;
				next = Math.max(next, now() + 1000);
			}
		}
	};
}

/** Test seam for the remote browser action; null restores browserAct. */
let remoteBrowserAction = browserAct;
export function setRemoteBrowserAction(next: typeof browserAct | null): void {
	remoteBrowserAction = next ?? browserAct;
}

/**
 * Roostr Ext's own requests over the relay: "pass" (the popup's logins, pass.ts passRequest - only
 * its watch list and a cookie delivery, checked as GET /pass/watch and POST /pass/cookies are);
 * "browser" (remote-browser.ts: an agent driving the Chrome its chat came from, on this computer);
 * else the side panel's (websites.ts websiteRequest: "website", "website_open"). Nothing else.
 */
export function remotePanel(method: string, params: Record<string, unknown>): Promise<unknown> {
	if (method === "browser") {
		const turn = params.turn;
		const input = params.input;
		if (typeof turn !== "object" || turn === null || Array.isArray(turn) || typeof input !== "object" || input === null || Array.isArray(input)) {
			return Promise.reject(new Error("browser needs its turn and input"));
		}
		const value = turn as Record<string, unknown>;
		if (["agentId", "surface", "space"].some((key) => typeof value[key] !== "string")) {
			return Promise.reject(new Error("browser needs the agent, chat and space ids"));
		}
		if (value.tab !== undefined && (typeof value.tab !== "number" || !Number.isInteger(value.tab) || value.tab < 0)) {
			return Promise.reject(new Error("browser tab must be a Chrome tab id"));
		}
		return remoteBrowserAction(turn as BrowserTurn, input as Record<string, unknown>);
	}
	return method === "pass" ? passRequest(params) : websiteRequest(method, params);
}

/**
 * Hear `filter`'s events from every relay, each copy: the caller drops repeats by event id.
 * Not pool.subscribeMany: it keeps every event id for the subscription's life, and nostr-tools cuts
 * that id out of the raw message with slice(), which in Bun keeps the whole message (up to 64 KB) in memory.
 */
export function listenRemote(pool: SimplePool, relays: string[], filter: () => Filter, onevent: (event: Event) => void): void {
	for (const url of relays) {
		pool.ensureRelay(url, { connectionTimeout: 10_000 }).then(
			(relay) => void relay.subscribe([filter()], { onevent }),
			(err) => log(`not listening on ${url}: ${err instanceof Error ? err.message : String(err)}`),
		);
	}
}

/** Connect to the account's relays and answer; throws when no relay can be reached. */
async function startOnce(id: Identity): Promise<RemoteAnswerer> {
	const machine = await machineId();
	const pool = new SimplePool({ enablePing: true, enableReconnect: true });
	const reached = await Promise.allSettled(id.relays.map((url) => pool.ensureRelay(url, { connectionTimeout: 10_000 })));
	if (!reached.some((r) => r.status === "fulfilled")) {
		pool.close(id.relays);
		throw new Error(`no relay reachable (${id.relays.join(", ")})`);
	}
	const answerer = new RemoteAnswerer({
		id,
		machine,
		host: async () => {
			const mine = await ownMachine().catch(() => undefined);
			return { host: (mine && str(mine.fields, "name")) || hostname(), main: !!mine && flag(mine.fields, MAIN_KEY) };
		},
		store: (path, init) => apiFetch(`${API}${path}`, init),
		panel: remotePanel,
		send: pacedSend((event) => Promise.any(pool.publish(id.relays, event))),
	});
	listenRemote(pool, id.relays, () => answerer.filter(), (event) => void answerer.receive(event));
	log(`answering for this computer (${machine.slice(0, 8)}) on ${id.relays.join(", ")}`);
	return answerer;
}

/** Start answering remote clients; retried every minute while no relay answers, with the reason on this computer's Error. */
export async function startRemoteAnswerer(): Promise<void> {
	const id = await loadIdentity();
	if (!id || id.relays.length === 0) {
		log("no nostr key or relays - remote access off");
		return;
	}
	for (;;) {
		try {
			await startOnce(id);
			await reportStart("");
			return;
		} catch (err) {
			const problem = (err instanceof Error ? err.message : String(err)).split("\n")[0].slice(0, 300);
			log(`can't start: ${problem}; retrying in 60s`);
			await reportStart(problem);
			await Bun.sleep(60_000);
		}
	}
}
