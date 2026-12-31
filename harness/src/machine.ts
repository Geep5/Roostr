/**
 * Which machine serves what - this machine's view of the rule in
 * `docs/object-serving.md`.
 *
 * Responsibility is a function of stored state that every machine evaluates
 * identically: an object is served by its `served_by` pin, else by the pin
 * of the first agent on its guest list (`agent`) that has one, unless its
 * Skills name catalog software that machine does not have working - then
 * the lowest machine id that does. Nothing pinned and no machine skill: nobody.
 * The engine owns the rule (`core/serving.odin`); the daemon evaluates it
 * over the local replica (`POST /api/serving`) and this module only caches
 * the answers and asks "is it me?".
 *
 * A machine always serves its own `machine` object, so a human can address
 * any machine through that object's discussion.
 *
 * Nothing here is liveness. The machine object carries `machine_id`, `name`
 * (hostname) and `autostart` (started by the OS service, `bun run service`)
 * - durable facts, each written only when it changes, so restarts are free.
 * What the machine can DO is no longer a field here: it is the capability
 * objects (type `capability`, capabilities.ts) that name it as `served_by`
 * with status `active`.
 */

import { execSync } from "node:child_process";
import { hostname, platform } from "node:os";
import { bv, createObject, flag, iv, lv, markSystem, queryAll, servingFor, setField, str, sv, type QueryRow, type Serving, type ValueJSON } from "./api";
import { machineId } from "./roster";
import { agentSubject } from "./conv";

/**
 * The computer's stable display name: the human-chosen ComputerName on
 * macOS, the hostname elsewhere. `os.hostname()` on a Mac is the mDNS
 * name, which grows a -842/-874 suffix every time the router reassigns it -
 * the machine object looked "newly renamed" on every boot.
 */
function stableHostName(): string {
	if (platform() === "darwin") {
		try {
			return execSync("scutil --get ComputerName", { encoding: "utf8" }).trim() || hostname();
		} catch {
			return hostname();
		}
	}
	return hostname();
}

export const MACHINE_TYPE = "machine";
/** "Keep every file": this computer holds every File's bytes (keep-files.ts). */
export const KEEP_ALL_KEY = "keep_all_files";
/** "Starts automatically": the OS service runs Roostr here (service.ts), so it comes back after a crash or a reboot. */
export const AUTOSTART_KEY = "autostart";
/** "Main computer": the one a browser without Roostr runs on (roostr.space's remote mode, remote.ts `here`). */
export const MAIN_KEY = "main_computer";

/** Started by the OS service: the supervisor's unit sets ROOSTR_SERVICE, and every program it runs inherits it. */
const startsAutomatically = (): boolean => !!process.env.ROOSTR_SERVICE;

/** A Computer's own checkboxes: `readOnly` ones are facts the computer writes about itself. */
const COMPUTER_PROPERTIES = [
	{ key: KEEP_ALL_KEY, name: "Keep every file", iconEmoji: "🗄️", readOnly: false },
	{ key: AUTOSTART_KEY, name: "Starts automatically", iconEmoji: "🔁", readOnly: true },
	{ key: MAIN_KEY, name: "Main computer", iconEmoji: "⭐", readOnly: false },
];

/** The Computer checkboxes, seeded once in every space that holds a Computer object (like the credential properties). */
export async function seedComputerProperties(): Promise<number> {
	const spaces = new Set((await queryAll({ type: MACHINE_TYPE })).map((m) => str(m.fields, "channel")).filter(Boolean));
	const relations = await queryAll({ type: "relation" });
	let made = 0;
	for (const prop of COMPUTER_PROPERTIES) {
		const mine = relations.filter((r) => str(r.fields, "key") === prop.key && spaces.has(str(r.fields, "channel")));
		for (const r of mine) await markSystem(r);
		const seeded = new Set(mine.map((r) => str(r.fields, "channel")));
		for (const space of spaces) {
			if (seeded.has(space)) continue;
			await createObject(prop.name, "relation", {
				channel: sv(space),
				key: sv(prop.key),
				name: sv(prop.name),
				format: sv("checkbox"),
				iconEmoji: sv(prop.iconEmoji),
				hidden: bv(false),
				readOnly: bv(prop.readOnly),
				maxCount: iv(0),
				options: lv([]),
				bundled: bv(false),
				system: bv(true),
			});
			made += 1;
		}
	}
	return made;
}

const TTL_MS = 20_000;

export interface MachineRow {
	objectId: string;
	machineId: string;
	name: string;
}

let rosterCache: { at: number; rows: MachineRow[] } | null = null;
const servingCache = new Map<string, { at: number; serving: Serving }>();

/** Forget cached answers; called on any commit that can move responsibility. */
export function invalidateServing(): void {
	rosterCache = null;
	servingCache.clear();
}

/** Every machine object in the store (cached). */
export async function machines(): Promise<MachineRow[]> {
	if (rosterCache && Date.now() - rosterCache.at < TTL_MS) return rosterCache.rows;
	const rows = (await queryAll({ type: MACHINE_TYPE })).map((m) => {
		const id = str(m.fields, "machine_id");
		return { objectId: m.id, machineId: id, name: str(m.fields, "name") || id.slice(0, 8) };
	});
	rosterCache = { at: Date.now(), rows };
	return rows;
}

/** Warm the cache for many objects in one round trip. */
export async function primeServing(objectIds: string[]): Promise<void> {
	const now = Date.now();
	const missing = objectIds.filter((id) => {
		const hit = servingCache.get(id);
		return !hit || now - hit.at >= TTL_MS;
	});
	if (missing.length === 0) return;
	const at = Date.now();
	for (const [id, serving] of Object.entries(await servingFor(missing))) servingCache.set(id, { at, serving });
}

/** The engine's resolution for one object. */
export async function serverOf(objectId: string): Promise<Serving> {
	await primeServing([objectId]);
	return servingCache.get(objectId)?.serving ?? { machineId: "", reason: "unserved", skills: [], candidates: [] };
}

/**
 * Does this machine act for the object? Its own machine object: always;
 * another machine's: never. Otherwise the resolver decides; an unserved
 * object is nobody's.
 */
export async function servesHere(objectId: string): Promise<boolean> {
	if (!objectId) return true;
	const me = await machineId();
	const own = (await machines()).find((m) => m.objectId === objectId);
	if (own) return own.machineId === me;
	return (await serverOf(objectId)).machineId === me;
}

/** An agent's own page is served where the agent is pinned (`served_by`). */
export function agentServedHere(agent: { id: string; fields: Record<string, ValueJSON> }): Promise<boolean> {
	return servesHere(agentSubject(agent));
}

/**
 * The machine that runs an agent on an object ("" = none): the agent's own
 * computer (`served_by`), whatever object it is working on - models, logins
 * and skills travel as objects, so the object's placement has no say. An
 * agent with no pin runs nowhere. One exception: an object that IS a
 * computer or a capability on one (`self`) is physical, so work on it
 * happens on that computer.
 */
export function agentRunsOn(serving: Serving, agentPin: string): string {
	if (!agentPin) return "";
	return serving.reason === "self" ? serving.machineId : agentPin;
}

/** This computer's own Computer object, once registered. */
export async function ownMachine(): Promise<QueryRow | undefined> {
	const id = await machineId();
	return (await queryAll({ type: MACHINE_TYPE })).find((m) => str(m.fields, "machine_id") === id);
}

/**
 * Register this machine: create its object on first call, keep `name` at
 * the hostname and `autostart` at how this harness was started.
 * Capabilities no longer ride on the machine object - the capability
 * objects that name it as `served_by` carry them.
 */
export async function publishMachine(): Promise<void> {
	const id = await machineId();
	const host = stableHostName();
	const autostart = startsAutomatically();
	try {
		const mine = await ownMachine();
		if (!mine) {
			await createObject(host, MACHINE_TYPE, { machine_id: sv(id), ...(autostart ? { [AUTOSTART_KEY]: bv(true) } : {}) });
			console.log(`[harness] registered this machine as "${host}"`);
			invalidateServing();
			return;
		}
		// Rename only a transient (mDNS) or empty name - never a custom one.
		const current = str(mine.fields, "name");
		if (current !== host && (current === "" || current === hostname())) {
			await setField(mine.id, "name", sv(host));
			invalidateServing();
		}
		if (flag(mine.fields, AUTOSTART_KEY) !== autostart) await setField(mine.id, AUTOSTART_KEY, bv(autostart));
	} catch (err) {
		// Registration is what OTHER machines resolve against, never a
		// precondition for serving here: a daemon that is not up yet must not
		// stop the harness.
		console.error("[harness] could not register this machine:", err instanceof Error ? err.message : err);
	}
}
