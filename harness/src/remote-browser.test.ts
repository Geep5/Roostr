import { afterEach, expect, test } from "bun:test";
import { finalizeEvent, getPublicKey, nip44, type Event } from "nostr-tools";
import { RemoteBrowserClient } from "./remote-browser";
import { remotePanel, setRemoteBrowserAction } from "./remote";

const sk = new Uint8Array(32).fill(4);
const pk = getPublicKey(sk);
const conversationKey = nip44.getConversationKey(sk, pk);
let clock = Date.now();

function setup() {
	const sent: Event[] = [];
	const client = new RemoteBrowserClient({ id: { sk, pk, conversationKey }, send: async (event) => { sent.push(event); }, now: () => clock });
	return { client, sent };
}

function answer(client: RemoteBrowserClient, request: Event, body: unknown, status = 200): Event {
	const requestClient = request.tags.find((t) => t[0] === "c")?.[1] ?? "";
	const message = JSON.parse(nip44.decrypt(request.content, conversationKey));
	return finalizeEvent({
		kind: 25081,
		created_at: Math.floor(clock / 1000),
		tags: [["c", requestClient]],
		content: nip44.encrypt(JSON.stringify({ type: "res", id: message.id, status, body: JSON.stringify(body) }), conversationKey),
	}, sk);
}

test("a browser request is encrypted to the named computer and its answer returns the page text", async () => {
	const { client, sent } = setup();
	const turn = { agentId: "agent-1", surface: "website-1", space: "space-1", tab: 42 };
	const call = client.call("machine-laptop", turn, { action: "open", url: "https://qbo.intuit.com/" });
	await new Promise((r) => setTimeout(r, 0));
	expect(sent).toHaveLength(1);
	expect(sent[0].tags).toEqual([["c", sent[0].tags[0][1]], ["m", "machine-laptop"]]);
	const request = JSON.parse(nip44.decrypt(sent[0].content, conversationKey));
	expect(request).toMatchObject({ type: "panel", method: "browser", params: { turn, input: { action: "open", url: "https://qbo.intuit.com/" } }, zip: "gzip" });
	await client.receive(answer(client, sent[0], "QuickBooks · Dashboard"));
	await expect(call).resolves.toBe("QuickBooks · Dashboard");
});

test("the computer's refusal reaches the agent instead of falling back to another Chrome", async () => {
	const { client, sent } = setup();
	const call = client.call("machine-laptop", { agentId: "a", surface: "s", space: "sp" }, { action: "tabs" });
	await new Promise((r) => setTimeout(r, 0));
	const request = sent[0];
	const id = (JSON.parse(nip44.decrypt(request.content, conversationKey)) as { id: string }).id;
	const refused = finalizeEvent({ kind: 25081, created_at: Math.floor(clock / 1000), tags: [["c", request.tags[0][1]]], content: nip44.encrypt(JSON.stringify({ type: "res", id, status: 0, error: "Chrome isn't open on Grant’s MacBook Pro" }), conversationKey) }, sk);
	await client.receive(refused);
	await expect(call).rejects.toThrow("Chrome isn't open on Grant’s MacBook Pro");
});

afterEach(() => setRemoteBrowserAction(null));

test("the receiving computer runs browserAct with the same chat and action", async () => {
	let got: unknown;
	setRemoteBrowserAction(async (turn, input) => {
		got = { turn, input };
		return "QuickBooks · Dashboard";
	});
	const turn = { agentId: "agent-1", surface: "website-1", space: "space-1", tab: 42 };
	const input = { action: "snapshot" };
	await expect(remotePanel("browser", { turn, input })).resolves.toBe("QuickBooks · Dashboard");
	expect(got).toEqual({ turn, input });
	await expect(remotePanel("browser", { turn: null, input })).rejects.toThrow("browser needs its turn and input");
});
