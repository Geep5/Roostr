/**
 * Roostr Ext's side panel chat (roostr-pass/sidepanel.js), served over the
 * same ticketed link as the `browser` tool (pass-browser.ts): the extension
 * asks ({type:"request", id, method, params}), the harness answers
 * ({type:"reply", id, ok, value | error}) and pushes what changes in the
 * chat it shows ({type:"event", ...}). The extension never holds a token of
 * the store's: everything it reads or writes goes through these methods.
 *
 * In each space the side panel talks with this computer's own agent there
 * (computer-agent.ts), on that agent's own page - the same chat the app
 * shows there, on every device.
 *
 * - spaces: the person's spaces.
 * - agents {space}: the space's agents, for @-mentions.
 * - open {space}: the chat (made with its agent if need be) and its recent
 *   messages; from then on its new messages and the live progress of the
 *   agents answering there (thinking, steps) are pushed.
 * - post {space, text, context?}: a message from the person in that chat:
 *   their words only. One that @-mentions none of the space's agents tags
 *   the computer's agent (meta `tags`, no "@Name" in the words) so it wakes;
 *   any agent it @-mentions is woken as in the app. `context` - the page
 *   their browser shows - goes on the message's meta `context`: the agents
 *   read it (conversation.ts), no chat shows it.
 * - me: the person's name and picture (their Roostr profile).
 * - file {id}: an image attached to a message, for showing it inline.
 */

import { API, apiFetch, fetchObject, mutate, queryAll, str, subscribe, type ObjectJSON, type QueryRow } from "./api";
import { messageFiles } from "./attachments";
import { computerAgent } from "./computer-agent";
import { humanRef } from "./conv";
import { blobDir, ensureBlob } from "./files";
import { chatBlocks, isAgentAuthor, mentions } from "./surfaces";
import { readProfile } from "./profile";
import type { LiveEvent } from "./types";

/** How many of a chat's newest messages the panel shows. */
const RECENT = 60;
/** Images up to this size are sent to the panel inline. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

export interface ChatAgent {
	id: string;
	name: string;
	icon: string;
}

export interface ChatMessage {
	id: string;
	/** An agent's id, or "" for a person. */
	agent: string;
	name: string;
	ts: number;
	text: string;
	files: string[];
}

/** What the chat needs of the store and this computer; swapped in tests. */
export interface ChatEnv {
	spaces(): Promise<Array<{ id: string; name: string; icon: string }>>;
	agents(space: string): Promise<ChatAgent[]>;
	/** This computer's agent in the space: the chat is its own page's. */
	computerAgent(space: string): Promise<ChatAgent>;
	object(id: string): Promise<ObjectJSON>;
	/** A message from the person in `object`'s chat: its words, the agents it tags, what it is about. */
	post(object: string, text: string, extra: { tags: string[]; context: string }): Promise<void>;
	image(fileId: string): Promise<{ mime: string; data: string }>;
	/** The person's Roostr profile. */
	profile(): Promise<{ name?: string; picture?: string }>;
	/** Start following the store's changes (once): `onObject` for every changed object, `onLive` for live progress. */
	follow(onObject: (id: string) => void, onLive: (event: LiveEvent) => void): void;
}

/** The agents a person can @-mention in a chat: not spawned helpers, nor Finder (answered only in the app). */
export function chatAgents(rows: readonly QueryRow[]): ChatAgent[] {
	return rows.filter((a) => !str(a.fields, "spawn_parent") && !str(a.fields, "external_responder")).map((a) => ({ id: a.id, name: str(a.fields, "name") || "Agent", icon: str(a.fields, "iconEmoji") }));
}

const liveEnv: ChatEnv = {
	spaces: async () => {
		const res = await apiFetch(`${API}/api/channels`);
		if (!res.ok) throw new Error(`spaces: HTTP ${res.status}`);
		return ((await res.json()) as Array<{ id: string; name: string; icon?: string }>).map((s) => ({ id: s.id, name: s.name || "Untitled space", icon: s.icon ?? "" }));
	},
	agents: async (space) => chatAgents(await queryAll({ type: "agent", filters: [{ key: "channel", condition: "equal", value: space }] })),
	computerAgent,
	object: fetchObject,
	post: async (object, text, { tags, context }) => {
		await mutate("chat_post", { object_id: object, text, ...(tags.length ? { tags } : {}), ...(context ? { context } : {}) });
	},
	profile: readProfile,
	image: async (fileId) => {
		const file = await fetchObject(fileId);
		const hash = str(file.fields, "file_hash");
		const mime = str(file.fields, "file_mime");
		if (!hash || !mime.startsWith("image/")) throw new Error("not an image");
		await ensureBlob(hash);
		const bytes = Bun.file(`${blobDir()}/${hash}`);
		if (bytes.size > MAX_IMAGE_BYTES) throw new Error("image too large to show");
		return { mime, data: Buffer.from(await bytes.arrayBuffer()).toString("base64") };
	},
	follow: (onObject, onLive) => subscribe(onObject, undefined, { live: (event) => onLive(event) }),
};

let env: ChatEnv = liveEnv;
let following = false;

/** Tests: a fake store around the chat; null restores the real one. */
export function setChatEnv(next: ChatEnv | null): void {
	env = next ?? liveEnv;
	following = false;
	watching.clear();
	me = null;
}

/** The agents a message from the side panel tags: none when its words @-mention one of the space's agents (they wake as in the app), else the chat's own agent. */
export function defaultTags(text: string, agents: readonly ChatAgent[], fallback: ChatAgent): string[] {
	return [fallback, ...agents].some((a) => mentions(text, a.name)) ? [] : [fallback.id];
}

/** The person as the side panel shows them; read from the relays, so kept a while. */
const PROFILE_TTL_MS = 10 * 60_000;
let me: { at: number; value: { name: string; picture: string } } | null = null;

async function myProfile(now = Date.now()): Promise<{ name: string; picture: string }> {
	if (me && now - me.at < PROFILE_TTL_MS) return me.value;
	const p = await env.profile().catch(() => ({ name: undefined, picture: undefined }));
	const value = { name: typeof p.name === "string" && p.name.trim() ? p.name.trim() : "You", picture: typeof p.picture === "string" ? p.picture : "" };
	me = { at: now, value };
	return value;
}

/** A chat's newest messages, oldest first, with their authors' names. */
export async function recentMessages(obj: ObjectJSON, limit = RECENT): Promise<ChatMessage[]> {
	const rows = chatBlocks(obj, humanRef(obj.id))
		.map((row, i) => ({ id: row.id, meta: row.block.content.custom?.meta ?? {}, i }))
		.filter((r) => r.meta["kind"] !== "reaction")
		.map((r) => ({ ...r, ts: Number(r.meta["ts"] ?? 0) }))
		.sort((a, b) => a.ts - b.ts || a.i - b.i)
		.slice(-limit);
	const names = new Map<string, string>();
	const out: ChatMessage[] = [];
	for (const { id, meta, ts } of rows) {
		const author = meta["author"] ?? "";
		const agent = isAgentAuthor(author) ? author : "";
		if (agent && !names.has(agent)) names.set(agent, await env.object(agent).then((a) => str(a.fields, "name") || "Agent", () => "Agent"));
		out.push({ id, agent, name: agent ? names.get(agent)! : "You", ts, text: meta["text"] ?? "", files: messageFiles(meta) });
	}
	return out;
}

// ── Following the open chat ─────────────────────────────────────

type Push = (event: Record<string, unknown>) => void;

/** The chat each link shows: object id → where to push. */
const watching = new Map<string, Push>();
const reading = new Set<string>();

function startFollowing(): void {
	if (following) return;
	following = true;
	env.follow(
		(id) => {
			if (!watching.has(id) || reading.has(id)) return;
			// One read per burst of commits.
			reading.add(id);
			setTimeout(() => {
				reading.delete(id);
				void env
					.object(id)
					.then((obj) => recentMessages(obj))
					.then((messages) => watching.get(id)?.({ kind: "messages", object: id, messages }))
					.catch(() => {});
			}, 150);
		},
		(event) => watching.get(event.object)?.({ kind: "live", object: event.object, live: { run: event.run, agent: event.agent, kind: event.kind, text: event.text, seq: event.seq } }),
	);
}

/** The link `push` reaches closed: nothing more goes to it. */
export function chatLinkClosed(push: Push): void {
	for (const [id, p] of watching) if (p === push) watching.delete(id);
}

// ── Requests ────────────────────────────────────────────────────

function required(v: unknown, what: string): string {
	if (typeof v !== "string" || !v.trim()) throw new Error(`${what} is required`);
	return v.trim();
}

/** One request from the side panel; `push` reaches the link it came over. */
export async function chatRequest(method: string, params: Record<string, unknown>, push: Push): Promise<unknown> {
	switch (method) {
		case "spaces":
			return env.spaces();
		case "agents":
			return env.agents(required(params.space, "space"));
		case "open": {
			const agent = await env.computerAgent(required(params.space, "space"));
			// One chat per link: the panel shows one.
			chatLinkClosed(push);
			watching.set(agent.id, push);
			startFollowing();
			return { object: agent.id, agent, messages: await recentMessages(await env.object(agent.id)) };
		}
		case "post": {
			const space = required(params.space, "space");
			const agent = await env.computerAgent(space);
			const text = required(params.text, "text");
			const context = typeof params.context === "string" ? params.context.trim().slice(0, 2000) : "";
			await env.post(agent.id, text, { tags: defaultTags(text, await env.agents(space), agent), context });
			return { ok: true };
		}
		case "me":
			return myProfile();
		case "file":
			return env.image(required(params.id, "id"));
	}
	throw new Error(`unknown request "${method}"`);
}
