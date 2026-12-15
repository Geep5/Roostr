/**
 * Website objects (websites.ts): which site a page is, which object is a site's in a space, which
 * space its chat is offered in first, and "Chat about this site" finding the chosen space's Website
 * object or making it there.
 */
import { afterEach, expect, spyOn, test } from "bun:test";
import * as api from "./api";
import type { QueryRow } from "./api";
import { openWebsite, siteOf, spacesFor, suggestedSpace, websiteIn, websiteRequest, websiteSpaces } from "./websites";

const row = (id: string, typeKey: string, fields: Record<string, string>, updatedAt = 0): QueryRow => ({
	id,
	typeKey,
	createdAt: 0,
	updatedAt,
	fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, { stringValue: v }])),
});

const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
	for (const spy of spies.splice(0)) spy.mockRestore();
});

test("a page's site is its host without www, whatever the path; only web pages have one", () => {
	expect(siteOf("https://www.Matcherino.com/t/123?x=1")).toBe("matcherino.com");
	expect(siteOf("http://app.quickbooks.intuit.com/app/homepage")).toBe("app.quickbooks.intuit.com");
	for (const notAPage of ["chrome://newtab/", "chrome-extension://abc/sidepanel.html", "file:///tmp/a.html", "", "not a url"]) expect(siteOf(notAPage)).toBe("");
});

test("every page of a site opens the same Website object of a space, the most recently changed if there are two, never another space's", () => {
	const rows = [
		row("old", "website", { channel: "a", url: "https://matcherino.com" }, 1),
		row("new", "website", { channel: "a", url: "https://www.matcherino.com" }, 2),
		row("in-b", "website", { channel: "b", url: "https://matcherino.com" }, 5),
		row("other", "website", { channel: "a", url: "https://x.com" }, 3),
		row("bookmark", "bookmark", { channel: "a", url: "https://matcherino.com" }, 4),
	];
	expect(websiteIn(rows, siteOf("https://matcherino.com/t/9"), "a")?.id).toBe("new");
	expect(websiteIn(rows, "matcherino.com", "b")?.id).toBe("in-b");
	expect(websiteIn(rows, "x.com", "a")?.id).toBe("other");
	expect(websiteIn(rows, "x.com", "b")).toBeNull();
	expect(websiteIn(rows, "instagram.com", "a")).toBeNull();
});

test("a site's chat is offered first in the space of the person's login for it, subdomains included", () => {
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

test("the spaces come in Roostr's order with the login's space first, each naming the site's Website object there", () => {
	const spaces = [{ id: "a", name: "Farwell Castle", icon: "🏠" }, { id: "b", name: "Matcherino", icon: "data:image/webp;base64,AA" }, { id: "c", name: "Vindicci" }];
	const websites = [row("w-c", "website", { channel: "c", url: "https://matcherino.com" }), row("w-a-x", "website", { channel: "a", url: "https://x.com" })];
	// Each carries its space's icon, for the panel's list ("" for none).
	expect(spacesFor("matcherino.com", spaces, websites, "b")).toEqual([
		{ id: "b", name: "Matcherino", icon: "data:image/webp;base64,AA", website: "" },
		{ id: "a", name: "Farwell Castle", icon: "🏠", website: "" },
		{ id: "c", name: "Vindicci", icon: "", website: "w-c" },
	]);
	expect(spacesFor("x.com", spaces, websites, "").map((s) => [s.id, s.website])).toEqual([["a", "w-a-x"], ["b", ""], ["c", ""]]);
});

/** A store of spaces, Website objects and logins; what was created is recorded. */
function fakeStore(rows: QueryRow[]) {
	const created: Array<{ name: string; typeKey: string; fields: Record<string, api.ValueJSON>; id: string }> = [];
	spies.push(
		spyOn(api, "ownedSpaces").mockImplementation(async () => [{ id: "space-a", name: "Farwell Castle", icon: "🏠" }, { id: "space-b", name: "Matcherino", icon: "" }]),
		spyOn(api, "queryAll").mockImplementation(async (body: Record<string, unknown>) => {
			const channel = (body.filters as Array<{ key: string; value: string }> | undefined)?.find((f) => f.key === "channel")?.value;
			return rows.filter((r) => r.typeKey === body.type && (channel === undefined || api.str(r.fields, "channel") === channel));
		}),
		spyOn(api, "createDefault").mockImplementation(async (name: string, typeKey: string, fields: Record<string, api.ValueJSON>, id: string) => {
			created.push({ name, typeKey, fields, id });
			return true;
		}),
		spyOn(api, "createObject").mockImplementation(async () => {
			throw new Error("only fixed ids here");
		}),
	);
	return created;
}

test("Chat about this site: the chosen space's Website object is found when it has one, else made there - once per site per space", async () => {
	const created = fakeStore([
		row("w-a", "website", { channel: "space-a", url: "https://matcherino.com" }),
		row("type-website-space-a", "type", { channel: "space-a", key: "website" }),
		row("cred", "credential", { channel: "space-b", login_url: "https://matcherino.com/login" }),
	]);
	// Asked first: every space, the login's first, the one that has the site's object says so.
	expect(await websiteSpaces("https://www.matcherino.com/t/1")).toEqual({
		site: "matcherino.com",
		spaces: [{ id: "space-b", name: "Matcherino", icon: "", website: "" }, { id: "space-a", name: "Farwell Castle", icon: "🏠", website: "w-a" }],
		suggested: "space-b",
	});
	// A page that isn't a website: nothing to ask, Roostr opens as it is.
	expect(await websiteSpaces("chrome://newtab/")).toEqual({ site: "", spaces: [], suggested: "" });

	// The space that has it: found, nothing made.
	expect(await openWebsite("https://www.matcherino.com/t/1", "space-a")).toEqual({ id: "w-a", site: "matcherino.com", space: "space-a" });
	expect(created).toEqual([]);

	// The space without: its Website type, then the site's object under its fixed id, at the site's root.
	expect(await websiteRequest("website_open", { url: "https://www.matcherino.com/t/1?x=2", space: "space-b" })).toEqual({ id: "website-matcherino.com-space-b", site: "matcherino.com", space: "space-b" });
	expect(created.map((c) => [c.typeKey, c.id])).toEqual([["type", "type-website-space-b"], ["website", "website-matcherino.com-space-b"]]);
	expect(created[1]).toMatchObject({ name: "matcherino.com", fields: { channel: { stringValue: "space-b" }, url: { stringValue: "https://www.matcherino.com" }, iconEmoji: { stringValue: "🌐" } } });

	// Not a space of yours, not a website, not a request: refused before anything is made.
	await expect(openWebsite("https://matcherino.com/", "space-shared")).rejects.toThrow("That space isn't one of yours.");
	await expect(openWebsite("chrome://newtab/", "space-a")).rejects.toThrow("Only a website");
	await expect(websiteRequest("website_create", { url: "https://matcherino.com/", space: "space-a" })).rejects.toThrow('unknown request "website_create"');
	expect(created).toHaveLength(2);
});
