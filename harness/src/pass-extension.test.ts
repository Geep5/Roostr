/**
 * Roostr Ext's browser control (roostr-pass/control.js, page.js, chat.js):
 * reconnect backoff, the popup's control line, Stop refusing every command,
 * keys, new-tab adoption, page.js's reading of elements (roles, labels,
 * secret fields, page text, what counts as clickable, text matching) -
 * and, in a real headless Chrome when this computer has one, what page.js
 * lists and clicks on a page of divs with click handlers.
 */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { chromeBinary, credentialPageAction } from "./browser";

const dir = join(import.meta.dir, "..", "..", "roostr-pass");
// Plain JavaScript loaded by Chrome, outside the harness's TypeScript.
const control = await import(join(dir, "control.js"));
const chat = await import(join(dir, "chat.js"));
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

// ── The side panel chat (chat.js) ──

test("replies get Markdown basics: bold, italic, code, links, lists, code blocks and agent mentions", () => {
	expect(chat.inline("**Paid** *3* `INV-9` [open](https://qbo.intuit.com/x) see https://example.com/a. @Books", ["Books"])).toEqual([
		{ t: "b", text: "Paid" },
		{ t: "text", text: " " },
		{ t: "i", text: "3" },
		{ t: "text", text: " " },
		{ t: "code", text: "INV-9" },
		{ t: "text", text: " " },
		{ t: "link", text: "open", href: "https://qbo.intuit.com/x" },
		{ t: "text", text: " see " },
		{ t: "link", text: "https://example.com/a", href: "https://example.com/a" },
		{ t: "text", text: ". " },
		{ t: "mention", text: "@Books" },
	]);
	expect(chat.blocks("Unpaid:\n- Acme $40\n- Bolt $12\n\n1. first\n2. second\n```\nraw *text*\n```\nDone")).toEqual([
		{ type: "p", inline: [{ t: "text", text: "Unpaid:" }] },
		{ type: "ul", items: [[{ t: "text", text: "Acme $40" }], [{ t: "text", text: "Bolt $12" }]] },
		{ type: "ol", items: [[{ t: "text", text: "first" }], [{ t: "text", text: "second" }]] },
		{ type: "code", text: "raw *text*" },
		{ type: "p", inline: [{ t: "text", text: "Done" }] },
	]);
	// A javascript: link is never a link.
	expect(chat.inline("[x](javascript:alert(1))").every((t: { t: string }) => t.t === "text")).toBe(true);
});

test("@ opens the agent menu at a word start, and a pick writes @Name as the app's composer does", () => {
	expect(chat.mentionQuery("ask @boo", 8)).toEqual({ start: 4, query: "boo" });
	expect(chat.mentionQuery("mail me@example", 15)).toBeNull();
	expect(chat.mentionQuery("@Books\nnext", 11)).toBeNull();
	const agents = [{ name: "Sharky's Mac Studio" }, { name: "Books" }, { name: "Notebook keeper" }];
	expect(chat.matchAgents(agents, "boo").map((a: { name: string }) => a.name)).toEqual(["Books", "Notebook keeper"]);
	expect(chat.insertMention("ask @boo now", 4, 8, "Books")).toEqual({ text: "ask @Books now", caret: 11 });
	expect(chat.insertMention("ask @boo", 4, 8, "Books")).toEqual({ text: "ask @Books ", caret: 11 });
});

test("About this page adds the tab's title and address only, and only for websites", () => {
	expect(chat.aboutPage({ url: "https://qbo.intuit.com/app/invoices", title: " Invoices \n QuickBooks " })).toBe("About this page: Invoices QuickBooks - https://qbo.intuit.com/app/invoices");
	expect(chat.aboutPage({ url: "chrome://settings", title: "Settings" })).toBe("");
	expect(chat.aboutPage(undefined)).toBe("");
});

test("the person's messages show only their words - older ones lose their tag and page line", () => {
	const agent = "Sharky's Mac Studio";
	expect(chat.displayText("@Sharky's Mac Studio (About this page: Invoices (2) - https://qbo.intuit.com/)\nwhat's due?", agent)).toBe("what's due?");
	expect(chat.displayText("@Sharky's Mac Studio list unpaid invoices", agent)).toBe("list unpaid invoices");
	expect(chat.displayText("(About this page: X - https://x.com)\nhi", agent)).toBe("hi");
	// Today's messages, and other mentions, are as typed.
	expect(chat.displayText("what's due?", agent)).toBe("what's due?");
	expect(chat.displayText("@Books pay day?", agent)).toBe("@Books pay day?");
	expect(chat.displayText("@Sharky's Mac Studios rock", agent)).toBe("@Sharky's Mac Studios rock");
});

test("live progress shows each working agent's step until its run is done", () => {
	let runs = new Map();
	runs = chat.foldLive(runs, { run: "r1", agent: "a", kind: "thinking", text: "" });
	expect(chat.liveLine(runs.get("r1"), "Mac")).toBe("Mac - thinking…");
	runs = chat.foldLive(runs, { run: "r1", agent: "a", kind: "step", text: "browser open" });
	expect(chat.liveLine(runs.get("r1"), "Mac")).toBe("Mac - browser open…");
	runs = chat.foldLive(runs, { run: "r1", agent: "a", kind: "text", text: "Here" });
	expect(chat.liveLine(runs.get("r1"), "Mac")).toBe("Mac - writing…");
	runs = chat.foldLive(runs, { run: "r1", agent: "a", kind: "done", text: "" });
	expect(runs.size).toBe(0);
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

test("a space's picture icon draws as an image, never as text; an emoji as itself; none as its first letter", () => {
	const webp = "data:image/webp;base64,UklGRkYTAABXRUJQVlA4WAoAAAAwAAAA/wAAiwAASUNDUMgBAAAAAAHI";
	expect(chat.spaceIcon({ name: "Matcherino", icon: webp })).toEqual({ kind: "image", src: webp });
	expect(chat.spaceIcon({ name: "Farwell Castle", icon: "🏠" })).toEqual({ kind: "emoji", text: "🏠" });
	expect(chat.spaceIcon({ name: "yardy", icon: "" })).toEqual({ kind: "letter", text: "Y" });
	// A long encoded value that isn't a picture is not shown as text either.
	expect(chat.spaceIcon({ name: "Eaden", icon: "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmc" }).kind).toBe("letter");
});
