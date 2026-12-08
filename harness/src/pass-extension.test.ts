/**
 * Roostr Ext (roostr-pass/): the browser control (control.js, page.js) -
 * reconnect backoff, the popup's control line, Stop refusing every command,
 * keys, new-tab adoption, page.js's reading of elements (roles, labels,
 * secret fields, page text, what counts as clickable, text matching), and,
 * in a real headless Chrome when this computer has one, what page.js lists
 * and clicks on a page of divs with click handlers - and what the toolbar
 * icon does (attention.js): the popup only while a login needs the person
 * or an agent is in control, otherwise Roostr in the side panel.
 */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { chromeBinary, credentialPageAction } from "./browser";

const dir = join(import.meta.dir, "..", "..", "roostr-pass");
// Plain JavaScript loaded by Chrome, outside the harness's TypeScript.
const control = await import(join(dir, "control.js"));
const attention = await import(join(dir, "attention.js"));
const app = await import(join(dir, "app.js"));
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

// ── 2.0: Roostr in the side panel; the popup only when something needs you ──

const login = (id: string, state: string, more: Record<string, string> = {}) => ({ id, name: `Login ${id}`, host: "www.x.com", loginUrl: "https://x.com/login", state, ...more });

test("the icon takes the person to a waiting login's page, the popup only for setup or control, else Roostr in the side panel", () => {
	const fine = { logins: [login("a", "connected"), login("b", "waiting"), login("c", "sent")] };
	expect(attention.actionMode({ result: fine, controlled: false, stopped: false })).toBe("panel");
	expect(attention.actionMode({ result: { logins: [...fine.logins, login("d", "sign_in")] }, controlled: false, stopped: false })).toBe("login");
	expect(attention.actionMode({ result: { logins: [login("e", "other_account")] }, controlled: false, stopped: false })).toBe("login");
	// A waiting login comes first, even while an agent is in control.
	expect(attention.actionMode({ result: { logins: [login("d", "sign_in")] }, controlled: true, stopped: false })).toBe("login");
	// Not set up yet (the native host): the popup says how.
	expect(attention.actionMode({ result: { error: "not found", unreachable: true, logins: [] }, controlled: false, stopped: false })).toBe("popup");
	// An agent in control: Stop is in the popup; stopped: Resume is.
	expect(attention.actionMode({ result: fine, controlled: true, stopped: false })).toBe("popup");
	expect(attention.actionMode({ result: fine, controlled: false, stopped: true })).toBe("popup");
	// Before the first pass: Roostr.
	expect(attention.actionMode({ result: undefined, controlled: false, stopped: false })).toBe("panel");
	expect(attention.needingYou({ logins: [login("a", "connected"), login("d", "sign_in"), login("e", "other_account")] }).map((l: { id: string }) => l.id)).toEqual(["d", "e"]);
});

test("waiting logins are taken first in, first out: the one waiting longest, whatever the list's order", () => {
	const x = login("x", "sign_in"), y = login("y", "sign_in"), z = login("z", "sign_in");
	let since = attention.waitingSince([y], {}, 1_000);
	since = attention.waitingSince([x, y], since, 2_000);
	expect(since).toEqual({ y: 1_000, x: 2_000 });
	expect(attention.nextLogin([x, y], since).id).toBe("y");
	// y signed in: it leaves; z arrives later than x, so x is next.
	since = attention.waitingSince([x, z], since, 3_000);
	expect(since).toEqual({ x: 2_000, z: 3_000 });
	expect(attention.nextLogin([z, x], since).id).toBe("x");
	expect(attention.nextLogin([], since)).toBeNull();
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

test("the panel opens the page's Website object in the app; a new site is offered in its login's space, else the last one picked", () => {
	expect(app.objectUrl("http://127.0.0.1:5190/app", "website-x.com-abc")).toBe("http://127.0.0.1:5190/app/object/website-x.com-abc");
	const spaces = [{ id: "a", name: "Farwell Castle" }, { id: "b", name: "Matcherino" }, { id: "c", name: "Vindicci" }];
	const ids = (list: Array<{ id: string }>) => list.map((s) => s.id);
	expect(ids(app.orderSpaces(spaces, "c", "b"))).toEqual(["c", "a", "b"]);
	expect(ids(app.orderSpaces(spaces, "", "b"))).toEqual(["b", "a", "c"]);
	// A remembered space that's gone, or nothing to go on: Roostr's own order.
	expect(ids(app.orderSpaces(spaces, "", "gone"))).toEqual(["a", "b", "c"]);
	expect(ids(app.orderSpaces(spaces, "", ""))).toEqual(["a", "b", "c"]);
});
