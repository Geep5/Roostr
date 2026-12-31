/**
 * HTTP client for the Roostr Odin server. The harness is a pure client of
 * the store: every read is /api/objects | /api/query, every write is
 * /api/mutate, and wakeups arrive over /api/events SSE. Nothing here holds
 * state that the store doesn't.
 */

import { API, apiFetch } from "./local-api-auth";
import { withZone } from "./zone";
import type { LiveEvent, LiveSignal } from "./types";
export { API, apiFetch } from "./local-api-auth";

export interface ValueJSON {
	stringValue?: string;
	intValue?: number;
	floatValue?: number;
	boolValue?: boolean;
	valuesValue?: { items: ValueJSON[] };
	listValue?: { values: string[] };
	linkValue?: { targetId: string; relationKey?: string };
	mapValue?: { entries: Record<string, ValueJSON> };
}

export interface BlockJSON {
	id: string;
	childrenIds: string[];
	content: {
		/** `marks` are inline formatting ranges (bold, links, mentions); `color` the text colour. */
		text?: { text: string; style: number; checked?: boolean; marks?: Array<{ from: number; to: number; type: number; param?: string }>; color?: string };
		/** `data` is base64 protobuf, e.g. a Conversation on a thread root;
		 *  nothing here parses it. */
		custom?: { contentType: string; data?: string; meta?: Record<string, string> };
		layout?: { style: number };
	};
}

export interface AgentEndpoint {
	objectId: string;
	agentId: string;
}

export interface AgentMessage {
	id: string;
	exchangeId: string;
	sender: AgentEndpoint;
	recipients: AgentEndpoint[];
	text: string;
	replyTo: string;
	sentAt: number;
	title: string;
	requestReply: boolean;
	historical: boolean;
	operation: string;
	author: string;
	unknown?: string;
}

export interface MessageDelivery {
	recipient: AgentEndpoint;
	status: "pending" | "delivered" | "failed";
	error: string;
	at: number;
}

export interface MessageProcessing {
	status: "pending" | "awaiting_approval" | "processing" | "processed" | "failed" | "held";
	owner: string;
	error: string;
	at: number;
}

export interface MailboxEntry {
	message: AgentMessage;
	threadId: string;
	incoming: boolean;
	outgoing: boolean;
	deliveries: MessageDelivery[];
	processing: MessageProcessing;
}

export interface ObjectJSON {
	id: string;
	typeKey: string;
	fields: Record<string, ValueJSON>;
	blocks: BlockJSON[];
	deleted: boolean;
	createdAt: number;
	updatedAt: number;
	mailbox?: MailboxEntry[];
}

export interface QueryRow {
	id: string;
	typeKey: string;
	name?: string;
	createdAt: number;
	updatedAt: number;
	fields: Record<string, ValueJSON>;
}

export async function fetchObject(id: string): Promise<ObjectJSON> {
	const res = await apiFetch(`${API}/api/objects/${id}`);
	if (!res.ok) throw new Error(`objects/${id}: ${res.status}`);
	return res.json() as Promise<ObjectJSON>;
}

export async function query(body: Record<string, unknown>): Promise<QueryRow[]> {
	const res = await apiFetch(`${API}/api/query`, { method: "POST", body: JSON.stringify(withZone(body)) });
	if (!res.ok) throw new Error(`query: ${res.status}`);
	const out = (await res.json()) as { records: QueryRow[] };
	return out.records;
}

/** Which machine serves an object; `core/serving.odin` is the rule, `docs/object-serving.md` the spec. */
export interface Serving {
	/** "" when nothing pins the object, no agent it names is pinned, and no machine qualifies. */
	machineId: string;
	reason: "self" | "pinned" | "pinned-uncapable" | "agent" | "agent-capable" | "capability" | "unsatisfied" | "unserved";
	/** Catalog keys of the machine skills the object's Skills need. */
	skills: string[];
	/** Machine ids serving every required capability (capability object + active install), sorted. */
	candidates: string[];
}

/** Resolve serving for many objects in one round trip; an id with no object resolves `unserved`. */
export async function servingFor(objectIds: string[]): Promise<Record<string, Serving>> {
	if (objectIds.length === 0) return {};
	const res = await apiFetch(`${API}/api/serving`, { method: "POST", body: JSON.stringify({ objectIds }) });
	if (!res.ok) throw new Error(`serving: ${res.status}`);
	return res.json() as Promise<Record<string, Serving>>;
}

/**
 * Every match, a page at a time. `total` is the unpaged count, so a
 * complete read costs one request unless the set really is larger than
 * a page. Use it wherever a partial answer is a bug — skill catalogs,
 * agent rosters — rather than guessing a cap a growing vault will
 * quietly outrun. Agent-facing tools keep their small explicit limits:
 * there the cap is the point.
 */
export async function queryAll(asked: Record<string, unknown>, page = 500): Promise<QueryRow[]> {
	const body = withZone(asked);
	const fetchPage = async (offset: number): Promise<{ total: number; records: QueryRow[] }> => {
		const res = await apiFetch(`${API}/api/query`, {
			method: "POST",
			body: JSON.stringify({ ...body, offset, limit: page }),
		});
		if (!res.ok) throw new Error(`query: ${res.status}`);
		return (await res.json()) as { total: number; records: QueryRow[] };
	};
	const first = await fetchPage(0);
	if (first.records.length >= first.total) return first.records;
	const out = first.records.slice();
	while (out.length < first.total) {
		const next = await fetchPage(out.length);
		if (next.records.length === 0) break; // concurrent delete shrank the set
		out.push(...next.records);
	}
	return out;
}

/**
 * One mutation. A refusal is a 400 with `{ok: false, error}`; the error
 * text is the contract (`"occurrence already fired"`, `"object does not
 * repeat"`, …), so it is what the thrown Error carries - not the status.
 */
export async function mutate(action: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
	const res = await apiFetch(`${API}/api/mutate`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ action, ...params }),
	});
	const out = (await res.json().catch(() => null)) as (Record<string, unknown> & { ok?: boolean; error?: string }) | null;
	if (!res.ok) throw new Error(out?.error || `mutate ${action}: ${res.status}`);
	if (!out?.ok) throw new Error(out?.error || `mutate ${action} failed`);
	return out;
}

/** The mutation guard's refusal: the object, or the space it lives in, was vanished or left (core mutation guard). */
export function wasDeleted(err: unknown): err is Error {
	return err instanceof Error && /^(space|object) .*was deleted/.test(err.message);
}

/** The synced vanish ledger object (src/vanish.odin); its commit means the vanished set changed. */
export const VANISH_LOG_ID = "__vanished__";

/** One id the local vanish ledger drops; `left`: this identity left that space, so nobody else is affected. */
export interface VanishedEntry {
	objectId: string;
	at: number;
	left?: true;
}

/** Every id the ledger drops: its own entries plus every object living in a vanished or left space. */
export async function vanishedEntries(): Promise<VanishedEntry[]> {
	const res = await apiFetch(`${API}/api/vanished`);
	if (!res.ok) throw new Error(`vanished: ${res.status}`);
	return ((await res.json()) as { vanished: VanishedEntry[] }).vanished;
}

// ── Field helpers ────────────────────────────────────────────────

export const str = (fields: Record<string, ValueJSON>, key: string): string =>
	fields[key]?.stringValue ?? "";

export const num = (fields: Record<string, ValueJSON>, key: string): number | undefined => {
	const v = fields[key];
	return v?.intValue ?? v?.floatValue;
};

export const flag = (fields: Record<string, ValueJSON>, key: string): boolean =>
	fields[key]?.boolValue === true;

export const list = (fields: Record<string, ValueJSON>, key: string): string[] =>
	(fields[key]?.valuesValue?.items ?? []).map((i) => i.stringValue ?? "").filter(Boolean);

/** A single-choice property: plain text, or the one-item list a select
 *  (status) picker stores. `model` is written both ways. */
export const choice = (fields: Record<string, ValueJSON>, key: string): string =>
	str(fields, key) || list(fields, key)[0] || "";

/**
 * The object's guest list: agent ids its `agent` property names. Reads the
 * link list, and the single string the field held before it became one.
 */
export const guestAgents = (fields: Record<string, ValueJSON>): string[] => {
	const v = fields["agent"];
	if (!v) return [];
	if (v.stringValue) return [v.stringValue];
	if (v.linkValue?.targetId) return [v.linkValue.targetId];
	return (v.valuesValue?.items ?? []).flatMap((i) => (i.stringValue ? [i.stringValue] : i.linkValue?.targetId ? [i.linkValue.targetId] : []));
};

/**
 * A stored value as plain JSON for an agent: links as their target ids,
 * maps as objects, lists of either. Only strings used to survive - a
 * query's filters, an agent's credentials, a task's agent all read as
 * null, and an agent guessed at a view it could not see.
 */
export function plainValue(v: ValueJSON | undefined): unknown {
	if (!v) return null;
	if (v.stringValue !== undefined) return v.stringValue;
	if (v.intValue !== undefined) return v.intValue;
	if (v.floatValue !== undefined) return v.floatValue;
	if (v.boolValue !== undefined) return v.boolValue;
	if (v.linkValue) return v.linkValue.targetId ?? null;
	if (v.valuesValue) return v.valuesValue.items.map(plainValue);
	if (v.mapValue) return Object.fromEntries(Object.entries(v.mapValue.entries ?? {}).map(([k, x]) => [k, plainValue(x)]));
	return null;
}

export const sv = (s: string): ValueJSON => ({ stringValue: s });
export const iv = (n: number): ValueJSON => ({ intValue: Math.round(n) });
export const fv = (n: number): ValueJSON => ({ floatValue: n });
export const bv = (b: boolean): ValueJSON => ({ boolValue: b });
export const lv = (items: string[]): ValueJSON => ({ valuesValue: { items: items.map(sv) } });

export const setField = (id: string, key: string, value: ValueJSON) =>
	mutate("set_field", { object_id: id, key, value });

export const deleteField = (id: string, key: string) => mutate("delete_field", { object_id: id, key });

/**
 * Mark a harness-seeded property/type `system: true` (the app will not delete it).
 * Engine built-ins (`bundled`) and already-marked rows are left alone. Returns whether it wrote.
 */
export async function markSystem(row: { id: string; fields: Record<string, ValueJSON> }): Promise<boolean> {
	if (flag(row.fields, "bundled") || flag(row.fields, "system")) return false;
	await setField(row.id, "system", bv(true));
	row.fields["system"] = bv(true);
	return true;
}

export const createObject = async (name: string, typeKey: string, fields?: Record<string, ValueJSON>, id?: string) =>
	(await mutate("create", { name, type_key: typeKey, fields, ...(id ? { id } : {}) })) as { id: string; existed?: boolean };

/**
 * A default seeded under a fixed id (create-if-absent, so two computers make
 * one). False when that id was deleted for good: a person removed it, and a
 * default a person removed is never made again - and never stops a seeder.
 */
export async function createDefault(name: string, typeKey: string, fields: Record<string, ValueJSON>, id: string): Promise<boolean> {
	try {
		await createObject(name, typeKey, fields, id);
		return true;
	} catch (err) {
		if (/was deleted/i.test(err instanceof Error ? err.message : String(err))) return false;
		throw err;
	}
}

/** The spaces this identity owns (`owner` ""): a space someone shared with you is theirs to set up. `icon`: an emoji or a picture's address, "" for none. */
export async function ownedSpaces(): Promise<Array<{ id: string; name: string; icon: string }>> {
	const res = await apiFetch(`${API}/api/channels`);
	if (!res.ok) throw new Error(`spaces: HTTP ${res.status}`);
	return ((await res.json()) as Array<{ id: string; name: string; owner: string; icon?: string }>).filter((s) => !s.owner).map((s) => ({ ...s, icon: s.icon ?? "" }));
}

/**
 * Append a chat message block; `asAuthor` attributes it to the agent.
 *
 * `threadId` empty = the object's human discussion, which is what every
 * human-facing caller wants; an agent's own transcript and an A2A exchange
 * pass the thread they live in (`$lib/conv`).
 */
export const chatPost = async (objectId: string, text: string, asAuthor = "", replyTo = "", threadId = "", work: ReplyWork = {}) =>
	(await mutate("chat_post", {
		object_id: objectId,
		text,
		as_author: asAuthor,
		reply_to: replyTo,
		thread_id: threadId,
		...(work.thinking ? { thinking: work.thinking } : {}),
		...(work.thoughtMs !== undefined ? { thought_ms: work.thoughtMs } : {}),
	})) as {
		id: string;
		threadId: string;
	};

/** An agent reply's record of its work (live.ts): its `thinking` JSON and how long it worked. */
export interface ReplyWork {
	thinking?: string;
	thoughtMs?: number;
}

/** Append an arbitrary block (used for tool_use / tool_result / compaction). */
export const addBlock = (objectId: string, block: Partial<BlockJSON>, targetId = "", position = 0) =>
	mutate("block_add", { object_id: objectId, block, target_id: targetId, position });

/** The ephemeral frames on the change stream (core/live.odin, core/signal.odin). */
export interface EphemeralHandlers {
	/** Live progress; `relay` false: its publisher reached every viewer directly, keep it off the relays. */
	live?: (live: LiveEvent, origin: "local" | "relay", relay: boolean) => void;
	/** A live-line signal; `space`: the shared space a relayed one came through ("" = this account). */
	signal?: (signal: LiveSignal, origin: "local" | "relay", space: string) => void;
}

/** Subscribe to commits; onConnected also runs after every reconnection. */
export function subscribe(onObject: (objectId: string) => void, onConnected?: () => void, ephemeral: EphemeralHandlers = {}): void {
	void (async () => {
		for (;;) {
			try {
				const res = await apiFetch(`${API}/api/events`);
				if (!res.ok) throw new Error(`events: ${res.status}`);
				const reader = res.body?.getReader();
				if (!reader) throw new Error("no SSE body");
				onConnected?.();
				const decoder = new TextDecoder();
				let buf = "";
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buf += decoder.decode(value, { stream: true });
					let idx: number;
					while ((idx = buf.indexOf("\n\n")) >= 0) {
						const frame = buf.slice(0, idx);
						buf = buf.slice(idx + 2);
						const m = frame.match(/^data: (.+)$/m);
						if (!m) continue;
						try {
							const parsed = JSON.parse(m[1]) as { objectId?: string; type?: string; origin?: "local" | "relay"; live?: LiveEvent; relay?: boolean; signal?: LiveSignal; space?: string };
							if (parsed.objectId) onObject(parsed.objectId);
							else if (parsed.type === "live" && parsed.live) ephemeral.live?.(parsed.live, parsed.origin ?? "local", parsed.relay !== false);
							else if (parsed.type === "signal" && parsed.signal) ephemeral.signal?.(parsed.signal, parsed.origin ?? "local", parsed.space ?? "");
						} catch {
							/* hello frame etc. */
						}
					}
				}
			} catch {
				/* server restart — retry */
			}
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, 1000);
			await promise;
		}
	})();
}
