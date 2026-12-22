/**
 * Drive the Chrome the person is chatting from when it is on another computer.
 * The agent's harness sends a `panel` request (`method: "browser"`) over the same
 * account-key-encrypted kind-25081 pipe as Roostr Ext (remote.ts remotePanel); the
 * computer that Chrome is connected to runs browserAct and answers with its text.
 * Nothing falls back to the agent's own Chrome: that would act in the wrong place.
 */

import { SimplePool, finalizeEvent, nip44, verifyEvent, type Event, type Filter } from "nostr-tools";
import type { BrowserTurn } from "./pass-browser";
import { loadIdentity, type Identity } from "./nostrsync";
import { REMOTE_KIND, listenRemote, pacedSend } from "./remote";

const REQUEST_TIMEOUT_MS = 60_000;
const PARTS_MAX_AGE_MS = 120_000;
const STALE_S = 60;

interface Waiting {
	resolve(text: string): void;
	reject(error: Error): void;
	timer: ReturnType<typeof setTimeout>;
	heard: number;
}

interface PartAnswer {
	at: number;
	chunks: string[];
	got: number;
}

export interface RemoteBrowserDeps {
	id: Pick<Identity, "sk" | "pk" | "conversationKey">;
	/** Publish one signed event, already paced for the relay. */
	send(event: Event): Promise<unknown>;
	now?: () => number;
}

/** One browser caller on the pipe. Feed it relay events with `receive`; `call` waits for the answer. */
export class RemoteBrowserClient {
	private readonly client = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
	private readonly pending = new Map<string, Waiting>();
	private readonly parts = new Map<string, PartAnswer>();
	private readonly seen = new Map<string, number>();
	private next = 0;

	constructor(private readonly deps: RemoteBrowserDeps) {}

	private now(): number {
		return this.deps.now?.() ?? Date.now();
	}

	filter(): Filter {
		return { kinds: [REMOTE_KIND], authors: [this.deps.id.pk], "#c": [this.client], since: Math.floor(this.now() / 1000) - STALE_S };
	}

	/** Run one browser action on `machine`, returning browserAct's page text. */
	async call(machine: string, turn: BrowserTurn, input: Record<string, unknown>): Promise<string> {
		if (!machine) throw new Error("The chat did not name a computer for its browser.");
		const id = `${this.client.slice(0, 8)}-${++this.next}`;
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const waiting: Waiting = {
			resolve,
			reject,
			heard: this.now(),
			timer: setTimeout(() => this.expire(id), REQUEST_TIMEOUT_MS),
		};
		this.pending.set(id, waiting);
		const message = { type: "panel", id, method: "browser", params: { turn, input }, zip: "gzip" };
		try {
			await this.deps.send(finalizeEvent({
				kind: REMOTE_KIND,
				created_at: Math.floor(this.now() / 1000),
				tags: [["c", this.client], ["m", machine]],
				content: nip44.encrypt(JSON.stringify(message), this.deps.id.conversationKey),
			}, this.deps.id.sk));
		} catch (error) {
			clearTimeout(waiting.timer);
			this.pending.delete(id);
			throw error;
		}
		return promise;
	}

	private expire(id: string): void {
		const waiting = this.pending.get(id);
		if (!waiting) return;
		this.pending.delete(id);
		this.parts.delete(id);
		waiting.reject(new Error("That computer didn't answer the browser request in 60 s. Is Roostr running there, with Chrome and Roostr Ext connected?"));
	}

	/** One relay event; answers for other clients, keys or requests are ignored. */
	async receive(event: Event): Promise<void> {
		const now = Math.floor(this.now() / 1000);
		if (event.kind !== REMOTE_KIND || event.pubkey !== this.deps.id.pk || Math.abs(now - event.created_at) > STALE_S || this.seen.has(event.id)) return;
		if (event.tags.find((t) => t[0] === "c")?.[1] !== this.client || !verifyEvent(event)) return;
		this.seen.set(event.id, event.created_at);
		if (this.seen.size > 1024) for (const [id, at] of this.seen) if (now - at > STALE_S) this.seen.delete(id);
		let message: Record<string, unknown>;
		try {
			message = JSON.parse(nip44.decrypt(event.content, this.deps.id.conversationKey)) as Record<string, unknown>;
		} catch {
			return;
		}
		if (message.type !== "res" || typeof message.id !== "string") return;
		const waiting = this.pending.get(message.id);
		if (!waiting) return;
		waiting.heard = this.now();
		const whole = this.assemble(message);
		if (!whole) return;
		clearTimeout(waiting.timer);
		this.pending.delete(message.id);
		if (Number(whole.status) === 0) {
			waiting.reject(new Error(String(whole.error ?? whole.body ?? "The computer gave no answer.")));
			return;
		}
		try {
			let body = String(whole.body ?? "");
			if (whole.zip === "gzip") body = Bun.gunzipSync(Buffer.from(body, "base64")).toString();
			const result = JSON.parse(body) as unknown;
			if (typeof result !== "string") throw new Error("The browser answer was not page text.");
			waiting.resolve(result);
		} catch (error) {
			waiting.reject(error instanceof Error ? error : new Error(String(error)));
		}
	}

	/** Put a split answer back together; null until all its parts are here. */
	private assemble(message: Record<string, unknown>): Record<string, unknown> | null {
		const id = String(message.id);
		if (message.parts === undefined) return message;
		const count = Number(message.parts);
		const part = Number(message.part);
		if (!Number.isInteger(count) || count < 1 || !Number.isInteger(part) || part < 0 || part >= count) return null;
		const cutoff = this.now() - PARTS_MAX_AGE_MS;
		for (const [key, answer] of this.parts) if (answer.at < cutoff) this.parts.delete(key);
		let answer = this.parts.get(id);
		if (!answer || answer.chunks.length !== count) {
			answer = { at: this.now(), chunks: new Array<string>(count), got: 0 };
			this.parts.set(id, answer);
		}
		if (answer.chunks[part] === undefined) {
			answer.chunks[part] = String(message.body ?? "");
			answer.got++;
		}
		if (answer.got < count) return null;
		this.parts.delete(id);
		return { ...message, body: answer.chunks.join("") };
	}
}

let live: Promise<RemoteBrowserClient> | null = null;

/** The account's browser caller, connected on first use and kept with the sync process. */
async function liveClient(): Promise<RemoteBrowserClient> {
	const id = await loadIdentity();
	if (!id) throw new Error("This computer has no account key for the browser request.");
	const pool = new SimplePool({ enablePing: true, enableReconnect: true });
	const reached = await Promise.allSettled(id.relays.map((url) => pool.ensureRelay(url, { connectionTimeout: 10_000 })));
	if (!reached.some((r) => r.status === "fulfilled")) {
		pool.close(id.relays);
		throw new Error("No relay is reachable for the browser request.");
	}
	const send = pacedSend((event) => Promise.any(pool.publish(id.relays, event)));
	const client = new RemoteBrowserClient({ id, send });
	listenRemote(pool, id.relays, () => client.filter(), (event) => void client.receive(event));
	return client;
}

/** Browser action on another computer; local actions never come here. */
export async function browserOnComputer(machine: string, turn: BrowserTurn, input: Record<string, unknown>): Promise<string> {
	live ??= liveClient().catch((error) => {
		live = null;
		throw error;
	});
	return (await live).call(machine, turn, input);
}
