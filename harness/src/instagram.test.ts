/**
 * Instagram's web API as the harness signs it for a tool
 * (roostr.credentials.api("instagram", ...)), against a fake instagram.com:
 * the credential's session goes out as the browser's cookies and CSRF token
 * and never comes back; a signed-out session is said to be one; and Roostr
 * Pass never swaps the credential's account for another one signed in to Chrome.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { iv, sv, type ObjectJSON, type ValueJSON } from "./api";
import type { SessionCookie } from "./browser";
import type { CredentialRow } from "./credential-objects";
import { sessionFields } from "./credentials";
import { INSTAGRAM_WEB } from "./instagram";
import { passVerdict } from "./pass";
import { harnessFor } from "./tool-harness";
import { createRoostr, harnessCalls, type Roostr } from "./tool-sdk";

const SESSION = "4815162342%3AsEcReTsEsSiOn";
const CSRF = "csrf-9a8b7c";
const future = Math.floor(Date.now() / 1000) + 86_400;
const cookie = (name: string, value: string, expires = future): SessionCookie => ({ name, value, domain: ".instagram.com", path: "/", expires, httpOnly: true, secure: true });
const signedIn = [cookie("sessionid", SESSION), cookie("csrftoken", CSRF), cookie("ds_user_id", "4815162342")];

const originalFetch = globalThis.fetch;
let previousRoot: string | undefined;
let root = "";

beforeEach(async () => {
	previousRoot = process.env.GLON_DATA;
	root = await mkdtemp(join(tmpdir(), "roostr-instagram-"));
	await writeFile(join(root, "api-token"), "a".repeat(64), { mode: 0o600 });
	process.env.GLON_DATA = root;
});

afterEach(async () => {
	globalThis.fetch = originalFetch;
	if (previousRoot === undefined) delete process.env.GLON_DATA;
	else process.env.GLON_DATA = previousRoot;
	await rm(root, { recursive: true, force: true });
});

function object(id: string, typeKey: string, fields: Record<string, ValueJSON>): ObjectJSON {
	return { id, typeKey, fields: { channel: { stringValue: "space" }, ...fields }, blocks: [], deleted: false, createdAt: 0, updatedAt: 0, mailbox: [] };
}

function credentialFields(session: SessionCookie[]): Record<string, ValueJSON> {
	return {
		name: sv("Instagram - @matcherino"),
		service: sv("instagram"),
		login_url: sv("https://www.instagram.com/accounts/login/"),
		session_host: sv("www.instagram.com"),
		session_cookie: sv("sessionid"),
		status: sv("active"),
		...sessionFields(session, "machine-a", 1_000),
	};
}

const agent = object("agent", "agent", { credentials: { valuesValue: { items: [{ linkValue: { relationKey: "credentials", targetId: "cred" } }] } } });

/** The daemon serving `objects`, and instagram.com answering with `answer` (and echoing the cookies it got). */
function serve(objects: ObjectJSON[], answer: (url: URL) => Response = () => Response.json({ inbox: { threads: [] } })) {
	const sent: Array<{ url: string; cookie: string; csrf: string; appId: string }> = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.port === "7333" && url.pathname.startsWith("/api/objects/")) {
			const found = objects.find((o) => o.id === url.pathname.slice("/api/objects/".length));
			return Response.json(found ?? {}, { status: found ? 200 : 404 });
		}
		if (url.href.startsWith(INSTAGRAM_WEB)) {
			const h = new Headers(init?.headers);
			sent.push({ url: url.pathname + url.search, cookie: h.get("Cookie") ?? "", csrf: h.get("X-CSRFToken") ?? "", appId: h.get("X-IG-App-ID") ?? "" });
			return answer(url);
		}
		return Response.json({ error: "unexpected request" }, { status: 404 });
	}) as typeof fetch;
	return sent;
}

function roostr(): Roostr {
	const run = harnessFor({ agentId: "agent", channelId: "space", depth: 0, touched: new Set<string>() });
	const abort = new AbortController();
	return createRoostr({ agentId: "agent", objectId: "", channelId: "space", machineId: "m" }, new Set(), harnessCalls((method, args) => run(method, args, abort.signal)));
}

test("a request goes out as the signed-in browser's, and the session never comes back to the tool", async () => {
	const sent = serve([agent, object("cred", "credential", credentialFields(signedIn))], () => Response.json({ inbox: { threads: [{ thread_id: "t1" }] }, echoed: `sessionid=${SESSION}` }));
	const answer = await roostr().credentials.api("instagram", "/api/v1/direct_v2/inbox/?limit=20", {});
	expect(sent).toHaveLength(1);
	expect(sent[0].url).toBe("/api/v1/direct_v2/inbox/?limit=20");
	expect(sent[0].cookie).toContain(`sessionid=${SESSION}`);
	expect(sent[0].csrf).toBe(CSRF);
	expect(sent[0].appId).not.toBe("");
	expect(answer.ok).toBe(true);
	expect(JSON.stringify(answer)).toContain("t1");
	expect(JSON.stringify(answer)).not.toContain(SESSION);
});

test("a dead session or a login redirect is a signed-out answer, and only Instagram's API paths are called", async () => {
	const expired = [cookie("sessionid", SESSION, 1_000), cookie("csrftoken", CSRF)];
	let sent = serve([agent, object("cred", "credential", credentialFields(expired))]);
	const dead = await roostr().credentials.api("instagram", "/api/v1/direct_v2/inbox/", {});
	expect(dead).toMatchObject({ ok: false, signedOut: true });
	expect(sent).toEqual([]);

	sent = serve([agent, object("cred", "credential", credentialFields(signedIn))], () => new Response("", { status: 302, headers: { location: "https://www.instagram.com/accounts/login/?next=/api/v1/" } }));
	const redirected = await roostr().credentials.api("instagram", "/api/v1/direct_v2/inbox/", {});
	expect(redirected.ok).toBe(false);
	expect(JSON.stringify(redirected)).toContain("signed this login out");

	sent = serve([agent, object("cred", "credential", credentialFields(signedIn))]);
	const elsewhere = await roostr().credentials.api("instagram", "/accounts/edit/", {});
	expect(elsewhere.ok).toBe(false);
	expect(sent).toEqual([]);
});

test("Chrome signed in to another Instagram account doesn't replace the credential's", () => {
	const row = (fields: Record<string, ValueJSON>): CredentialRow => ({ id: "cred", name: "Instagram", service: "instagram", account: "", servedBy: "machine-b", status: "needs_auth", auth: "", error: "", fields: { ...fields, status: sv("needs_auth"), checked_at: iv(2_000) } });
	const saved = row(credentialFields([cookie("sessionid", "old"), cookie("ds_user_id", "4815162342")]));
	expect(passVerdict(saved, [cookie("sessionid", "new"), cookie("ds_user_id", "999")])).toBe("other_account");
	expect(passVerdict(saved, [cookie("sessionid", "new"), cookie("ds_user_id", "4815162342")])).toBeNull();
});
