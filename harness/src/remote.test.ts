/**
 * The remote answerer (remote.ts) against a fake store over real HTTP:
 * events are signed and self-encrypted the way Roostr Ext sends them, and
 * every answer is opened the way it reads them.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { finalizeEvent, getPublicKey, nip44, type Event } from "nostr-tools";
import { REMOTE_KIND, REMOTE_PART_CHARS, RemoteAnswerer } from "./remote";

const sk = new Uint8Array(32).fill(1);
const pk = getPublicKey(sk);
const conversationKey = nip44.getConversationKey(sk, pk);
const strangerSk = new Uint8Array(32).fill(9);
const MACHINE = "machine-studio";
const CLIENT = "client-laptop";

interface FakeStore {
	base: string;
	/** Every request it answered (the event stream included), "METHOD path body". */
	requests: string[];
	/** Event-stream connections open now. */
	streams: number;
	/** Send one payload down every open event stream. */
	push(data: string): void;
	stop(): void;
}

function fakeStore(): FakeStore {
	const controllers = new Set<ReadableStreamDefaultController<Uint8Array>>();
	const encoder = new TextEncoder();
	const store: FakeStore = {
		base: "",
		requests: [],
		streams: 0,
		push(data) {
			for (const c of controllers) c.enqueue(encoder.encode(`data: ${data}\n\n`));
		},
		stop: () => server.stop(true),
	};
	const server = Bun.serve({
		port: 0,
		idleTimeout: 0,
		async fetch(req) {
			const url = new URL(req.url);
			const body = req.method === "POST" ? await req.text() : "";
			store.requests.push(`${req.method} ${url.pathname}${url.search} ${body}`.trim());
			if (url.pathname === "/api/events") {
				let mine: ReadableStreamDefaultController<Uint8Array>;
				const drop = (): void => {
					if (controllers.delete(mine)) store.streams--;
				};
				req.signal.addEventListener("abort", drop);
				return new Response(new ReadableStream<Uint8Array>({
					start(c) {
						mine = c;
						controllers.add(c);
						store.streams++;
						c.enqueue(encoder.encode(`data: {"type":"hello"}\n\n`));
					},
					cancel: drop,
				}), { headers: { "Content-Type": "text/event-stream" } });
			}
			if (url.pathname === "/api/big") return new Response("x".repeat(REMOTE_PART_CHARS * 2 + 500));
			if (url.pathname === "/api/query") return new Response(JSON.stringify({ echo: body }));
			return new Response("no such object", { status: 404 });
		},
	});
	store.base = `http://127.0.0.1:${server.port}`;
	return store;
}

let store: FakeStore;
let sent: Event[];
let answerer: RemoteAnswerer;
/** The answerer's clock: ttl tests move it instead of waiting. */
let clock: number;

beforeEach(() => {
	store = fakeStore();
	sent = [];
	clock = Date.now();
	answerer = new RemoteAnswerer({
		id: { sk, pk, conversationKey },
		machine: MACHINE,
		host: async () => "Mac Studio",
		store: (path, init) => fetch(`${store.base}${path}`, init),
		send: async (event) => {
			sent.push(event);
		},
		now: () => clock,
	});
});

afterEach(() => {
	answerer.close();
	store.stop();
});

function request(message: Record<string, unknown>, opts: { key?: Uint8Array; machine?: string | null; client?: string; age?: number } = {}): Event {
	const key = opts.key ?? sk;
	const tags = [["c", opts.client ?? CLIENT]];
	if (opts.machine !== null) tags.push(["m", opts.machine ?? MACHINE]);
	return finalizeEvent({
		kind: REMOTE_KIND,
		created_at: Math.floor(clock / 1000) - (opts.age ?? 0),
		tags,
		content: nip44.encrypt(JSON.stringify(message), nip44.getConversationKey(key, getPublicKey(key))),
	}, key);
}

/** What the client reads: answers tagged for it, opened with the account key. */
function answers(client = CLIENT): Array<Record<string, unknown>> {
	return sent
		.filter((e) => e.kind === REMOTE_KIND && e.pubkey === pk && e.tags.some((t) => t[0] === "c" && t[1] === client))
		.map((e) => JSON.parse(nip44.decrypt(e.content, conversationKey)) as Record<string, unknown>);
}

async function until(check: () => boolean, ms = 3000): Promise<void> {
	const end = Date.now() + ms;
	while (!check()) {
		if (Date.now() > end) throw new Error("timed out");
		await Bun.sleep(10);
	}
}

test("who is answered with this computer's machine id and name", async () => {
	await answerer.receive(request({ type: "who" }, { machine: null }));
	expect(answers()).toEqual([{ type: "here", machine: MACHINE, host: "Mac Studio" }]);
	expect(sent[0].tags).toEqual([["c", CLIENT]]);
});

test("a request runs against the store and comes back, a big body in ordered parts", async () => {
	await answerer.receive(request({ type: "req", id: "q1", method: "POST", path: "/api/query", body: '{"type":"task"}' }));
	await answerer.receive(request({ type: "req", id: "o1", method: "GET", path: "/api/objects/missing", body: null }));
	await answerer.receive(request({ type: "req", id: "b1", method: "GET", path: "/api/big", body: null }));
	expect(store.requests).toEqual(['POST /api/query {"type":"task"}', "GET /api/objects/missing", "GET /api/big"]);

	const [query, missing, ...big] = answers();
	expect(query).toEqual({ type: "res", id: "q1", status: 200, body: JSON.stringify({ echo: '{"type":"task"}' }) });
	expect(missing).toEqual({ type: "res", id: "o1", status: 404, body: "no such object" });
	expect(big.map((m) => [m.id, m.status, m.part, m.parts])).toEqual([["b1", 200, 0, 3], ["b1", 200, 1, 3], ["b1", 200, 2, 3]]);
	expect(big.every((m) => (m.body as string).length <= REMOTE_PART_CHARS)).toBe(true);
	expect(big.map((m) => m.body).join("")).toBe("x".repeat(REMOTE_PART_CHARS * 2 + 500));
});

test("a path outside the store API is refused without reaching the store", async () => {
	await answerer.receive(request({ type: "req", id: "e1", method: "GET", path: "/api/../admin", body: null }));
	expect(store.requests).toEqual([]);
	expect(answers()).toMatchObject([{ type: "res", id: "e1", status: 0 }]);
});

test("another key, another computer, a stale or replayed request: nothing runs, nothing answers", async () => {
	const req = { type: "req", id: "x", method: "GET", path: "/api/objects/a", body: null };
	await answerer.receive(request(req, { key: strangerSk }));
	await answerer.receive(request({ type: "who" }, { key: strangerSk, machine: null }));
	await answerer.receive(request(req, { machine: "machine-other" }));
	await answerer.receive(request({ type: "who" }, { machine: "machine-other" }));
	await answerer.receive(request(req, { machine: null }));
	await answerer.receive(request(req, { age: 120 }));
	// Signed by the account key but changed after signing (a plain copy, as a relay delivers it).
	const forged = JSON.parse(JSON.stringify(request(req))) as Event;
	await answerer.receive({ ...forged, content: nip44.encrypt(JSON.stringify({ ...req, path: "/api/objects/b" }), conversationKey) });
	expect(store.requests).toEqual([]);
	expect(sent).toEqual([]);

	const once = request(req);
	await answerer.receive(once);
	await answerer.receive(once);
	expect(store.requests).toEqual(["GET /api/objects/a"]);
	expect(answers()).toHaveLength(1);
});

test("the store's events reach subscribed clients through one store stream, and stop after their ttl", async () => {
	await answerer.receive(request({ type: "events", ttl: 120_000 }));
	await answerer.receive(request({ type: "events", ttl: 120_000 }, { client: "client-phone" }));
	await until(() => answers().some((m) => m.data === '{"type":"hello"}'));
	expect(store.streams).toBe(1);

	store.push('{"objectId":"note-1"}');
	await until(() => answers().some((m) => m.data === '{"objectId":"note-1"}') && answers("client-phone").some((m) => m.data === '{"objectId":"note-1"}'));
	expect(answers().find((m) => m.data === '{"objectId":"note-1"}')).toEqual({ type: "event", data: '{"objectId":"note-1"}' });

	const big = `{"objectId":"${"y".repeat(REMOTE_PART_CHARS + 10)}"}`;
	store.push(big);
	await until(() => answers().filter((m) => m.parts === 2).length === 2);
	const parts = answers().filter((m) => m.parts === 2);
	expect(parts.map((m) => m.part)).toEqual([0, 1]);
	expect(parts[0].eid).toBeString();
	expect(parts[1].eid).toBe(parts[0].eid as string);
	expect(parts.map((m) => m.data).join("")).toBe(big);

	// Past the ttl without a renewal: the next payload reaches nobody and the store stream closes.
	clock += 120_001;
	const before = sent.length;
	store.push('{"objectId":"note-2"}');
	await until(() => store.streams === 0);
	expect(sent.length).toBe(before);
	expect(answerer.subscribers()).toEqual([]);
});

test("a renewal keeps a client subscribed past its first ttl", async () => {
	await answerer.receive(request({ type: "events", ttl: 300 }));
	clock += 200;
	await answerer.receive(request({ type: "events", ttl: 300 }));
	clock += 200;
	expect(answerer.subscribers()).toEqual([CLIENT]);
	await until(() => answers().some((m) => m.data === '{"type":"hello"}'));
	store.push('{"objectId":"note-3"}');
	await until(() => answers().some((m) => m.data === '{"objectId":"note-3"}'));
	clock += 200;
	expect(answerer.subscribers()).toEqual([]);
	await until(() => store.streams === 0);
});
