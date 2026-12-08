/**
 * Roostr Pass's browser control (roostr-pass/control.js, page.js): the
 * pieces that need no Chrome - reconnect backoff, the popup's control line,
 * Stop refusing every command, and page.js's reading of elements (roles,
 * labels, secret fields, page text).
 */
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";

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
	expect(await control.runCommand({ op: "open", args: { url: "https://example.com" }, agent: { id: "a", name: "A" } })).toEqual({ ok: false, code: "stopped", error: "The person pressed Stop in Roostr Pass." });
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
	expect(chat.aboutPage({ url: "https://qbo.intuit.com/app/invoices", title: " Invoices \n QuickBooks " })).toBe("(About this page: Invoices QuickBooks - https://qbo.intuit.com/app/invoices)");
	expect(chat.aboutPage({ url: "chrome://settings", title: "Settings" })).toBe("");
	expect(chat.aboutPage(undefined)).toBe("");
	expect(chat.composeMessage(" what's due? ", "(About this page: X - https://x.com)")).toBe("(About this page: X - https://x.com)\nwhat's due?");
	expect(chat.composeMessage("hi", "")).toBe("hi");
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
