/**
 * Website objects: one per site (`matcherino.com`, whatever page of it) per
 * space, the place that site's notes, chat and agents live in that space.
 * Roostr Ext's "Chat about this site" first asks the person which space
 * ("website": the spaces, the space of their login for that site first, each
 * with the site's Website object there when it has one), then opens the
 * chosen space's Website object - made there when there is none
 * ("website_open") - in the app's chat. pass-browser.ts answers the panel over
 * the extension's link; remote.ts answers a panel on a computer without
 * Roostr over the relay. The Website type is made in a space the first time
 * one is.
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

/** The Website object for `site` in `space` among `rows`: the one most recently changed when there are several. */
export function websiteIn(rows: QueryRow[], site: string, space: string): QueryRow | null {
	const matching = rows.filter((r) => r.typeKey === WEBSITE_TYPE && str(r.fields, "channel") === space && siteOf(str(r.fields, "url")) === site);
	return matching.sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
}

/** The space a site's chat is offered in first: that of the person's login (Credential) for the site, else "". */
export function suggestedSpace(credentials: QueryRow[], site: string): string {
	for (const c of credentials) {
		const hosts = [str(c.fields, "login_url"), str(c.fields, "session_host")].map((h) => siteOf(h.includes("://") ? h : `https://${h}`));
		if (hosts.some((h) => h && (h === site || site.endsWith(`.${h}`) || h.endsWith(`.${site}`)))) return str(c.fields, "channel");
	}
	return "";
}

/** A space the site's chat can be in, with the site's Website object there ("" while it has none). */
export interface WebsiteSpace {
	id: string;
	name: string;
	/** The space's icon as Roostr keeps it: an emoji, or a picture (a data: or https: address); "" for none. */
	icon: string;
	website: string;
}

/** The panel's "website" answer: the page's site ("" for a page that isn't a website), the spaces its chat can be in, and the suggested one. */
export interface WebsiteSpaces {
	site: string;
	spaces: WebsiteSpace[];
	suggested: string;
}

/** The panel's "website_open" answer: the site's Website object in the space asked for. */
export interface OpenedWebsite {
	id: string;
	site: string;
	space: string;
}

/** The spaces offered for `site`, in Roostr's own order with `suggested` first, each with the site's Website object in it. */
export function spacesFor(site: string, spaces: Array<{ id: string; name: string; icon?: string }>, websites: QueryRow[], suggested: string): WebsiteSpace[] {
	const offered = spaces.map(({ id, name, icon }) => ({ id, name, icon: icon ?? "", website: websiteIn(websites, site, id)?.id ?? "" }));
	return [...offered.filter((s) => s.id === suggested), ...offered.filter((s) => s.id !== suggested)];
}

/** "website": the spaces the page's site can be chatted about in. `site` "" (a chrome:// page, a new tab): Roostr opens as it is. */
export async function websiteSpaces(url: string): Promise<WebsiteSpaces> {
	const site = siteOf(url);
	if (!site) return { site: "", spaces: [], suggested: "" };
	const [spaces, websites, credentials] = await Promise.all([ownedSpaces(), queryAll({ type: WEBSITE_TYPE }), queryAll({ type: "credential" })]);
	const suggested = suggestedSpace(credentials, site);
	return { site, spaces: spacesFor(site, spaces, websites, suggested), suggested };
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
				description: sv("One site you use (its address in URL): its notes, chat and agents in this space. Roostr Ext's \"Chat about this site\" opens its chat."),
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
 * "website_open": the site's Website object in `space` - the one there is (another computer or tab
 * may have made it meanwhile), else one made there, named after the site, its URL the site's root.
 * Another space's Website object for the site is that space's, never this one's.
 */
export async function openWebsite(url: string, space: string): Promise<OpenedWebsite> {
	const site = siteOf(url);
	if (!site) throw new Error("Only a website (an http or https page) has a Website object.");
	if (!(await ownedSpaces()).some((s) => s.id === space)) throw new Error("That space isn't one of yours.");
	const found = websiteIn(await queryAll({ type: WEBSITE_TYPE }), site, space);
	if (found) return { id: found.id, site, space };
	await ensureWebsiteType(space);
	const fields = { channel: sv(space), url: sv(`${new URL(url).protocol}//${new URL(url).host}`), iconEmoji: sv("🌐") };
	// A fixed id, so two computers opening the same site in the same space at once make one; a deleted one is made anew.
	const id = `website-${site}-${space}`;
	if (await createDefault(site, WEBSITE_TYPE, fields, id)) return { id, site, space };
	return { id: (await createObject(site, WEBSITE_TYPE, fields)).id, site, space };
}

/** The panel's own requests, from the extension's link (pass-browser.ts) or the relay (remote.ts): "website" and "website_open". */
export function websiteRequest(method: string, params: Record<string, unknown>): Promise<WebsiteSpaces | OpenedWebsite> {
	const url = typeof params["url"] === "string" ? params["url"] : "";
	if (method === "website") return websiteSpaces(url);
	if (method === "website_open") return openWebsite(url, typeof params["space"] === "string" ? params["space"] : "");
	return Promise.reject(new Error(`unknown request "${method}"`));
}
