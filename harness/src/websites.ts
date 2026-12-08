/**
 * Website objects: one per site (`matcherino.com`, whatever page of it), the
 * place a site's notes, chat and agents live. Opening Roostr Ext's side panel
 * on a page opens that site's Website object (pass-browser.ts answers the
 * panel's "website" request); a site with none yet is made one in the space
 * the person picks ("website_create"), the space of their login for that site
 * offered first. The Website type is made in a space the first time one is.
 */

import { createDefault, createObject, ownedSpaces, queryAll, str, sv, type QueryRow } from "./api";

export const WEBSITE_TYPE = "website";

/** A page's site: its host, lowercase, without `www.`; "" for anything but an http(s) page. */
export function siteOf(url: string): string {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return "";
	}
	if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
	return parsed.hostname.toLowerCase().replace(/^www\./, "");
}

/** The Website object for `site` among `rows`: the one most recently changed when there are several. */
export function websiteFor(rows: QueryRow[], site: string): QueryRow | null {
	const matching = rows.filter((r) => r.typeKey === WEBSITE_TYPE && siteOf(str(r.fields, "url")) === site);
	return matching.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/** The space a new Website object is offered in first: that of the person's login (Credential) for the site, else "". */
export function suggestedSpace(credentials: QueryRow[], site: string): string {
	for (const c of credentials) {
		const hosts = [str(c.fields, "login_url"), str(c.fields, "session_host")].map((h) => siteOf(h.includes("://") ? h : `https://${h}`));
		if (hosts.some((h) => h && (h === site || site.endsWith(`.${h}`) || h.endsWith(`.${site}`)))) return str(c.fields, "channel");
	}
	return "";
}

export type WebsiteLookup =
	| { id: string; site: string }
	| { site: string; spaces: Array<{ id: string; name: string }>; suggested: string };

/**
 * The panel's "website" request: the site's Website object, or - none yet - the spaces it could
 * go in, the suggested one first. `site` "" (a chrome:// page, a new tab): Roostr opens as it is.
 */
export async function lookupWebsite(url: string): Promise<WebsiteLookup> {
	const site = siteOf(url);
	if (!site) return { site: "", spaces: [], suggested: "" };
	const found = websiteFor(await queryAll({ type: WEBSITE_TYPE }), site);
	if (found) return { id: found.id, site };
	const [spaces, credentials] = await Promise.all([ownedSpaces(), queryAll({ type: "credential" })]);
	const suggested = suggestedSpace(credentials, site);
	const mine = spaces.map(({ id, name }) => ({ id, name }));
	return { site, spaces: [...mine.filter((s) => s.id === suggested), ...mine.filter((s) => s.id !== suggested)], suggested };
}

/** Spaces whose Website type this process has made sure of. */
const typeReady = new Map<string, Promise<void>>();

function ensureWebsiteType(space: string): Promise<void> {
	let ready = typeReady.get(space);
	if (!ready) {
		ready = (async () => {
			const types = await queryAll({ type: "type", filters: [{ key: "channel", condition: "equal", value: space }] });
			if (types.some((t) => str(t.fields, "key") === WEBSITE_TYPE)) return;
			await createDefault("Website", "type", {
				channel: sv(space),
				key: sv(WEBSITE_TYPE),
				name: sv("Website"),
				description: sv("One site you use (its address in URL): its notes, chat and agents. Roostr Ext opens it when you open Roostr on that site."),
				iconEmoji: sv("🌐"),
				layout: sv("page"),
				system: { boolValue: true },
			}, `type-${WEBSITE_TYPE}-${space}`);
		})().catch((err) => {
			typeReady.delete(space);
			throw err;
		});
		typeReady.set(space, ready);
	}
	return ready;
}

/**
 * The panel's "website_create" request: the site's Website object in `space` - the one there is
 * if another computer or tab made it meanwhile - named after the site, its URL the site's root.
 */
export async function createWebsite(url: string, space: string): Promise<{ id: string; site: string }> {
	const site = siteOf(url);
	if (!site) throw new Error("Only a website (an http or https page) gets a Website object.");
	if (!(await ownedSpaces()).some((s) => s.id === space)) throw new Error("That space isn't one of yours.");
	const found = websiteFor(await queryAll({ type: WEBSITE_TYPE }), site);
	if (found) return { id: found.id, site };
	await ensureWebsiteType(space);
	const fields = { channel: sv(space), url: sv(`${new URL(url).protocol}//${new URL(url).host}`), iconEmoji: sv("🌐") };
	// A fixed id, so two computers opening the same site at once make one; a deleted one is made anew.
	const id = `website-${site}-${space}`;
	if (await createDefault(site, WEBSITE_TYPE, fields, id)) return { id, site };
	return { id: (await createObject(site, WEBSITE_TYPE, fields)).id, site };
}
