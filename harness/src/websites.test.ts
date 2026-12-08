/** Website objects (websites.ts): which site a page is, which object is its, which space a new one is offered in first. */
import { expect, test } from "bun:test";
import type { QueryRow } from "./api";
import { siteOf, suggestedSpace, websiteFor } from "./websites";

const row = (id: string, typeKey: string, fields: Record<string, string>, updatedAt = 0): QueryRow => ({
	id,
	typeKey,
	createdAt: 0,
	updatedAt,
	fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { stringValue: v }])),
});

test("a page's site is its host without www, whatever the path; only web pages have one", () => {
	expect(siteOf("https://www.Matcherino.com/t/123?x=1")).toBe("matcherino.com");
	expect(siteOf("http://app.quickbooks.intuit.com/app/homepage")).toBe("app.quickbooks.intuit.com");
	for (const notAPage of ["chrome://newtab/", "chrome-extension://abc/sidepanel.html", "file:///tmp/a.html", "", "not a url"]) expect(siteOf(notAPage)).toBe("");
});

test("every page of a site opens the same Website object, the most recently changed if there are two", () => {
	const rows = [
		row("old", "website", { url: "https://matcherino.com" }, 1),
		row("new", "website", { url: "https://www.matcherino.com" }, 2),
		row("other", "website", { url: "https://x.com" }, 3),
		row("bookmark", "bookmark", { url: "https://matcherino.com" }, 4),
	];
	expect(websiteFor(rows, siteOf("https://matcherino.com/t/9"))?.id).toBe("new");
	expect(websiteFor(rows, "x.com")?.id).toBe("other");
	expect(websiteFor(rows, "instagram.com")).toBeNull();
});

test("a new site is offered first in the space of the person's login for it, subdomains included", () => {
	const creds = [
		row("c1", "credential", { channel: "space-farwell", login_url: "https://x.com/login" }),
		row("c2", "credential", { channel: "space-matcherino", login_url: "https://matcherino.com/login", session_host: "matcherino.com" }),
		row("c3", "credential", { channel: "space-ig", session_host: "www.instagram.com" }),
	];
	expect(suggestedSpace(creds, "matcherino.com")).toBe("space-matcherino");
	expect(suggestedSpace(creds, "app.matcherino.com")).toBe("space-matcherino");
	expect(suggestedSpace(creds, "instagram.com")).toBe("space-ig");
	expect(suggestedSpace(creds, "example.com")).toBe("");
});
