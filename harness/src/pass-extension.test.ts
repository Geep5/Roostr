/**
 * Roostr Ext (roostr-pass/): the browser control (control.js, page.js) -
 * reconnect backoff, the popup's control line, Stop refusing every command,
 * keys, new-tab adoption, page.js's reading of elements (roles, labels,
 * secret fields, page text, what counts as clickable, text matching), and,
 * in a real headless Chrome when this computer has one, what page.js lists
 * and clicks on a page of divs with click handlers - the popup's board of
 * every login (attention.js), Open Roostr's site chat in the side panel and
 * where in the app it goes (app.js) - and remote mode (remote.js, relay.js): the panel on a
 * computer without Roostr, carrying the app's requests and its own to the
 * person's serving computer over their relay.
 */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44, type Event } from "nostr-tools";
import { chromeBinary, credentialPageAction } from "./browser";
import { RemoteAnswerer, remotePanel } from "./remote";

const dir = join(import.meta.dir, "..", "..", "roostr-pass");
// Plain JavaScript loaded by Chrome, outside the harness's TypeScript.
const control = await import(join(dir, "control.js"));
const attention = await import(join(dir, "attention.js"));
const app = await import(join(dir, "app.js"));
const remote = await import(join(dir, "remote.js"));
const relay = await import(join(dir, "relay.js"));
const passExt = await import(join(dir, "pass.js"));
const passRemote = await import(join(dir, "pass-remote.js"));
const pageSource = await Bun.file(join(dir, "page.js")).text();
const page = new Function(`${pageSource}; const p = globalThis.__roostrPage; delete globalThis.__roostrPage; return p;`)();

const realChrome = (globalThis as Record<string, unknown>).chrome;
afterEach(() => {
	(globalThis as Record<string, unknown>).chrome = realChrome;
});

test("the link reconnects after 1 s, doubling to at most a minute", () => {
	expect([0, 1, 2, 5, 6, 20].map(control.backoff)).toEqual([1000, 2000, 4000, 32_000, 60_000, 60_000]);
});

test("the popup names the agent in control while it is active, and says when stopped", () => {
	const now = 10 * 60_000;
	expect(control.controlLine({ stopped: false, controller: { name: "Books Agent", at: now - 1000 } }, now)).toBe("🐓 Controlled by Books Agent");
	expect(control.controlLine({ stopped: false, controller: { name: "Books Agent", at: now - control.IDLE_MS - 1 } }, now)).toBe("");
	expect(control.controlLine({ stopped: false, controller: null }, now)).toBe("");
	expect(control.controlLine({ stopped: true, controller: { name: "Books Agent", at: now } }, now)).toContain("Stopped");
});

test("after Stop every command is refused before anything runs", async () => {
	let touched = false;
	(globalThis as Record<string, unknown>).chrome = {
		storage: {
			local: { get: async () => ({ stopped: true }) },
			session: {
				set: async () => {
					touched = true;
				},
			},
		},
	};
	expect(await control.runCommand({ op: "open", args: { url: "https://example.com" }, agent: { id: "a", name: "A" } })).toEqual({ ok: false, code: "stopped", error: "The person pressed Stop in Roostr Ext." });
	expect(touched).toBe(false);
});

test("page.js reads roles as a person would", () => {
	expect(page.roleOf("a", "", null, false)).toBe("link");
	expect(page.roleOf("button", "", null, false)).toBe("button");
	expect(page.roleOf("input", "submit", null, false)).toBe("button");
	expect(page.roleOf("input", "password", null, false)).toBe("password");
	expect(page.roleOf("input", "", null, false)).toBe("textbox");
	expect(page.roleOf("select", "", null, false)).toBe("combobox");
	expect(page.roleOf("div", "", "menuitem option", false)).toBe("menuitem");
	expect(page.roleOf("div", "", null, true)).toBe("textbox");
});

test("page.js labels take the first words there are, tidied and capped", () => {
	expect(page.labelOf([null, "  ", "Save\n  and close ", "ignored"])).toBe("Save and close");
	expect(page.labelOf(["x".repeat(150)])).toHaveLength(100);
	expect(page.labelOf([undefined, ""])).toBe("");
});

test("password, card and one-time-code fields are secret: only filled or not leaves the page", () => {
	expect(page.secretField("password", "")).toBe(true);
	expect(page.secretField("text", "cc-number")).toBe(true);
	expect(page.secretField("text", "one-time-code")).toBe(true);
	expect(page.secretField("text", "email")).toBe(false);
});

test("page text is trimmed line by line, blank runs collapsed and capped", () => {
	expect(page.tidyText("  Invoices \t\n\n\n\n  Due\u00a0 today  ", 100)).toBe("Invoices\n\nDue today");
	expect(page.tidyText("abcdef", 3)).toBe("abc");
});

// ── Doing as much as possible (1.3) ──

test("keys and combinations press as Chrome's debugger wants them", () => {
	expect(control.parseKey("Enter")).toEqual({ key: "Enter", code: "Enter", keyCode: 13, modifiers: 0, text: "\r", commands: [] });
	expect(control.parseKey("escape")).toMatchObject({ key: "Escape", keyCode: 27, modifiers: 0 });
	expect(control.parseKey("Shift+Tab")).toEqual({ key: "Tab", code: "Tab", keyCode: 9, modifiers: 8, commands: [] });
	expect(control.parseKey("Meta+A")).toEqual({ key: "A", code: "KeyA", keyCode: 65, modifiers: 4, commands: ["selectAll"] });
	expect(control.parseKey("ctrl+c")).toEqual({ key: "c", code: "KeyC", keyCode: 67, modifiers: 2, commands: ["copy"] });
	expect(control.parseKey("x")).toEqual({ key: "x", code: "KeyX", keyCode: 88, modifiers: 0, text: "x", commands: [] });
	expect(control.parseKey("Shift+7")).toMatchObject({ code: "Digit7", modifiers: 8, text: "7" });
	expect(() => control.parseKey("Hyper+A")).toThrow("isn't a modifier");
	expect(() => control.parseKey("F13")).toThrow("isn't a key");
});

test("a tab or popup an agent's tab opens is adopted; the person's own new tabs aren't", () => {
	expect(control.adoptable({ id: 9, openerTabId: 7 }, [7])).toBe(true);
	expect(control.adoptable({ id: 9, openerTabId: 3 }, [7])).toBe(false);
	expect(control.adoptable({ id: 9 }, [7])).toBe(false);
	expect(control.adoptable({ id: 9, openerTabId: 7 }, [7, 9])).toBe(false);
	expect(control.openedSince([7], [7, 9, 11])).toEqual([9, 11]);
	expect(control.openedSince([7, 9], [7])).toEqual([]);
});

test("what counts as clickable: marked or a pointer cursor, but only the outermost of a pointer chain, never inside a control", () => {
	const base = { marked: false, pointer: true, insideControl: false, parentPointer: false, sameTextAsParent: false, hasLabel: true };
	expect(page.clickable(base)).toBe(true);
	expect(page.clickable({ ...base, pointer: false })).toBe(false);
	expect(page.clickable({ ...base, pointer: false, marked: true })).toBe(true);
	// Inherited pointer: the parent reading the same stands for it, and an unlabelled child is its icon.
	expect(page.clickable({ ...base, parentPointer: true, sameTextAsParent: true })).toBe(false);
	expect(page.clickable({ ...base, parentPointer: true, hasLabel: false })).toBe(false);
	expect(page.clickable({ ...base, parentPointer: true })).toBe(true);
	expect(page.clickable({ ...base, marked: true, insideControl: true })).toBe(false);
});

test("text finds exact words first, then any case, then words containing it", () => {
	const labels = ["Continue with Google", "X (Twitter)", "x (twitter) help", "Twitch", ""];
	expect(page.textMatches(labels, "X (Twitter)")).toEqual([1]);
	expect(page.textMatches(labels, "x (twitter)")).toEqual([1]);
	expect(page.textMatches(labels, "twit")).toEqual([1, 2, 3]);
	expect(page.textMatches(labels, "  ")).toEqual([]);
});

// A sign-in popup made of divs, as matcherino.com's is: pointer cursors, no roles, one hidden.
const FIXTURE = `<!doctype html><title>Log in</title><style>.p{cursor:pointer;padding:8px}</style>
<div id=modal><div class="p" id=g><img alt=""><span>Google</span></div>
<div class="p" id=x><span>X (Twitter)</span></div>
<div class="p" id=d><span class=icon></span><span>Discord</span></div>
<div tabindex=0 id=t>Twitch</div><div class="p" style="display:none">Hidden</div>
<button id=b><span class="p">Close</span></button><div id=out></div></div>
<script>for (const el of document.querySelectorAll(".p,#t")) el.addEventListener("click", () => (document.getElementById("out").textContent = "clicked " + el.id));</script>`;

test.skipIf(!chromeBinary())("in Chrome: divs with pointer cursors are listed once each, by their words, and text finds the one to click", async () => {
	const site = Bun.serve({ port: 0, fetch: () => new Response(FIXTURE, { headers: { "Content-Type": "text/html" } }) });
	try {
		const script = `${pageSource}
const p = globalThis.__roostrPage;
const listed = p.snapshot(200, 1000).elements.map((e) => e.role + " " + e.label);
const x = p.findText("x (twitter)");
const hit = document.elementFromPoint(x.x, x.y).closest(".p");
hit.click();
return JSON.stringify({ listed, x, hit: hit.id, out: document.getElementById("out").textContent, at: p.at(x.x, x.y), none: p.findText("Nothing like this") });`;
		const result = await credentialPageAction([], `http://127.0.0.1:${site.port}/`, script);
		const got = JSON.parse(result.actionResult);
		expect(got.listed).toEqual(["clickable Google", "clickable X (Twitter)", "clickable Discord", "clickable Twitch", "button Close"]);
		expect(got.hit).toBe("x");
		expect(got.out).toBe("clicked x");
		expect(got.at).toEqual({ label: "X (Twitter)", role: "clickable" });
		expect(got.none.error).toContain('Nothing visible reads "Nothing like this"');
	} finally {
		site.stop();
	}
}, 60_000);

// ── 2.6: the popup's board of every login; the side panel's chat about the site, or the whole app ──

const login = (id: string, state: string, more: Record<string, string> = {}) => ({ id, name: `Login ${id}`, host: "www.x.com", loginUrl: "https://x.com/login", state, ...more });
const ids = (list: Array<{ id: string }>) => list.map((l) => l.id);

test("the popup lists every login with its state: the ones waiting on the person first, longest waiting first, then the rest by name", () => {
	const result = {
		logins: [
			login("q", "connected", { name: "QuickBooks" }),
			login("m", "sign_in", { name: "Matcherino" }),
			login("i", "sent", { name: "instagram" }),
			login("x", "other_account", { name: "X", account: "@roostr" }),
			login("a", "waiting", { name: "Amazon" }),
			login("g", "connected", { name: "Gmail" }),
		],
	};
	// x has waited since 1 000, m since 2 000.
	const since = attention.waitingSince(attention.needingYou(result), attention.waitingSince([result.logins[3]], {}, 1_000), 2_000);
	expect(ids(attention.board(result, since))).toEqual(["x", "m", "a", "g", "i", "q"]);
	expect(attention.board(result, since).map(attention.loginStatus)).toEqual([
		{ button: "Switch" },
		{ button: "Sign in" },
		{ pill: "wait", text: "Checking ⏳" },
		{ pill: "ok", text: "Connected ✅" },
		{ pill: "wait", text: "Checking ⏳" },
		{ pill: "ok", text: "Connected ✅" },
	]);
	expect(attention.boardSummary(result)).toBe("2 logins need you");
	expect(attention.boardSummary({ logins: [login("q", "connected"), login("i", "sent")] })).toBe("Nothing needs you · 2 logins");
	expect(attention.boardSummary({ logins: [] })).toBe("No browser logins yet");
	expect(attention.board(undefined)).toEqual([]);
	expect(ids(attention.needingYou({ logins: [login("a", "connected"), login("d", "sign_in"), login("e", "other_account")] }))).toEqual(["d", "e"]);
});

test("the popup lists waiting logins first in, first out: the one waiting longest first, whatever the list's order", () => {
	const x = login("x", "sign_in"), y = login("y", "sign_in"), z = login("z", "sign_in");
	let since = attention.waitingSince([y], {}, 1_000);
	since = attention.waitingSince([x, y], since, 2_000);
	expect(since).toEqual({ y: 1_000, x: 2_000 });
	expect(attention.oldestFirst([x, y], since).map((l: { id: string }) => l.id)).toEqual(["y", "x"]);
	// y signed in: it leaves; z arrives later than x, so x is first.
	since = attention.waitingSince([x, z], since, 3_000);
	expect(since).toEqual({ x: 2_000, z: 3_000 });
	expect(attention.oldestFirst([z, x], since).map((l: { id: string }) => l.id)).toEqual(["x", "z"]);
	expect(attention.oldestFirst([], since)).toEqual([]);
});

test("a login the site turned down says so, and to log out there first when its login page just sends you back", () => {
	const note = attention.turnedDownNote(login("m", "sign_in", { host: "www.matcherino.com", problem: "Matcherino - Sharky turned down the sign-in." }));
	expect(note).toBe("Matcherino - Sharky turned down the sign-in. If matcherino.com doesn't ask you to sign in, log out there first, then sign in again.");
});

test("reminders come when a login starts waiting, then at most every 10 minutes", () => {
	const now = 100 * 60_000;
	expect(attention.remindDue(1, 0, now)).toBe(true);
	expect(attention.remindDue(1, now - 9 * 60_000, now)).toBe(false);
	expect(attention.remindDue(2, now - 10 * 60_000, now)).toBe(true);
	expect(attention.remindDue(0, 0, now)).toBe(false);
});

test("a login's notification says what it needs, and clicking it finds the login again", () => {
	expect(attention.notificationFor(login("cred-1", "sign_in", { name: "Matcherino X" }))).toEqual({ id: "login:cred-1", title: "Roostr", message: "Matcherino X needs you to sign in." });
	expect(attention.notificationFor(login("cred-2", "other_account", { name: "X", account: "@roostr" })).message).toBe("Chrome is signed in to another x.com account - sign in as @roostr.");
	expect(attention.loginOfNotification("login:cred-1")).toBe("cred-1");
	expect(attention.loginOfNotification("something-else")).toBe("");
});

test("the panel opens the app with a kept session while it has an hour left, handed over in the fragment", () => {
	const now = 1_000_000;
	const session = { token: "ab".repeat(32), expiresAt: now + 2 * 60 * 60_000, role: "ui" };
	expect(app.sessionUsable(session, now)).toBe(true);
	expect(app.sessionUsable({ ...session, expiresAt: now + 30 * 60_000 }, now)).toBe(false);
	expect(app.sessionUsable({ ...session, token: "short" }, now)).toBe(false);
	expect(app.sessionUsable({ ...session, role: "service" }, now)).toBe(false);
	expect(app.sessionUsable(undefined, now)).toBe(false);
	const url = app.pairingUrl("http://127.0.0.1:5190/app", { ...session, extra: "dropped" });
	expect(url.startsWith("http://127.0.0.1:5190/app#roostr-pair=")).toBe(true);
	expect(JSON.parse(decodeURIComponent(url.split("#roostr-pair=")[1]))).toEqual(session);
});

test("the site's chat is the Website object's chat page; Open in Roostr the whole app on it - locally signed in, remotely in bridge mode", () => {
	const local = "http://127.0.0.1:5190/app";
	expect(app.appRoute(local, app.chatRoute("website-x.com-abc"))).toBe("http://127.0.0.1:5190/app/chat/website-x.com-abc");
	expect(app.appRoute(local, app.objectRoute("website-x.com-abc"))).toBe("http://127.0.0.1:5190/app/object/website-x.com-abc");
	expect(app.appRoute(local, "")).toBe(local);
	// Locally the session rides after the route, in the fragment the app reads before routing.
	const session = { token: "ab".repeat(32), expiresAt: 2_000_000_000_000, role: "ui" };
	expect(app.pairingUrl(app.appRoute(local, app.chatRoute("w 1")), session).startsWith("http://127.0.0.1:5190/app/chat/w%201#roostr-pair=")).toBe(true);
	// Remotely the route goes before bridge mode's fragment, on the hosted app or a testing override.
	expect(app.appRoute(remote.remoteAppAddress(""), app.chatRoute("website-x.com-abc"))).toBe("https://roostr.space/app/chat/website-x.com-abc#roostr-bridge=1");
	expect(app.appRoute(remote.remoteAppAddress(""), app.objectRoute("website-x.com-abc"))).toBe("https://roostr.space/app/object/website-x.com-abc#roostr-bridge=1");
	expect(app.appRoute("http://127.0.0.1:5190/app/#roostr-bridge=1", app.chatRoute("w"))).toBe("http://127.0.0.1:5190/app/chat/w#roostr-bridge=1");
	expect(app.appRoute(remote.REMOTE_APP, "")).toBe(remote.REMOTE_APP);
});

test("the chat page is framed alone under the panel's header: roostr-embed=1 beside the hand-over, the whole app without it", () => {
	const session = { token: "ab".repeat(32), expiresAt: 2_000_000_000_000, role: "ui" };
	const local = app.embedded(app.pairingUrl(app.appRoute("http://127.0.0.1:5190/app", app.chatRoute("w")), session));
	expect(local.startsWith("http://127.0.0.1:5190/app/chat/w#roostr-pair=")).toBe(true);
	expect(local.endsWith("&roostr-embed=1")).toBe(true);
	// The session is URI-encoded: its JSON ends before the `&` (the app splits there).
	expect(JSON.parse(decodeURIComponent(local.split("#roostr-pair=")[1].split("&")[0]))).toEqual(session);
	expect(app.embedded(app.appRoute(remote.remoteAppAddress(""), app.chatRoute("w")))).toBe("https://roostr.space/app/chat/w#roostr-bridge=1&roostr-embed=1");
	expect(app.embedded("http://127.0.0.1:5190/app/chat/w")).toBe("http://127.0.0.1:5190/app/chat/w#roostr-embed=1");
});

test("Open Roostr - popup, menu, ⌥⇧R - starts its own tab's panel over on the site, once per ask; the space last picked for the site comes first", () => {
	const ask = app.panelAsk(7, 41, 1_000);
	expect(ask).toEqual({ windowId: 7, tabId: 41, at: 1_000 });
	// Every ask is the site's chat: there is no other view to ask for.
	expect(app.askedAgain(ask, 7, 41, null)).toBe(true);
	expect(app.askedAgain(app.panelAsk(7, 41, 2_000), 7, 41, ask)).toBe(true);
	// The ask the panel already followed, another tab's or window's, or none: nothing to start over.
	expect(app.askedAgain(ask, 7, 41, ask)).toBe(false);
	expect(app.askedAgain(ask, 7, 42, null)).toBe(false);
	expect(app.askedAgain(ask, 8, 41, null)).toBe(false);
	expect(app.askedAgain(undefined, 7, 41, null)).toBe(false);

	const spaces = [{ id: "a", name: "Farwell Castle" }, { id: "b", name: "Matcherino" }, { id: "c", name: "Vindicci" }, { id: "d", name: "Gnomon" }];
	// The space picked last for this site, then the login's, then the one picked last for any site.
	expect(ids(app.orderSpaces(spaces, { forSite: "d", suggested: "c", lastPicked: "b" }))).toEqual(["d", "c", "b", "a"]);
	expect(ids(app.orderSpaces(spaces, { suggested: "c", lastPicked: "b" }))).toEqual(["c", "b", "a", "d"]);
	expect(ids(app.orderSpaces(spaces, { lastPicked: "b" }))).toEqual(["b", "a", "c", "d"]);
	expect(ids(app.orderSpaces(spaces, { forSite: "b", suggested: "b", lastPicked: "b" }))).toEqual(["b", "a", "c", "d"]);
	// A space that is gone is skipped.
	expect(ids(app.orderSpaces(spaces, { forSite: "gone", suggested: "c" }))).toEqual(["c", "a", "b", "d"]);
	// Nothing to go on: Roostr's own order.
	expect(ids(app.orderSpaces(spaces, { lastPicked: "gone" }))).toEqual(["a", "b", "c", "d"]);
	expect(ids(app.orderSpaces(spaces))).toEqual(["a", "b", "c", "d"]);
});

// ── Remote mode ──────────────────────────────────────────────────────────

/** Timers the test runs by hand: `advance(ms)` fires what is due, in order. */
function fakeTimers() {
	let now = 0;
	let next = 0;
	const due = new Map<number, { at: number; fn: () => void; every: number }>();
	return {
		now: () => now,
		setTimeout: (fn: () => void, ms: number) => (due.set(++next, { at: now + ms, fn, every: 0 }), next),
		setInterval: (fn: () => void, ms: number) => (due.set(++next, { at: now + ms, fn, every: ms }), next),
		clearTimeout: (id: number) => due.delete(id),
		clearInterval: (id: number) => due.delete(id),
		pending: () => due.size,
		advance(ms: number) {
			const end = now + ms;
			for (;;) {
				const [id, timer] = [...due].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0] ?? [];
				if (!timer) break;
				now = timer.at;
				if (timer.every) timer.at += timer.every;
				else due.delete(id!);
				timer.fn();
			}
			now = end;
		},
	};
}

test("the panel uses the host computer through the hosted app unless the person chose this computer's Roostr, and it answers", () => {
	// Remote by default, even while this computer's web app answers (it may even be another account's).
	expect(remote.panelMode({ localAnswers: true })).toBe("remote");
	expect(remote.panelMode({ localAnswers: false })).toBe("remote");
	// "Use Roostr on this computer": local while its web app answers; when it doesn't, the host computer.
	expect(remote.panelMode({ localAnswers: true, useLocal: true })).toBe("local");
	expect(remote.panelMode({ localAnswers: false, useLocal: true })).toBe("remote");
	// The switch is offered only while there is a web app here to switch to.
	expect(remote.offersLocal({ localAnswers: true })).toBe(true);
	expect(remote.offersLocal({ localAnswers: false })).toBe(false);
	// Testing bridge mode against a local app forces remote mode, without the switch; an address the panel won't talk to doesn't.
	expect(remote.panelMode({ localAnswers: true, useLocal: true, remoteApp: "http://127.0.0.1:5190/app#roostr-bridge=1" })).toBe("remote");
	expect(remote.offersLocal({ localAnswers: true, remoteApp: "http://127.0.0.1:5190/app#roostr-bridge=1" })).toBe(false);
	expect(remote.panelMode({ localAnswers: true, useLocal: true, remoteApp: "https://evil.example/app" })).toBe("local");
	expect(remote.remoteAppAddress("")).toBe("https://roostr.space/app#roostr-bridge=1");
	expect(remote.remoteAppAddress("https://evil.example/app")).toBe("https://roostr.space/app#roostr-bridge=1");
	expect(remote.appOrigin(remote.REMOTE_APP)).toBe("https://roostr.space");
	expect(remote.appOrigin("https://roostr.space.evil.example/app")).toBe("");
});

test("the panel listens only to its own frame, on the app's origins, and only to bridge messages", () => {
	const frame = {};
	const hello = { roostr: "bridge-hello" };
	expect(remote.appMessage({ source: frame, origin: "https://roostr.space", data: hello }, frame)).toEqual(hello);
	expect(remote.appMessage({ source: frame, origin: "http://127.0.0.1:5190", data: hello }, frame)).toEqual(hello);
	expect(remote.appMessage({ source: {}, origin: "https://roostr.space", data: hello }, frame)).toBeNull();
	expect(remote.appMessage({ source: frame, origin: "https://evil.example", data: hello }, frame)).toBeNull();
	expect(remote.appMessage({ source: frame, origin: "https://roostr.space", data: { roostr: "pair" } }, frame)).toBeNull();
	expect(remote.appMessage({ source: frame, origin: "https://roostr.space", data: "bridge-hello" }, frame)).toBeNull();
	expect(remote.appMessage({ source: null, origin: "https://roostr.space", data: hello }, null)).toBeNull();
});

test("the key is taken as nsec or hex, and a wrong one is refused without repeating it", () => {
	const sk = generateSecretKey();
	const hex = Buffer.from(sk).toString("hex");
	expect(remote.parseKey(`  ${nip19.nsecEncode(sk)}\n`)).toBe(hex);
	expect(remote.parseKey(hex.toUpperCase())).toBe(hex);
	const npub = nip19.npubEncode(getPublicKey(sk));
	for (const wrong of [npub, "nsec1notakey", "", hex.slice(2)]) {
		let error = "";
		try {
			remote.parseKey(wrong);
		} catch (err) {
			error = (err as Error).message;
		}
		expect(error).toContain("isn't a private key");
		if (wrong) expect(error).not.toContain(wrong);
	}
});

test("relays default to Roostr's own and must be ws addresses", () => {
	expect(remote.parseRelays("")).toEqual(["wss://roostr-relay.fly.dev"]);
	expect(remote.parseRelays(" wss://a.example\nwss://b.example, wss://a.example ")).toEqual(["wss://a.example", "wss://b.example"]);
	expect(() => remote.parseRelays("https://a.example")).toThrow("isn't a relay address");
	expect(() => remote.parseRelays("wss://user:pw@a.example")).toThrow("isn't a relay address");
});

test("pipe messages are the account's own: self-encrypted, signed, tagged for this client, and the host's answers open", () => {
	const sk = generateSecretKey();
	const id = remote.identity(Buffer.from(sk).toString("hex"));
	expect(id.pk).toBe(getPublicKey(sk));
	const sealed = remote.seal(id, { type: "req", id: "r1", method: "GET", path: "/api/settings", body: null }, remote.requestTags("client-1", "machine-9"), 1_700_000_000_000);
	expect(sealed.kind).toBe(25081);
	expect(sealed.pubkey).toBe(id.pk);
	expect(sealed.created_at).toBe(1_700_000_000);
	expect(sealed.tags).toEqual([["c", "client-1"], ["m", "machine-9"]]);
	// The host reads it the way harness/src/nostrsync.ts self-encrypts.
	const hostKey = nip44.getConversationKey(sk, getPublicKey(sk));
	expect(JSON.parse(nip44.decrypt(sealed.content, hostKey))).toEqual({ type: "req", id: "r1", method: "GET", path: "/api/settings", body: null });
	expect(remote.requestTags("client-1")).toEqual([["c", "client-1"]]);

	const host = (content: unknown, key = sk, tags = [["c", "client-1"]]) => finalizeEvent({ kind: 25081, created_at: 1_700_000_001, tags, content: nip44.encrypt(JSON.stringify(content), nip44.getConversationKey(key, getPublicKey(key))) }, key);
	const here = { type: "here", machine: "machine-9", host: "Mac Studio" };
	expect(remote.unseal(id, "client-1", host(here))).toEqual(here);
	// Another account (even one encrypting to itself), another client, a forged or garbled event: nothing.
	expect(remote.unseal(id, "client-1", host(here, generateSecretKey()))).toBeNull();
	expect(remote.unseal(id, "client-1", host(here, sk, [["c", "client-2"]]))).toBeNull();
	expect(remote.unseal(id, "client-1", { ...host(here), content: host({ type: "res" }).content })).toBeNull();
	expect(remote.unseal(id, "client-1", { ...host(here), kind: 1 })).toBeNull();
	expect(remote.unseal(id, "client-1", host("just a string"))).toBeNull();
	expect(remote.pipeFilter(id, "client-1", 1_700_000_000_000)).toEqual({ kinds: [25081], authors: [id.pk], "#c": ["client-1"], since: 1_700_000_000 - 60 });
});

test("the computers that answered are listed once each, in order of answer, the main computer first", () => {
	let hosts: Array<{ machine: string; host: string }> = [];
	hosts = remote.addHost(hosts, { type: "here", machine: "m1", host: "FIG's Mac mini" });
	hosts = remote.addHost(hosts, { type: "here", machine: "m2", host: "" });
	hosts = remote.addHost(hosts, { type: "here", machine: "m1", host: "FIG's Mac mini" });
	hosts = remote.addHost(hosts, { type: "res", machine: "m3" });
	hosts = remote.addHost(hosts, { type: "here", machine: "m4", host: "Mac Studio", main: true });
	expect(hosts).toEqual([
		{ machine: "m4", host: "Mac Studio" },
		{ machine: "m1", host: "FIG's Mac mini" },
		{ machine: "m2", host: "m2" },
	]);
});

test("split answers are put back together in order, whatever order the parts come in", () => {
	const timers = fakeTimers();
	const parts = new remote.Parts(timers.now);
	const whole = { type: "res", id: "r1", status: 200, body: "plain" };
	expect(parts.add(whole)).toBe(whole);
	expect(parts.add({ type: "res", id: "r2", status: 200, part: 2, parts: 3, body: "C" })).toBeNull();
	expect(parts.add({ type: "res", id: "r2", status: 200, part: 0, parts: 3, body: "A" })).toBeNull();
	expect(parts.add({ type: "res", id: "r2", status: 200, part: 0, parts: 3, body: "A" })).toBeNull();
	expect(parts.add({ type: "res", id: "r2", status: 200, part: 1, parts: 3, body: "B" })).toEqual({ type: "res", id: "r2", status: 200, body: "ABC" });
	// Events go by eid, their payload in `data`.
	expect(parts.add({ type: "event", eid: "e1", part: 1, parts: 2, data: "}" })).toBeNull();
	expect(parts.add({ type: "event", eid: "e1", part: 0, parts: 2, data: "{" })).toEqual({ type: "event", eid: "e1", data: "{}" });
	expect(parts.add({ type: "res", id: "r3", part: 5, parts: 2, body: "x" })).toBeNull();
	// A part lost on the way: the rest is dropped after two minutes, and a fresh answer starts over.
	expect(parts.add({ type: "res", id: "r4", status: 200, part: 0, parts: 2, body: "old" })).toBeNull();
	timers.advance(remote.PARTS_MAX_AGE_MS + 1);
	expect(parts.add({ type: "res", id: "r4", status: 200, part: 1, parts: 2, body: "B" })).toBeNull();
	expect(parts.add({ type: "res", id: "r4", status: 200, part: 0, parts: 2, body: "A" })?.body).toBe("AB");
});

function bridgeOf(timers = fakeTimers()) {
	const sent: Array<{ message: Record<string, unknown>; machine: string }> = [];
	const posted: Array<Record<string, unknown>> = [];
	const status: string[] = [];
	const bridge = new remote.Bridge({
		host: { machine: "machine-9", host: "Mac Studio" },
		send: (message: Record<string, unknown>, machine: string) => sent.push({ message, machine }),
		post: (message: Record<string, unknown>) => posted.push(message),
		status: (text: string) => status.push(text),
		timers,
		now: timers.now,
	});
	return { bridge, sent, posted, status, timers };
}

test("the bridge answers the app's hello and carries its requests to the chosen computer and the answers back", () => {
	const { bridge, sent, posted } = bridgeOf();
	bridge.fromApp({ roostr: "bridge-hello" });
	expect(posted.pop()).toEqual({ roostr: "bridge-ready", host: "Mac Studio" });

	bridge.fromApp({ roostr: "bridge-req", id: "app-1", method: "POST", path: "/api/query", body: '{"type":"task"}' });
	bridge.fromApp({ roostr: "bridge-req", id: "app-2", method: "GET", path: "/api/settings", body: null });
	expect(sent.map((s) => s.machine)).toEqual(["machine-9", "machine-9"]);
	const [first, second] = sent.map((s) => s.message);
	expect(first).toMatchObject({ type: "req", method: "POST", path: "/api/query", body: '{"type":"task"}' });
	expect(second).toMatchObject({ type: "req", method: "GET", path: "/api/settings", body: null });
	// The panel's own ids: two panels with the same client id can't take each other's answers.
	expect(first.id).not.toBe("app-1");
	expect(first.id).not.toBe(second.id);

	bridge.fromHost({ type: "res", id: second.id, status: 0, error: "store down" });
	bridge.fromHost({ type: "res", id: first.id, status: 200, part: 1, parts: 2, body: "]}" });
	bridge.fromHost({ type: "res", id: first.id, status: 200, part: 0, parts: 2, body: '{"objects":[' });
	expect(posted).toEqual([
		{ roostr: "bridge-res", id: "app-2", status: 0, error: "store down" },
		{ roostr: "bridge-res", id: "app-1", status: 200, body: '{"objects":[]}' },
	]);
	// Answered once: a copy from a second relay, or an answer nobody asked for, goes nowhere.
	bridge.fromHost({ type: "res", id: first.id, status: 200, body: "again" });
	bridge.fromHost({ type: "res", id: "someone-else", status: 200, body: "x" });
	bridge.fromHost({ type: "req", id: first.id, method: "GET", path: "/", body: null });
	expect(posted).toHaveLength(2);

	bridge.fromApp({ roostr: "bridge-req", id: "app-3", method: "DELETE", path: "/api/x", body: null });
	bridge.fromApp({ roostr: "bridge-req", id: "app-4", method: "GET", path: "https://evil.example/", body: null });
	expect(posted.slice(2).map((p) => [p.id, p.status])).toEqual([
		["app-3", 0],
		["app-4", 0],
	]);
	expect(sent).toHaveLength(2);
});

test("a computer that doesn't answer in 30 s fails the request and says so on the panel, until it answers again", () => {
	const { bridge, sent, posted, status, timers } = bridgeOf();
	bridge.fromApp({ roostr: "bridge-req", id: "app-1", method: "GET", path: "/api/channels", body: null });
	timers.advance(29_000);
	expect(posted).toEqual([]);
	timers.advance(1_000);
	expect(posted).toEqual([{ roostr: "bridge-res", id: "app-1", status: 0, error: "Mac Studio unreachable: no answer in 30 s." }]);
	expect(status.at(-1)).toContain("Mac Studio isn't answering");
	// Too late: the app already has its answer.
	bridge.fromHost({ type: "res", id: sent[0].message.id, status: 200, body: "late" });
	expect(posted).toHaveLength(1);

	// A long answer still coming in parts keeps its request alive.
	bridge.fromApp({ roostr: "bridge-req", id: "app-2", method: "GET", path: "/api/objects/x", body: null });
	const id = sent[1].message.id;
	timers.advance(25_000);
	bridge.fromHost({ type: "res", id, status: 200, part: 0, parts: 2, body: "A" });
	timers.advance(25_000);
	bridge.fromHost({ type: "res", id, status: 200, part: 1, parts: 2, body: "B" });
	expect(posted.at(-1)).toEqual({ roostr: "bridge-res", id: "app-2", status: 200, body: "AB" });
	expect(status.at(-1)).toBe("");
	expect(timers.pending()).toBe(0);
});

test("remotely, the panel asks the chosen computer for the site's spaces and Website object, and hears back - or why not", async () => {
	const { bridge, sent, posted, status, timers } = bridgeOf();
	const spaces = bridge.ask("website", { url: "https://matcherino.com/t/1" });
	const opened = bridge.ask("website_open", { url: "https://matcherino.com/t/1", space: "space-b" });
	expect(sent.map((s) => s.machine)).toEqual(["machine-9", "machine-9"]);
	const [first, second] = sent.map((s) => s.message);
	expect(first).toMatchObject({ type: "panel", method: "website", params: { url: "https://matcherino.com/t/1" } });
	expect(second).toMatchObject({ type: "panel", method: "website_open", params: { url: "https://matcherino.com/t/1", space: "space-b" } });
	expect(first.id).not.toBe(second.id);

	const answer = { site: "matcherino.com", spaces: [{ id: "space-b", name: "Matcherino", website: "" }], suggested: "space-b" };
	bridge.fromHost({ type: "res", id: first.id, status: 200, body: JSON.stringify(answer) });
	bridge.fromHost({ type: "res", id: second.id, status: 0, error: "That space isn't one of yours." });
	expect(await spaces).toEqual(answer);
	await expect(opened).rejects.toThrow("That space isn't one of yours.");
	// The panel's own answers never reach the app.
	expect(posted).toEqual([]);

	// A computer that doesn't answer: the ask fails after 30 s, and the panel says so.
	const silent = bridge.ask("website", { url: "https://x.com/" });
	timers.advance(30_000);
	await expect(silent).rejects.toThrow("Mac Studio unreachable: no answer in 30 s.");
	expect(status.at(-1)).toContain("Mac Studio isn't answering");
	// The panel moving to another computer (or closing) ends what it still waited for.
	const left = bridge.ask("website", { url: "https://x.com/" });
	bridge.close();
	await expect(left).rejects.toThrow("stopped waiting");
	expect(timers.pending()).toBe(0);
});

test("the app's event stream is subscribed at once and renewed every minute while the panel is open", () => {
	const { bridge, sent, posted, timers } = bridgeOf();
	bridge.fromApp({ roostr: "bridge-events-open" });
	expect(sent).toEqual([{ message: { type: "events", ttl: 120_000, zip: "gzip" }, machine: "machine-9" }]);
	// The app reconnecting its stream asks again, without a second renewal running.
	bridge.fromApp({ roostr: "bridge-events-open" });
	timers.advance(120_000);
	expect(sent.map((s) => s.message.type)).toEqual(["events", "events", "events", "events"]);

	bridge.fromHost({ type: "event", data: '{"kind":"change"}' });
	bridge.fromHost({ type: "event", eid: "e1", part: 1, parts: 2, data: "b" });
	bridge.fromHost({ type: "event", eid: "e1", part: 0, parts: 2, data: "a" });
	expect(posted).toEqual([
		{ roostr: "bridge-event", data: '{"kind":"change"}' },
		{ roostr: "bridge-event", data: "ab" },
	]);

	bridge.close();
	timers.advance(600_000);
	expect(sent).toHaveLength(4);
	expect(timers.pending()).toBe(0);
});

class FakeSocket {
	static all: FakeSocket[] = [];
	sent: unknown[] = [];
	onopen?: () => void;
	onmessage?: (message: { data: string }) => void;
	onclose?: () => void;
	onerror?: () => void;
	constructor(readonly url: string) {
		FakeSocket.all.push(this);
	}
	send(frame: string) {
		this.sent.push(JSON.parse(frame));
	}
	close() {
		this.onclose?.();
	}
	deliver(data: unknown) {
		this.onmessage?.({ data: JSON.stringify(data) });
	}
}

test("the relay pipe subscribes on connect, sends to every relay, waits for a relay that is down only as long as the app waits, and reconnects", () => {
	FakeSocket.all = [];
	const timers = fakeTimers();
	const received: string[] = [];
	let asked = 0;
	const pipe = new relay.RelayPipe(["wss://a.example", "wss://b.example"], () => ({ kinds: [25081], n: ++asked }), (event: { id: string }) => received.push(event.id), { WebSocket: FakeSocket, timers, now: timers.now }).start();
	const [a, b] = FakeSocket.all;
	expect([a.url, b.url]).toEqual(["wss://a.example", "wss://b.example"]);

	// Published before either relay is up: each gets it once it is, after the subscription.
	expect(pipe.publish({ id: "who" })).toBe(0);
	a.onopen!();
	expect(a.sent).toEqual([["REQ", pipe.sub, { kinds: [25081], n: 1 }], ["EVENT", { id: "who" }]]);
	expect(pipe.publish({ id: "req-1" })).toBe(1);
	timers.advance(relay.QUEUE_MAX_AGE_MS + 1);
	b.onopen!();
	// "who" and "req-1" waited too long for b: the app has given up on them.
	expect(b.sent).toEqual([["REQ", pipe.sub, { kinds: [25081], n: 2 }]]);

	// The same event from both relays reaches the panel once; other subscriptions' events not at all.
	a.deliver(["EVENT", pipe.sub, { id: "e1" }]);
	b.deliver(["EVENT", pipe.sub, { id: "e1" }]);
	b.deliver(["EVENT", "other", { id: "e2" }]);
	a.deliver(["NOTICE", "hello"]);
	expect(received).toEqual(["e1"]);

	// A dropped relay comes back after 1 s, then 2 s, and subscribes again.
	a.close();
	expect(FakeSocket.all).toHaveLength(2);
	timers.advance(1_000);
	const a2 = FakeSocket.all[2];
	expect(a2.url).toBe("wss://a.example");
	a2.close();
	timers.advance(1_999);
	expect(FakeSocket.all).toHaveLength(3);
	timers.advance(1);
	FakeSocket.all[3].onopen!();
	expect(FakeSocket.all[3].sent[0]).toEqual(["REQ", pipe.sub, { kinds: [25081], n: 3 }]);
	expect(relay.relayBackoff(10)).toBe(30_000);

	// Closed: no reconnecting.
	pipe.close();
	timers.advance(60_000);
	expect(FakeSocket.all).toHaveLength(4);
});

test("a gzipped answer in parts reaches the app unzipped, and in the order answers arrived", async () => {
	const { bridge, sent, posted } = bridgeOf();
	bridge.fromApp({ roostr: "bridge-req", id: "big", method: "GET", path: "/api/objects", body: null });
	bridge.fromApp({ roostr: "bridge-req", id: "small", method: "GET", path: "/api/settings", body: null });
	const [bigReq, smallReq] = sent.map((s) => s.message);
	const objects = JSON.stringify(Array.from({ length: 3000 }, (_, i) => ({ id: `o${i}`, name: `Object ${i}` })));
	const zipped = Buffer.from(Bun.gzipSync(Buffer.from(objects))).toString("base64");
	const half = Math.ceil(zipped.length / 2);
	bridge.fromHost({ type: "res", id: bigReq.id, status: 200, zip: "gzip", part: 1, parts: 2, body: zipped.slice(half) });
	bridge.fromHost({ type: "res", id: bigReq.id, status: 200, zip: "gzip", part: 0, parts: 2, body: zipped.slice(0, half) });
	bridge.fromHost({ type: "res", id: smallReq.id, status: 200, body: "{}" });
	for (let i = 0; i < 50 && posted.length < 2; i++) await Bun.sleep(5);
	expect(posted).toEqual([
		{ roostr: "bridge-res", id: "big", status: 200, body: objects },
		{ roostr: "bridge-res", id: "small", status: 200, body: "{}" },
	]);
});

/** A Roostr computer on the other end of the relay: the harness's real answerer, its pass requests recorded. */
function relayToHost(sk: Uint8Array, answerPass: (params: Record<string, unknown>) => unknown) {
	const pk = getPublicKey(sk);
	const passCalls: Array<Record<string, unknown>> = [];
	let deliver: (event: unknown) => void = () => {};
	const answerer = new RemoteAnswerer({
		id: { sk, pk, conversationKey: nip44.getConversationKey(sk, pk) },
		machine: "machine-studio",
		host: async () => ({ host: "Mac Studio", main: true }),
		store: async () => new Response("{}"),
		panel: async (method, params) => {
			if (method !== "pass") throw new Error(`unknown request "${method}"`);
			passCalls.push(params);
			return answerPass(params);
		},
		send: async (event) => deliver(event),
	});
	let closed = false;
	class Pipe {
		constructor(_relays: string[], _filter: () => unknown, onEvent: (event: unknown) => void) {
			deliver = onEvent;
		}
		start() {
			return this;
		}
		publish(event: Event) {
			void answerer.receive(event);
			return 1;
		}
		close() {
			closed = true;
		}
	}
	return { Pipe, passCalls, closed: () => closed, answerer };
}

function memoryStorage(initial: Record<string, unknown>) {
	const data: Record<string, unknown> = { ...initial };
	return {
		data,
		get: async (keys: string | string[]) => Object.fromEntries((Array.isArray(keys) ? keys : [keys]).filter((k) => k in data).map((k) => [k, data[k]])),
		set: async (values: Record<string, unknown>) => void Object.assign(data, values),
	};
}

const amazon = { id: "cred-amazon", name: "Amazon", account: "", loginUrl: "https://www.amazon.com/gp/sign-in.html", host: "www.amazon.com", cookie: "at-main", needs: true, waiting: false, error: "" };
const amazonCookies = async () => [
	{ name: "at-main", value: "signed-in", domain: ".amazon.com", path: "/", expirationDate: Date.now() / 1000 + 3600, httpOnly: true, secure: true, sameSite: "no_restriction" },
	{ name: "session-id", value: "s1", domain: ".amazon.com", path: "/", session: true },
];
/** This computer's native host: missing (Chrome refuses the message), or this computer's Roostr answering. */
const noNativeHost = async () => Promise.reject(new Error("Specified native messaging host not found."));
function nativeHost(answer: (message: Record<string, unknown>) => unknown) {
	const calls: Array<Record<string, unknown>> = [];
	const send = async (_host: string, message: Record<string, unknown>) => (calls.push(message), answer(message));
	return { calls, send };
}
class SilentPipe {
	start() {
		return this;
	}
	publish() {
		return 1;
	}
	close() {}
}

test("by default the popup's logins come from the host computer over the relay - even where this computer's Roostr answers - and a sign-in in this Chrome is delivered there", async () => {
	const sk = generateSecretKey();
	const host = relayToHost(sk, (params) => (params.type === "watch" ? { logins: [amazon] } : { status: "saved" }));
	const storage = memoryStorage({ remoteKey: Buffer.from(sk).toString("hex") });
	const local = nativeHost(() => ({ logins: [] }));
	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: local.send }, storage: { local: storage }, cookies: { getAll: amazonCookies } };
	const result = await passExt.runPass({ openRemote: () => passRemote.openHost({ storage, Pipe: host.Pipe }), storage });
	expect(result.error).toBeUndefined();
	expect(result).toMatchObject({ mode: "remote", via: "Mac Studio" });
	expect(result.logins.map((l: { id: string; state: string }) => [l.id, l.state])).toEqual([["cred-amazon", "sent"]]);
	// The computer was found by `who`, asked for its logins, then handed this Chrome's cookies for the one that needs them.
	expect(host.passCalls[0]).toEqual({ type: "watch" });
	expect(host.passCalls[1]).toMatchObject({ type: "cookies", id: "cred-amazon" });
	expect((host.passCalls[1].cookies as Array<{ name: string }>).map((c) => c.name)).toEqual(["at-main", "session-id"]);
	// This computer's Roostr is never asked; the pass has its own client id, apart from the side panel's; the link closed after it.
	expect(local.calls).toEqual([]);
	expect(typeof storage.data.passClientId).toBe("string");
	expect(storage.data.remoteClientId).toBeUndefined();
	expect(host.closed()).toBe(true);
	// The same cookies are not sent twice: the person signs in again.
	const again = await passExt.runPass({ openRemote: () => passRemote.openHost({ storage, Pipe: host.Pipe }), storage });
	expect(again.logins[0].state).toBe("sign_in");
	expect(host.passCalls.filter((c) => c.type === "cookies")).toHaveLength(1);
	host.answerer.close();
});

test("once the person chose Roostr on this computer, logins come from its native host and never the relay; without the native host the popup says how to install it, with the way back", async () => {
	const storage = memoryStorage({ useLocalRoostr: true, remoteKey: Buffer.from(generateSecretKey()).toString("hex") });
	const local = nativeHost((message) => (message.type === "watch" ? { logins: [{ ...amazon, needs: false }] } : { error: "not asked" }));
	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: local.send }, storage: { local: storage }, cookies: { getAll: amazonCookies } };
	let relayOpened = 0;
	const openRemote = async () => (relayOpened++, null);
	expect(await passExt.passMode(storage)).toBe("local");
	const result = await passExt.runPass({ openRemote, storage });
	expect(result).toEqual({ mode: "local", logins: [{ ...amazon, needs: false, state: "connected" }] });
	expect(local.calls).toEqual([{ type: "watch" }]);

	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: noNativeHost }, storage: { local: storage } };
	const missing = await passExt.runPass({ openRemote, storage });
	expect(missing).toMatchObject({ mode: "local", unreachable: true, logins: [] });
	expect(relayOpened).toBe(0);
	expect(attention.connectionNotice(missing)).toMatchObject({ summary: "Not connected to this computer", title: "Connect Roostr Ext to Roostr", command: true, actions: ["host"] });
	// The native host there, Roostr not running: its words, and the way back.
	expect(attention.connectionNotice({ mode: "local", error: "Roostr isn't running on this computer", logins: [] })).toMatchObject({ title: "Roostr didn't answer", text: "Roostr isn't running on this computer", command: false, actions: ["host"] });
});

test("without the account key the popup says so with the side panel's key setup, offering this computer's Roostr only where it answers; a silent host computer is named, with Try again", async () => {
	const empty = memoryStorage({});
	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: noNativeHost }, storage: { local: empty } };
	expect(await passExt.passMode(empty)).toBe("remote");
	const noKey = await passExt.runPass({ openRemote: () => passRemote.openHost({ storage: empty }), storage: empty });
	expect(noKey).toEqual({ mode: "remote", error: passExt.NO_KEY, needsKey: true, localOffered: false, logins: [] });
	expect(attention.connectionNotice(noKey)).toMatchObject({ summary: "Not connected to your host computer", title: "Connect to your host computer", command: false, actions: ["setup"] });

	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: nativeHost(() => ({ logins: [] })).send }, storage: { local: empty } };
	const here = await passExt.runPass({ openRemote: () => passRemote.openHost({ storage: empty }), storage: empty });
	expect(here).toMatchObject({ needsKey: true, localOffered: true });
	expect(attention.connectionNotice(here).actions).toEqual(["setup", "local"]);

	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: noNativeHost }, storage: { local: empty } };
	const timers = fakeTimers();
	const storage = memoryStorage({ remoteKey: Buffer.from(generateSecretKey()).toString("hex") });
	const pending = passExt.runPass({ openRemote: () => passRemote.openHost({ storage, Pipe: SilentPipe, timers }), storage });
	// Until the computer search has started its 30 s wait (only microtasks stand before it).
	for (let i = 0; timers.pending() === 0 && i < 1000; i++) await Promise.resolve();
	timers.advance(30_000);
	const silent = await pending;
	expect(silent.needsKey).toBeUndefined();
	expect(silent.error).toContain("No Roostr computer answered over your relay in 30 s");
	expect(attention.connectionNotice(silent)).toMatchObject({ title: "No logins from your host computer", text: silent.error, actions: ["retry"] });

	// The side panel picked a computer that stopped answering: named.
	const picked = memoryStorage({ remoteKey: Buffer.from(generateSecretKey()).toString("hex"), remoteHost: { machine: "machine-studio", host: "Mac Studio" } });
	const quiet = passExt.runPass({ openRemote: () => passRemote.openHost({ storage: picked, Pipe: SilentPipe, timers }), storage: picked });
	for (let i = 0; timers.pending() === 0 && i < 1000; i++) await Promise.resolve();
	timers.advance(30_000);
	const named = await quiet;
	expect(named).toMatchObject({ mode: "remote", via: "Mac Studio", error: "Mac Studio didn't answer in 30 s. Is it on, with Roostr running?" });
	expect(attention.connectionNotice(named).title).toBe("No logins from Mac Studio");
});

test("a host computer whose Roostr predates the popup's requests says to update it", async () => {
	const sk = generateSecretKey();
	const host = relayToHost(sk, () => {
		throw new Error('unknown request "pass"');
	});
	const storage = memoryStorage({ remoteKey: Buffer.from(sk).toString("hex") });
	(globalThis as Record<string, unknown>).chrome = { runtime: { sendNativeMessage: noNativeHost }, storage: { local: storage } };
	const result = await passExt.runPass({ openRemote: () => passRemote.openHost({ storage, Pipe: host.Pipe }), storage });
	expect(result).toMatchObject({ mode: "remote", via: "Mac Studio", localOffered: false, logins: [] });
	expect(result.error).toBe("Mac Studio's Roostr is older than Roostr Ext: pull Roostr there and restart it (bun run service restart).");
	host.answerer.close();
});

test("over the relay, Roostr Ext gets only the logins' watch list and cookie delivery, checked as the native host's routes are, and the side panel's own requests", async () => {
	// The native host's third message, the `browser` tool's ticket, is not one of them.
	await expect(remotePanel("pass", { type: "browser", origin: "chrome-extension://abc/" })).rejects.toThrow('unknown pass request "browser"');
	await expect(remotePanel("pass", { type: "cookies", id: "", cookies: [] })).rejects.toThrow("id and cookies are required.");
	await expect(remotePanel("pass", { type: "cookies", id: "cred-amazon" })).rejects.toThrow("id and cookies are required.");
	await expect(remotePanel("pass", { type: "cookies", id: "cred-amazon", cookies: "at-main=1" })).rejects.toThrow("id and cookies are required.");
	await expect(remotePanel("store_token", {})).rejects.toThrow('unknown request "store_token"');
});

test("a space in the panel's list shows its picture, else its emoji, else its first letter", () => {
	expect(app.spaceIconOf({ name: "Matcherino", icon: "data:image/webp;base64,UklGR" })).toEqual({ image: "data:image/webp;base64,UklGR" });
	expect(app.spaceIconOf({ name: "Farwell Castle", icon: "🏠" })).toEqual({ text: "🏠" });
	expect(app.spaceIconOf({ name: "yardy", icon: "" })).toEqual({ text: "Y", letter: true });
});

test("the framed chat carries which Chrome it is from beside the pairing or bridge hand-over", () => {
	const browser = { machine: "machine-laptop", host: "Grant’s MacBook Pro" };
	const page = "https://qbo.intuit.com/app?a=1&b=2";
	const local = app.browserUrl("http://127.0.0.1:5190/app/chat/w#roostr-pair=session", browser, page, 42);
	expect(local).toBe(`http://127.0.0.1:5190/app/chat/w#roostr-pair=session&roostr-browser=${encodeURIComponent(JSON.stringify({ ...browser, url: page, tab: 42 }))}`);
	const remoteUrl = app.browserUrl("https://roostr.space/app/chat/w#roostr-bridge=1", browser, page, 42);
	expect(JSON.parse(decodeURIComponent(remoteUrl.split("roostr-browser=")[1]))).toEqual({ ...browser, url: page, tab: 42 });
	const unidentified = app.browserUrl("https://roostr.space/app", null, page);
	expect(JSON.parse(decodeURIComponent(unidentified.split("roostr-browser=")[1]))).toMatchObject({ machine: "unidentified", url: page });
});

test("a site's chosen space opens directly next time; several first choices still ask", () => {
	const matcherino = { id: "space-matcherino", name: "Matcherino" };
	const castle = { id: "space-castle", name: "Farwell Castle" };
	expect(app.rememberedSpace([castle, matcherino], "space-matcherino")).toBe(matcherino);
	expect(app.rememberedSpace([castle, matcherino], "space-other")).toBeNull();
	expect(app.rememberedSpace([castle, matcherino], undefined)).toBeNull();
	expect(app.rememberedSpace([matcherino], "space-other")).toBe(matcherino);
	expect(app.rememberedSpace([], "space-matcherino")).toBeNull();
});
