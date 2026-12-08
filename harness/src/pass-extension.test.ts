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
