/**
 * The three understandings an object agent is born with:
 *
 *   1. the SPACE  — a census: types (with definitions), saved views, agents
 *   2. the TYPE   — its def, its properties' definitions, which views watch it
 *   3. CONNECTIONS — typed edges in/out, memberships, matching views
 *
 * All built from the same query engine the UI uses. Reads are free; the
 * primer tells agents to query before they ever consider waking a peer.
 */

import { API, apiFetch, fetchObject, guestAgents, query, queryAll, str, type ObjectJSON, type QueryRow, type ValueJSON } from "./api";
import { roleOf, type Role } from "./property-roles";
import { withZone } from "./zone";

// ── space filter (objects with no stamp belong to the default space) ──

let defaultSpaceCache: string | null = null;
export async function defaultSpaceId(): Promise<string> {
	if (defaultSpaceCache !== null) return defaultSpaceCache;
	const res = await apiFetch(`${API}/api/channels`);
	const chans = (await res.json()) as Array<{ id: string }>;
	defaultSpaceCache = chans[0]?.id ?? "";
	return defaultSpaceCache;
}

export async function spaceFilterFor(spaceId: string): Promise<Record<string, unknown>> {
	const dflt = await defaultSpaceId();
	const own = spaceId || dflt;
	return own === dflt
		? { key: "channel", condition: "in", value: [own, ""] }
		: { key: "channel", condition: "equal", value: own };
}

/** The object, unless it lives outside `spaceId` (then this throws): what every id-taking agent tool checks. */
export async function assertInSpace(obj: ObjectJSON, spaceId: string): Promise<ObjectJSON> {
	const dflt = await defaultSpaceId();
	if ((str(obj.fields, "channel") || dflt) !== (spaceId || dflt)) throw new Error(`object ${obj.id.slice(0, 8)} is outside this agent's space`);
	return obj;
}

async function queryTotal(body: Record<string, unknown>): Promise<number> {
	const res = await apiFetch(`${API}/api/query`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...withZone(body), limit: 1 }),
	});
	if (!res.ok) return 0;
	return ((await res.json()) as { total?: number }).total ?? 0;
}

// ── defs (space-scoped, definitions included) ─────────────────────

export interface RelDef {
	key: string;
	name: string;
	emoji: string;
	format: string;
	definition: string;
	/** Computed by the store (created/modified dates): nobody writes it. */
	readOnly: boolean;
	/** The Properties pane section it shows under (its `role`, else its key's built-in place). */
	role: Role;
}

export async function relationDefs(spaceId: string): Promise<Map<string, RelDef>> {
	const sf = await spaceFilterFor(spaceId);
	const rows = await queryAll({ type: "relation", filters: [sf] });
	const out = new Map<string, RelDef>();
	for (const r of rows) {
		const key = str(r.fields, "key");
		if (!key) continue;
		out.set(key, {
			key,
			name: str(r.fields, "name") || key,
			emoji: str(r.fields, "iconEmoji"),
			format: str(r.fields, "format") || "shorttext",
			definition: str(r.fields, "description"),
			readOnly: r.fields["readOnly"]?.boolValue === true,
			role: roleOf(r.fields),
		});
	}
	return out;
}

export interface TypeDef {
	id: string;
	key: string;
	name: string;
	emoji: string;
}

export async function typeDefs(spaceId: string): Promise<Map<string, TypeDef>> {
	const sf = await spaceFilterFor(spaceId);
	const rows = await queryAll({ type: "type", filters: [sf] });
	const out = new Map<string, TypeDef>();
	for (const r of rows) {
		const key = str(r.fields, "key");
		if (!key) continue;
		out.set(key, {
			id: r.id,
			key,
			name: str(r.fields, "name") || key,
			emoji: str(r.fields, "iconEmoji"),
		});
	}
	return out;
}

// ── saved-view filter conversion (port of the app's engineFiltersOf) ──
//
// The daemon applies stored viewFilters naively (a value-less checkbox
// filter matches everything), so saved queries are run with the same
// client-side conversion the UI uses — one truth, not two.

function strItems(v: ValueJSON | undefined): string[] {
	return (v?.valuesValue?.items ?? []).map((i) => i.stringValue).filter((s): s is string => typeof s === "string");
}

/** Quick options that say nothing without a number of days or a date. */
const COUNTED = new Set(["exactDate", "numberOfDaysAgo", "numberOfDaysNow"]);

/** One stored rule, or a group of them (`operator` and `nested`), as the engine takes it; null while it has no value yet. */
function convertRule(e: Record<string, ValueJSON>, rels: Map<string, RelDef>): Record<string, unknown> | null {
	const operator = e["operator"]?.stringValue;
	if (operator || e["nested"]) {
		const nested = convertRules(e["nested"], rels);
		return nested.length ? { operator: operator === "or" ? "or" : "and", nested } : null;
	}
	const key = e["key"]?.stringValue ?? "";
	if (!key) return null;
	const condition = e["condition"]?.stringValue ?? "equal";
	if (condition === "empty" || condition === "notEmpty" || condition === "exists") return { key, condition };
	const values = strItems(e["value"]);
	const dated = key === "createdAt" || key === "updatedAt";
	const format = dated ? "number" : (rels.get(key)?.format ?? "shorttext");
	// A date compared with a range of days ("lastWeek"), or one its value counts or names; "within" a bare date is its day.
	const quickOption = e["quickOption"]?.stringValue || ((dated || format === "date") && condition === "in" ? "exactDate" : "");
	const number = values[0]?.trim() ? Number(values[0]) : undefined;
	if (quickOption && !COUNTED.has(quickOption)) return { key, condition, quickOption };
	let value: unknown;
	if (quickOption) value = number;
	else if (format === "checkbox") value = true;
	else if (condition === "in" || condition === "notIn" || condition === "allIn" || condition === "exactIn") value = values.some(Boolean) ? values : undefined;
	else if (format === "number" || format === "date") value = number;
	else value = values[0] || undefined;
	if (value === undefined || Number.isNaN(value)) return null;
	return quickOption ? { key, condition, quickOption, value } : { key, condition, value };
}

function convertRules(rules: ValueJSON | undefined, rels: Map<string, RelDef>): Array<Record<string, unknown>> {
	return (rules?.valuesValue?.items ?? []).flatMap((item) => {
		const rule = item.mapValue ? convertRule(item.mapValue.entries, rels) : null;
		return rule ? [rule] : [];
	});
}

export function convertViewFilters(obj: ObjectJSON, rels: Map<string, RelDef>): Array<Record<string, unknown>> {
	return convertRules(obj.fields["viewFilters"], rels);
}

/** The body that runs a saved view exactly as the UI would; a type runs as everything of that type (its page's set). */
export async function savedViewBody(view: ObjectJSON, spaceId: string, rels: Map<string, RelDef>): Promise<Record<string, unknown> | null> {
	const sf = await spaceFilterFor(spaceId);
	if (view.typeKey === "type") {
		const key = str(view.fields, "key");
		return key ? { type: key, filters: [...convertViewFilters(view, rels), sf] } : null;
	}
	if (view.typeKey === "collection") {
		const members = strItems(view.fields["collectionIds"]);
		if (members.length === 0) return null;
		return { filters: [{ key: "id", condition: "in", value: members }, ...convertViewFilters(view, rels), sf] };
	}
	return { setId: view.id, filters: [...convertViewFilters(view, rels), sf] };
}

/** Fields that are bookkeeping, never a row's property for an agent. */
const ROW_SKIP = new Set(["name", "channel", "iconEmoji", "iconImage", "cover", "cover_y", "repeat", "run_now", "run_active", "featuredRelations", "pin_order", "pin_collapsed", "system", "bundled"]);

/** The view's columns as the person set them up (its table's `viewRelations`), Name aside; none when it has never been set. */
function viewColumns(view: ObjectJSON): string[] {
	return (view.fields["viewRelations"]?.valuesValue?.items ?? [])
		.map((i) => i.stringValue ?? i.mapValue?.entries?.["key"]?.stringValue ?? "")
		.filter((k) => k && k !== "name");
}

/**
 * Each row's properties as an agent reads them, by property name: the
 * view's own columns (what the person looks at), or - a view with none set -
 * every property the object has. Links read as the names of what they point
 * at, dates as YYYY-MM-DD; empty values are left out.
 */
export async function viewRowProps(view: ObjectJSON, rows: QueryRow[], rels: Map<string, RelDef>): Promise<Array<Record<string, string>>> {
	const columns = viewColumns(view);
	const keysOf = (r: QueryRow): string[] =>
		columns.length > 0 ? columns : Object.keys(r.fields).filter((k) => !ROW_SKIP.has(k) && !SYSTEM_FIELDS.has(k) && rels.has(k) && !rels.get(k)?.readOnly);
	// Link targets, named in one query.
	const ids = new Set<string>();
	const collect = (v: ValueJSON | undefined, format: string) => {
		if (!v) return;
		if (v.linkValue?.targetId) ids.add(v.linkValue.targetId);
		else if (v.stringValue && format === "object") ids.add(v.stringValue);
		for (const item of v.valuesValue?.items ?? []) collect(item, format);
	};
	for (const r of rows) for (const k of keysOf(r)) collect(r.fields[k], rels.get(k)?.format ?? "");
	const names = new Map<string, string>();
	if (ids.size > 0) for (const t of await queryAll({ filters: [{ key: "id", condition: "in", value: [...ids] }] })) names.set(t.id, t.name ?? str(t.fields, "name") ?? t.id);
	// Dates are stored as local midnights: read them on this computer's clock.
	const day = (ms: number) => {
		const d = new Date(ms);
		return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
	};
	const show = (v: ValueJSON | undefined, format: string): string => {
		if (!v) return "";
		if (v.linkValue?.targetId) return names.get(v.linkValue.targetId) ?? v.linkValue.targetId;
		if (v.valuesValue) return v.valuesValue.items.map((i) => show(i, format)).filter(Boolean).join(", ");
		if (v.stringValue !== undefined) return format === "object" ? (names.get(v.stringValue) ?? v.stringValue) : v.stringValue;
		if (v.intValue !== undefined) return format === "date" ? day(v.intValue) : String(v.intValue);
		if (v.floatValue !== undefined) return String(v.floatValue);
		if (v.boolValue !== undefined) return v.boolValue ? "yes" : "no";
		if (v.mapValue) return JSON.stringify(Object.fromEntries(Object.entries(v.mapValue.entries ?? {}).map(([k, x]) => [k, show(x, "")])));
		return "";
	};
	return rows.map((r) => {
		const out: Record<string, string> = {};
		for (const k of keysOf(r)) {
			const rel = rels.get(k);
			const text =
				k === "type" ? r.typeKey : k === "updatedAt" || k === "modifiedDate" ? day(r.updatedAt) : k === "createdAt" || k === "createdDate" ? day(r.createdAt) : show(r.fields[k], rel?.format ?? "");
			if (text) out[rel?.name ?? k] = text.length > 300 ? `${text.slice(0, 300)}…` : text;
		}
		return out;
	});
}

/** The properties filter rules are about, those in groups too. */
function filterKeys(rules: ValueJSON | undefined): string[] {
	return (rules?.valuesValue?.items ?? []).flatMap((i) => {
		const e = i.mapValue?.entries;
		return e?.["nested"] ? filterKeys(e["nested"]) : [e?.["key"]?.stringValue ?? ""].filter(Boolean);
	});
}

function viewSummary(v: QueryRow | ObjectJSON): string {
	const sources = strItems(v.fields["setOf"]);
	const filters = filterKeys(v.fields["viewFilters"]);
	const kind = v.typeKey === "collection" ? "collection" : `query of ${sources.join("+") || "anything"}`;
	return filters.length ? `${kind}, filtered on ${filters.join(", ")}` : kind;
}

// ── 1. the space census ───────────────────────────────────────────

export async function buildSpaceMap(spaceId: string): Promise<string> {
	const sf = await spaceFilterFor(spaceId);
	const [types, views, collections, agents] = await Promise.all([
		typeDefs(spaceId),
		queryAll({ type: "query", filters: [sf] }),
		queryAll({ type: "collection", filters: [sf] }),
		queryAll({ type: "agent", filters: [sf] }),
	]);
	const lines: string[] = [];

	const typeLines: string[] = [];
	for (const t of types.values()) {
		const total = await queryTotal({ type: t.key, filters: [sf] });
		if (total === 0) continue;
		typeLines.push(`${t.emoji ? t.emoji + " " : ""}${t.name} ×${total}`);
	}
	lines.push(`Types here: ${typeLines.join(" · ") || "(none)"}`);

	const viewLines = [...views, ...collections].map((v) => `${str(v.fields, "name") || "Untitled"} (${viewSummary(v)})`);
	if (viewLines.length) lines.push(`Saved views — the human's own groupings; query_run any of them:\n  ${viewLines.join("\n  ")}`);

	// Objects that name an agent: "agent of X" lines, one per agent.
	const objectsOf = new Map<string, string[]>();
	const rows = await queryAll({ filters: [sf, { key: "agent", condition: "notEmpty" }] });
	for (const r of rows) {
		for (const aid of guestAgents(r.fields)) {
			const list = objectsOf.get(aid) ?? [];
			list.push(str(r.fields, "name") || r.id.slice(0, 8));
			objectsOf.set(aid, list);
		}
	}
	const agentLines: string[] = [];
	for (const a of agents) {
		if (str(a.fields, "spawn_parent")) continue;
		const named = objectsOf.get(a.id);
		if (named?.length) {
			agentLines.push(`${str(a.fields, "name")} — agent of ${named.map((n) => `"${n}"`).join(", ")}`);
		} else {
			agentLines.push(`${str(a.fields, "name")} — not a guest on any object yet`);
		}
	}
	if (agentLines.length) lines.push(`Agents alive in this space:\n  ${agentLines.join("\n  ")}`);
	return lines.join("\n");
}

// ── 2. the type understanding ─────────────────────────────────────

export async function buildTypeContext(obj: ObjectJSON, spaceId: string): Promise<string> {
	const [types, rels, sf] = await Promise.all([typeDefs(spaceId), relationDefs(spaceId), spaceFilterFor(spaceId)]);
	const t = types.get(obj.typeKey);
	const lines: string[] = [];
	const label = t ? `${t.emoji ? t.emoji + " " : ""}${t.name}` : obj.typeKey;
	const siblings = await queryTotal({ type: obj.typeKey, filters: [sf] });
	lines.push(`You are a ${label} (${siblings} of these exist here).`);

	// Property meanings for the fields this object actually carries.
	const propLines: string[] = [];
	for (const key of Object.keys(obj.fields)) {
		const r = rels.get(key);
		if (!r || !r.definition) continue;
		propLines.push(`${r.emoji ? r.emoji + " " : ""}${r.name}: "${r.definition}"`);
	}
	if (propLines.length) lines.push(`Property meanings:\n  ${propLines.join("\n  ")}`);

	// Which saved views watch this type.
	const views = await queryAll({ type: "query", filters: [sf] });
	const watching = views.filter((v) => strItems(v.fields["setOf"]).includes(obj.typeKey)).map((v) => str(v.fields, "name") || "Untitled");
	if (watching.length) lines.push(`Saved views watching this type: ${watching.join(", ")}`);
	return lines.join("\n");
}

// ── 3. connections ────────────────────────────────────────────────

const SYSTEM_FIELDS = new Set([
	"channel", "collectionIds", "viewFilters", "viewSorts", "viewRelations", "pinnedIds", "setOf", "featuredRelations",
	// How a view looks (the website's roostr-core views.rs).
	"viewEndKey", "viewCover", "viewCoverFit", "viewCardSize", "viewListSize", "viewHideIcon", "viewWrap", "viewGroupColors", "viewPageLimit", "viewDefaultType", "viewDefaultTemplate",
]);

/** The list of an object's further views; a property a person named "Views" has the same key. */
const isViewList = (key: string, v: ValueJSON) => key === "views" && !!v.valuesValue?.items.some((i) => i.mapValue);

export async function buildNeighborhood(objectId: string, spaceId: string): Promise<string> {
	const [obj, rels, sf] = await Promise.all([fetchObject(objectId), relationDefs(spaceId), spaceFilterFor(spaceId)]);
	const rows = await queryAll({ filters: [sf] });
	const names = new Map<string, { name: string; type: string }>();
	for (const r of rows) names.set(r.id, { name: r.name ?? str(r.fields, "name") ?? r.id.slice(0, 8), type: r.typeKey });

	// Neighbors that name an agent: askable minds.
	const hasAgent = new Set<string>();
	for (const r of rows) if (guestAgents(r.fields).length) hasAgent.add(r.id);
	const tag = (id: string): string => {
		const n = names.get(id);
		const agent = hasAgent.has(id) ? ", has agent" : "";
		return n ? `"${n.name}" (${n.type}${agent})` : id.slice(0, 8);
	};
	const relLabel = (key: string): string => {
		const r = rels.get(key);
		return r ? `${r.emoji ? r.emoji + " " : ""}${r.name}` : key;
	};

	const lines: string[] = [];
	// Outbound: this object's own link fields.
	// Sorted throughout: field keys AND query rows both arrive in an order the
	// daemon does not promise (see buildObjectSummary), and this text feeds the
	// prompt's content hash.
	const byKey = (fields: Record<string, unknown>) => Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	for (const [key, v] of byKey(obj.fields) as Array<[string, ValueJSON]>) {
		if (SYSTEM_FIELDS.has(key)) continue;
		const targets: string[] = [];
		if (v.linkValue?.targetId) targets.push(v.linkValue.targetId);
		for (const item of v.valuesValue?.items ?? []) if (item.linkValue?.targetId) targets.push(item.linkValue.targetId);
		for (const t of targets) lines.push(`${relLabel(key)} → ${tag(t)}`);
	}
	// Inbound: everything in the space that points here.
	for (const r of [...rows].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
		if (r.id === objectId) continue;
		for (const [key, v] of byKey(r.fields) as Array<[string, ValueJSON]>) {
			if (key === "channel") continue;
			if (key === "collectionIds") {
				if (strItems(v).includes(objectId)) lines.push(`in collection: ${tag(r.id)}`);
				continue;
			}
			const hit =
				v.linkValue?.targetId === objectId || (v.valuesValue?.items ?? []).some((i) => i.linkValue?.targetId === objectId);
			if (hit) lines.push(`← ${relLabel(key)} of ${tag(r.id)}`);
		}
	}
	// Saved views this object currently matches.
	const views = await queryAll({ type: "query", filters: [sf] });
	for (const v of views) {
		const view = await fetchObject(v.id).catch(() => null);
		if (!view) continue;
		const body = await savedViewBody(view, spaceId, rels);
		if (!body) continue;
		const withId = { ...body, filters: [...(body.filters as Array<Record<string, unknown>>), { key: "id", condition: "equal", value: objectId }] };
		if ((await queryTotal(withId)) > 0) lines.push(`matched by view: "${str(v.fields, "name") || "Untitled"}"`);
	}
	return lines.length ? lines.join("\n") : "(no connections yet)";
}

// ── field summary for the conversation's object itself ────────────

export async function buildObjectSummary(obj: ObjectJSON, spaceId: string): Promise<string> {
	const rels = await relationDefs(spaceId);
	const lines: string[] = [`"${str(obj.fields, "name") || "Untitled"}" (${obj.typeKey}) — id ${obj.id}`];
	// Sorted, not as-received: the daemon serialises fields into a map, so key
	// order is randomised per daemon process and reshuffles whenever its state
	// map rehashes. Rendering that order made this text - and therefore the
	// published prompt's content hash - flip between identical prompts, and
	// each flip was two permanent commits on the agent object.
	for (const [key, v] of Object.entries(obj.fields).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
		if (SYSTEM_FIELDS.has(key) || isViewList(key, v) || key === "name" || key === "iconEmoji") continue;
		const r = rels.get(key);
		let val = "";
		if (v.stringValue !== undefined) val = v.stringValue;
		else if (v.boolValue !== undefined) val = v.boolValue ? "yes" : "no";
		else if (v.intValue !== undefined) val = new Date(v.intValue).getFullYear() > 1990 ? new Date(v.intValue).toISOString().slice(0, 10) : String(v.intValue);
		else if (v.floatValue !== undefined) val = String(v.floatValue);
		else if (v.valuesValue) {
			const texts = strItems(v);
			val = texts.length ? texts.join(", ") : `${(v.valuesValue.items ?? []).length} link(s)`;
		}
		if (!val) continue;
		lines.push(`${r ? `${r.emoji ? r.emoji + " " : ""}${r.name}` : key}: ${val.slice(0, 120)}`);
	}
	return lines.join("\n");
}

// ── object-context assembly, memoized per turn window ─────────────

export interface ObjectContext {
	object: string;
	type: string;
	connections: string;
	space: string;
}

const memo = new Map<string, { at: number; ctx: ObjectContext }>();
const MEMO_TTL = 30_000;

export async function objectContext(objectId: string, spaceId: string): Promise<ObjectContext> {
	const hit = memo.get(objectId);
	if (hit && Date.now() - hit.at < MEMO_TTL) return hit.ctx;
	const obj = await fetchObject(objectId);
	const [object, type, connections, space] = await Promise.all([
		buildObjectSummary(obj, spaceId),
		buildTypeContext(obj, spaceId),
		buildNeighborhood(objectId, spaceId),
		buildSpaceMap(spaceId),
	]);
	const ctx = { object, type, connections, space };
	memo.set(objectId, { at: Date.now(), ctx });
	return ctx;
}
