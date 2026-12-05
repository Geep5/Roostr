import { afterAll, expect, test } from "bun:test";
import { credentialPageAction } from "./browser";

// A page that shows the Cookie header it received: proves a credential's
// session cookies reach the site from a fresh, throwaway Chrome.
const server = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch: (req) => new Response(`<!doctype html><title>Echo</title><body><div id="c">${req.headers.get("cookie") ?? "none"}</div><button id="b">Run</button><script>document.getElementById("b").onclick=()=>document.getElementById("c").textContent="clicked";</script></body>`, { headers: { "Content-Type": "text/html" } }),
});
afterAll(() => server.stop(true));

test("a credential's session cookies are sent to the site, and the action's result comes back", async () => {
	const url = `http://127.0.0.1:${server.port}/page`;
	const cookies = [{ name: "auth_token", value: "abc123", domain: "127.0.0.1", path: "/", expires: Date.now() / 1000 + 3600, httpOnly: true, secure: false }];
	const page = await credentialPageAction(cookies, url, "const seen = document.getElementById('c').textContent; document.getElementById('b').click(); return seen;", 20_000);
	expect(page.actionResult).toBe("auth_token=abc123");
	expect(page.text).toContain("clicked");
}, 30_000);

// A web app that fetches its data after it loads, the way instagram.com does:
// POSTs to one /api/graphql endpoint, each naming its operation in the form body.
const app = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	fetch: async (req) => {
		const url = new URL(req.url);
		if (url.pathname === "/api/graphql") {
			const op = new URLSearchParams(await req.text()).get("fb_api_req_friendly_name");
			return Response.json({ data: { op, threads: op === "InboxQuery" ? [{ id: "t1" }] : [] } });
		}
		const post = (op: string) => `fetch("/api/graphql", {method: "POST", body: "fb_api_req_friendly_name=${op}&doc_id=123"})`;
		return new Response(`<!doctype html><title>App</title><body><p>Inbox</p><script>setTimeout(() => { ${post("InboxQuery")}; ${post("PresenceQuery")}; fetch("/other.json"); }, 300);</script></body>`, { headers: { "Content-Type": "text/html" } });
	},
});
afterAll(() => app.stop(true));

test("the responses a page fetches for itself come back when asked for by operation name, and only those", async () => {
	const page = await credentialPageAction([], `http://127.0.0.1:${app.port}/direct/inbox/`, "", 30_000, ["InboxQuery"]);
	expect(page.captured.map((r) => r.name)).toEqual(["InboxQuery"]);
	expect(JSON.parse(page.captured[0].body)).toEqual({ data: { op: "InboxQuery", threads: [{ id: "t1" }] } });
}, 40_000);
