/**
 * Roostr Ext's side panel chat, harness side (pass-chat.ts over
 * pass-browser.ts's link): requests are answered only over the open,
 * ticketed link; a message tags this computer's agent unless it @-mentions
 * one; the chat is that agent's own page; new messages and live progress
 * are pushed for the open chat only; the computer's agent is this
 * computer's, never another's.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ObjectJSON, QueryRow } from "./api";
import { pickComputerAgent } from "./computer-agent";
import { linkClosed, linkMessage, linkOpened, type BrowserLink } from "./pass-browser";
import { chatAgents, defaultTags, setChatEnv, type ChatAgent, type ChatEnv } from "./pass-chat";
import type { LiveEvent } from "./types";

const MAC: ChatAgent = { id: "11111111-1111-4111-8111-111111111111", name: "Sharky's Mac Studio", icon: "🖥️" };
const BOOKS: ChatAgent = { id: "22222222-2222-4222-8222-222222222222", name: "Books", icon: "📚" };

/** An agent's page whose chat holds `lines` ([author, ts, text, files?]). */
function page(id: string, lines: Array<[string, number, string, string?]>): ObjectJSON {
	const messages = lines.map(([author, ts, text, files], i) => ({ id: `m${i}`, childrenIds: [], content: { custom: { contentType: "chat", meta: { author, ts: String(ts), text, ...(files ? { files } : {}) } } } }));
	return { id, typeKey: "agent", fields: { name: { stringValue: MAC.name } }, blocks: [{ id: "__discussion__", childrenIds: messages.map((m) => m.id), content: {} }, ...messages] } as unknown as ObjectJSON;
}

let posted: Array<[string, string, { tags: string[]; context: string }]> = [];
let profileReads = 0;
let onObject: (id: string) => void = () => {};
let onLive: (e: LiveEvent) => void = () => {};
let current: BrowserLink | null = null;
const objects = new Map<string, ObjectJSON>();

beforeEach(() => {
	posted = [];
	profileReads = 0;
	objects.clear();
	objects.set(MAC.id, page(MAC.id, [["npub-person", 1, "@Sharky's Mac Studio hi"], [MAC.id, 2, "Hello **there**", "file-1"]]));
	objects.set(BOOKS.id, page(BOOKS.id, []));
	const env: ChatEnv = {
		spaces: async () => [{ id: "space-1", name: "Farwell Castle", icon: "🏠" }],
		agents: async () => [MAC, BOOKS],
		computerAgent: async () => MAC,
		object: async (id) => objects.get(id) ?? Promise.reject(new Error("no such object")),
		post: async (object, text, extra) => {
			posted.push([object, text, extra]);
		},
		image: async () => ({ mime: "image/png", data: "AAAA" }),
		profile: async () => {
			profileReads++;
			return { name: "Sharky", picture: "data:image/png;base64,AAAA" };
		},
		follow: (o, l) => {
			onObject = o;
			onLive = l;
		},
	};
	setChatEnv(env);
});

afterEach(() => {
	if (current) linkClosed(current);
	current = null;
	setChatEnv(null);
});

/** An open link; what Roostr sent over it. */
function openLink(): Array<Record<string, unknown>> {
	const sent: Array<Record<string, unknown>> = [];
	const link: BrowserLink = { send: (text) => void sent.push(JSON.parse(text)), close: () => {} };
	linkOpened(link);
	current = link;
	return sent;
}

async function ask(link: BrowserLink, sent: Array<Record<string, unknown>>, method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown> | undefined> {
	const id = crypto.randomUUID();
	linkMessage(link, JSON.stringify({ type: "request", id, method, params }));
	await Bun.sleep(5);
	return sent.find((m) => m.type === "reply" && m.id === id);
}

test("requests are answered only over the open, ticketed link", async () => {
	const stray: Array<Record<string, unknown>> = [];
	const notOpen: BrowserLink = { send: (text) => void stray.push(JSON.parse(text)), close: () => {} };
	// No link at all, then a link that isn't the one Roostr accepted: nothing answers.
	expect(await ask(notOpen, stray, "spaces")).toBeUndefined();
	const sent = openLink();
	expect(await ask(notOpen, stray, "spaces")).toBeUndefined();
	expect(stray).toEqual([]);
	expect(await ask(current!, sent, "spaces")).toMatchObject({ ok: true, value: [{ id: "space-1", name: "Farwell Castle", icon: "🏠" }] });
	expect(await ask(current!, sent, "nope")).toMatchObject({ ok: false, error: 'unknown request "nope"' });
});

test("the person's words go as they typed them: the agent is tagged, the page goes beside them as context", async () => {
	expect(defaultTags("list unpaid invoices", [MAC, BOOKS], MAC)).toEqual([MAC.id]);
	expect(defaultTags("@books what's due?", [MAC, BOOKS], MAC)).toEqual([]);
	expect(defaultTags("ask @Sharky's Mac Studio to check", [MAC, BOOKS], MAC)).toEqual([]);
	// "@Bookshelf" is not a mention of Books.
	expect(defaultTags("@Bookshelf", [MAC, BOOKS], MAC)).toEqual([MAC.id]);
	const sent = openLink();
	await ask(current!, sent, "post", { space: "space-1", text: "what's on this page?", context: "About this page: QuickBooks - https://qbo.intuit.com/" });
	await ask(current!, sent, "post", { space: "space-1", text: "@Books pay day?" });
	// The chat is the agent's own page; the person posts (no agent author), no "@Name" or page line in the words.
	expect(posted).toEqual([
		[MAC.id, "what's on this page?", { tags: [MAC.id], context: "About this page: QuickBooks - https://qbo.intuit.com/" }],
		[MAC.id, "@Books pay day?", { tags: [], context: "" }],
	]);
});

test("me is the person's Roostr profile, read once a while", async () => {
	const sent = openLink();
	expect(await ask(current!, sent, "me")).toMatchObject({ ok: true, value: { name: "Sharky", picture: "data:image/png;base64,AAAA" } });
	await ask(current!, sent, "me");
	expect(profileReads).toBe(1);
});

test("open shows the agent's page chat, then pushes its new messages and live progress - and nothing else's", async () => {
	const sent = openLink();
	const opened = await ask(current!, sent, "open", { space: "space-1" });
	expect(opened).toMatchObject({
		ok: true,
		value: {
			object: MAC.id,
			agent: MAC,
			messages: [
				{ id: "m0", agent: "", name: "You", ts: 1, text: "@Sharky's Mac Studio hi", files: [] },
				{ id: "m1", agent: MAC.id, name: MAC.name, ts: 2, text: "Hello **there**", files: ["file-1"] },
			],
		},
	});
	objects.set(MAC.id, page(MAC.id, [[MAC.id, 3, "Done."]]));
	onObject(BOOKS.id);
	onObject(MAC.id);
	await Bun.sleep(200);
	const events = sent.filter((m) => m.type === "event");
	expect(events).toEqual([{ type: "event", kind: "messages", object: MAC.id, messages: [{ id: "m0", agent: MAC.id, name: MAC.name, ts: 3, text: "Done.", files: [] }] }]);
	const event = (object: string): LiveEvent => ({ v: 1, run: "r1", agent: MAC.id, object, thread: "__discussion__", seq: 0, kind: "step", text: "browser open", ts: 1 });
	onLive(event(BOOKS.id));
	onLive(event(MAC.id));
	expect(sent.filter((m) => m.type === "event" && m.kind === "live")).toEqual([{ type: "event", kind: "live", object: MAC.id, live: { run: "r1", agent: MAC.id, kind: "step", text: "browser open", seq: 0 } }]);
	// The link closed: nothing more is pushed to it.
	linkClosed(current!);
	onLive(event(MAC.id));
	expect(sent.filter((m) => m.type === "event" && m.kind === "live")).toHaveLength(1);
});

test("images attached to messages are sent inline", async () => {
	const sent = openLink();
	expect(await ask(current!, sent, "file", { id: "file-1" })).toMatchObject({ ok: true, value: { mime: "image/png", data: "AAAA" } });
});

const row = (id: string, fields: Record<string, string>, createdAt = 1): QueryRow => ({ id, typeKey: "agent", createdAt, updatedAt: createdAt, fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { stringValue: v }])) }) as unknown as QueryRow;

test("this computer's agent is the one marked with its machine id - never another computer's", () => {
	const rows = [row("other", { name: "Grant's MacBook", computer_agent: "machine-b" }), row("plain", { name: "Books" }), row("mine-2", { name: "Sharky's Mac Studio", computer_agent: "machine-a" }, 5), row("mine", { name: "Sharky's Mac Studio", computer_agent: "machine-a" }, 2)];
	expect(pickComputerAgent(rows, "machine-a")?.id).toBe("mine");
	expect(pickComputerAgent(rows, "machine-c")).toBeUndefined();
});

test("@-mentions offer the space's agents but not helpers or Finder", () => {
	const rows = [row("a", { name: "Books", iconEmoji: "📚" }), row("h", { name: "Helper", spawn_parent: "a" }), row("f", { name: "Finder", external_responder: "finder" })];
	expect(chatAgents(rows)).toEqual([{ id: "a", name: "Books", icon: "📚" }]);
});
