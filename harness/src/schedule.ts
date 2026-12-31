/**
 * The clock for recurring objects.
 *
 * The engine owns the rule and the occurrence math (`repeat` field:
 * `next` is the current occurrence, `fired_for` marks it as fired). This
 * module only decides WHEN to look and WHO gets told: one armed timer for
 * the earliest unfired `next` among recurring objects this machine serves
 * (per object, resolved by the engine - `docs/object-serving.md`; a job
 * that `requires` browserless fires on the machine that has it). Firing
 * is `occurrence_fire`, whose "already fired" / "stale occurrence"
 * refusals are the idempotency key - two machines that transiently
 * disagree, or a fire racing a re-arm, converge on exactly one dispatch
 * per occurrence.
 *
 * Dispatch: an object with an agent served here - the one its Repeat picked
 * (`assignee`), else the first it names (`agent`) - gets a Run (runs.ts):
 * the plan on its page, a framed scheduler message in its chat and one turn
 * of the agent answering that chat, then the receipt on its properties; the
 * run is also recorded onto the object with `run_record`. Anything else gets
 * a one-line reminder on its own discussion. Scheduler messages carry
 * `origin: "schedule"`, which keeps them out of the watermark path
 * (`pendingMessages`) - the turn is driven explicitly, never by ingestion.
 *
 * Check first: an object whose `check_first` links a Tool runs it before
 * anything else, without a model, given `{object_id}`. Nothing found (an
 * empty result) records the run as "nothing new" and completes the
 * occurrence - no turn, no message; a finding goes into the turn's frame
 * ahead of the instructions; a failing check is badged and the occurrence
 * completed, so the next one tries again.
 *
 * An occurrence only moves on when something completes it. Day-and-longer
 * repeats leave that to the run's instructions (or a person ticking Done);
 * minute/hour repeats are completed by the scheduler after each run, or
 * the first unfinished one would stop them for good.
 *
 * No state beyond the timer: a restart re-arms from the store, and missed
 * occurrences (sleep, downtime) fire on the next arm, each once.
 */

import { flagAgent } from "./agent-errors";
import { chatPost, deleteField, fetchObject, guestAgents, mutate, queryAll, setField, str, sv, wasDeleted, type ObjectJSON, type QueryRow, type ValueJSON } from "./api";
import { addConvBlock, humanRef, type ConvRef } from "./conv";
import { CREDENTIAL_BADGE, CREDENTIAL_MISSING_BADGE, issuesBadge, parseIssuesBadge, takeCredentialIssues } from "./credential-issues";
import { agentCredentialIds } from "./credential-objects";
import { machines, primeServing, servesHere } from "./machine";
import { machineId } from "./roster";
import { linkIds, runToolObject } from "./tool-objects";
import { localClock } from "./repeat";
import { isReaction } from "./reactions";
import { SCORE_WITH_KEY, scoreWithSkill } from "./jev";
import { runViewActions } from "./view-actions";
import { relationDefs, savedViewBody, viewRowProps } from "./spacemap";
import { closeRun, failInterruptedRuns, finishWaitingRuns, openOccurrence, openRun } from "./runs";

/** The object ids a check's result names: a list of `{id}` (or JSON text of one). */
export function foundIds(value: unknown): string[] {
	let v = value;
	if (typeof v === "string") {
		try { v = JSON.parse(v); } catch { return []; }
	}
	if (!Array.isArray(v)) return [];
	return v.flatMap((item) => (item && typeof item === "object" && "id" in item && typeof item.id === "string" ? [item.id] : []));
}

export interface ScheduleHost {
	/** The agent when this machine serves it; undefined otherwise. */
	served(agentId: string): Promise<{ agentId: string } | undefined>;
	/**
	 * One scheduler-started turn: the agent answering the Run's chat (runner.ts
	 * `answerRun`), serialized with its other turns. Resolves to the failure
	 * message ("" on success), the agent's final reply ("" when it ended
	 * without one) and the transcript it ran in (`convKey`).
	 */
	turn(agentId: string, runId: string, systemSuffix: string): Promise<{ error: string; reply: string; conversation: string }>;
}

/**
 * The scheduler's own words for a run. The object's Repeat instructions
 * win: it once said "report briefly in this chat" here, and agents did
 * that on top of a body that said to stop - announcing what they had just
 * done in every run.
 */
const TURN_SUFFIX =
	"This turn was started by the scheduler, not a person. Follow the object's Repeat instructions exactly - they decide what to post and when the run is done. If they say to stop, end with no reply. Call occurrence_complete only when they say the run is done; if something blocks the run, say what, once, and do not call it.";

/** How much of a check's finding goes into the frame. */
const FINDING_CAP = 8000;

/** How many of a query's or collection's objects its run lists, and in how many characters. */
const SET_LIST_CAP = 200;
const SET_LIST_CHARS = 16_000;

/**
 * What a query or collection holds now, as its run hands it to the agent:
 * a line per object (name, type, id), at most SET_LIST_CAP, with the total.
 * Run as the app runs the view (its filters, its space).
 */
export async function setListing(view: ObjectJSON): Promise<string> {
	const space = str(view.fields, "channel");
	const run = await savedViewBody(view, space, await relationDefs(space));
	const rows = run ? await queryAll(run) : [];
	const name = str(view.fields, "name") || "this view";
	if (rows.length === 0) return `"${name}" holds no objects right now.`;
	const shown = rows.slice(0, SET_LIST_CAP);
	const props = await viewRowProps(view, shown, await relationDefs(space));
	const lines: string[] = [];
	let chars = 0;
	for (const [i, r] of shown.entries()) {
		const ps = Object.entries(props[i] ?? {}).map(([k, v]) => `${k}: ${v}`);
		const line = `- ${str(r.fields, "name") || "(untitled)"} (${r.typeKey}, id ${r.id})${ps.length > 0 ? ` - ${ps.join("; ")}` : ""}`;
		if (chars + line.length > SET_LIST_CHARS) break;
		lines.push(line);
		chars += line.length + 1;
	}
	const more = rows.length > lines.length ? `\n… and ${rows.length - lines.length} more (query_run on ${view.id} lists them all)` : "";
	return `"${name}" holds ${rows.length} object${rows.length === 1 ? "" : "s"} right now, each with its properties:\n${lines.join("\n")}${more}`;
}

/** A check's result that means "nothing new": nothing, "", [] or {} - also as JSON text. */
export function isEmptyResult(value: unknown): boolean {
	if (value === null || value === undefined) return true;
	if (Array.isArray(value)) return value.length === 0;
	if (typeof value === "object") return Object.keys(value).length === 0;
	if (typeof value !== "string") return false;
	const text = value.trim();
	if (!text) return true;
	try {
		return isEmptyResult(JSON.parse(text));
	} catch {
		return false;
	}
}

/** A minute/hour repeat, or a quiet timer (`after`, run again the wait after the last message): the scheduler completes its occurrences itself. */
function subDaily(obj: ObjectJSON): boolean {
	const rule = obj.fields["repeat"]?.mapValue?.entries;
	const freq = rule?.["freq"]?.stringValue;
	return freq === "minute" || freq === "hour" || rule?.["after"]?.boolValue === true;
}

/** Complete the occurrence that fired, unless the run already did (an agent's occurrence_complete). */
async function completeOccurrence(d: Due): Promise<void> {
	const now = await fetchObject(d.id);
	if (now.fields["repeat"]?.mapValue?.entries?.["next"]?.intValue !== d.next) return;
	await mutate("occurrence_complete", { object_id: d.id, ...localClock() });
}

/**
 * What a run asks of its agent: the object's Repeat instructions - never its
 * page (a person's notes, an email, a task's write-up are the object, not
 * what each run should do). A run with none does not happen: NO_INSTRUCTIONS_BADGE.
 */
export const INSTRUCTIONS_KEY = "repeat_instructions";
/** How much of the instructions goes into the frame. */
const INSTRUCTIONS_CAP = 8000;
export const NO_INSTRUCTIONS_BADGE = "no Repeat instructions:";

/** Error badges a clean run clears: what a failed run, check, login or scoring wrote, or a run that never finished - never a human's or another writer's message. */
async function clearRunBadge(obj: ObjectJSON, alsoNoAgent: boolean): Promise<void> {
	const badge = str(obj.fields, "error");
	const automatic = ["run failed:", "check failed:", "scoring failed:", NO_INSTRUCTIONS_BADGE, STUCK_BADGE, UNSERVED_BADGE, CREDENTIAL_BADGE, CREDENTIAL_MISSING_BADGE];
	if (automatic.some((p) => badge.startsWith(p)) || (alsoNoAgent && badge.startsWith("recurring object has no agent"))) await deleteField(obj.id, "error");
}

/**
 * An agent finished cleanly working on this object (a run, or a person's
 * chat with it there): the object shows working again. Its automatic errors
 * go, and a run stuck open since before is closed, so the schedule moves on.
 */
export async function settleObject(objectId: string): Promise<void> {
	const obj = await fetchObject(objectId).catch(() => null);
	if (!obj) return;
	const rule = obj.fields["repeat"]?.mapValue?.entries;
	const stuck = str(obj.fields, "error").startsWith(STUCK_BADGE) && rule?.["next"]?.intValue !== undefined && rule["fired_for"]?.intValue === rule["next"].intValue;
	if (stuck) await mutate("occurrence_complete", { object_id: objectId, ...localClock() });
	await clearRunBadge(obj, false);
}

/** setTimeout's ceiling; longer waits re-arm when it elapses. */
const MAX_DELAY_MS = 2 ** 31 - 1;

/** A scheduled object's clock fields. */
interface Due {
	id: string;
	next: number;
	firedFor: number | undefined;
	/** Its Stuck has text: waiting on a person, so nothing fires and nothing is flagged. */
	waiting: boolean;
}

let host: ScheduleHost | null = null;
let turnEnded: (() => void) | undefined;
let timer: Timer | undefined;
let arming = false;
let armAgain = false;
let firing = false;
/** Bumped by resetScheduler: work started under an older scheduler leaves the new one alone. */
let generation = 0;

/** `repeat.next` / `repeat.fired_for`, or null when the object does not repeat. */
function dueOf(row: { id: string; fields: Record<string, ValueJSON> }): Due | null {
	const entries = row.fields["repeat"]?.mapValue?.entries;
	const next = entries?.["next"]?.intValue;
	if (next === undefined) return null;
	return { id: row.id, next, firedFor: entries?.["fired_for"]?.intValue, waiting: isWaiting(row.fields) };
}

/** Stuck: what the agent is waiting on a person for. While it has text the object's run is held. */
export const STUCK_KEY = "stuck";
const isWaiting = (fields: Record<string, ValueJSON>): boolean => str(fields, STUCK_KEY).trim() !== "";
/**
 * Objects this computer serves whose Stuck had text last time it looked,
 * with the newest chat message's time when it first saw that: a person's
 * message after it is the reply Stuck waits for.
 */
const waitingSeen = new Map<string, number>();

/** Agents (object ids) and the scheduler post in a chat; anyone else is a person. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The newest chat message (by a person only, with `byPerson`): its time and text. A reaction is not a message. */
function newestChat(obj: ObjectJSON, byPerson = false): { ts: number; text: string } {
	let newest = { ts: 0, text: "" };
	for (const b of obj.blocks) {
		const m = b.content.custom?.meta;
		if (b.content.custom?.contentType !== "chat" || !m || isReaction(m)) continue;
		const author = m.author ?? "";
		if (byPerson && (!author || author === "scheduler" || UUID.test(author))) continue;
		const ts = Number(m.ts ?? 0);
		if (ts > newest.ts) newest = { ts, text: m.text ?? "" };
	}
	return newest;
}

/** Objects whose Stuck a reply @-asking one of its agents cleared: that chat turn answers it, so no second run starts. */
const answeredByAsk = new Set<string>();

/** The reply @-asks one of the object's agents (by name), which starts that agent's own chat turn. */
async function asksAnAgent(obj: ObjectJSON, text: string): Promise<boolean> {
	for (const id of guestAgents(obj.fields)) {
		const name = str((await fetchObject(id).catch(() => null))?.fields ?? {}, "name");
		if (name && text.includes(`@${name}`)) return true;
	}
	return false;
}

/**
 * Stuck on an object this computer serves, on every change to it:
 * - a person replies in its chat after it got stuck: that answers it, so
 *   Stuck clears;
 * - Stuck goes from text to empty (that reply, or a person clearing it):
 *   the held run goes again now, the way Retry run does (`run_now`) - the
 *   open occurrence is retried, and finishing it moves the schedule on.
 *   When the reply @-asked one of the object's agents, that agent's chat
 *   turn is already answering it: no second run, and the open occurrence
 *   (if any) is finished here instead, so it never reads as unfinished.
 */
export async function handleStuckChange(obj: ObjectJSON): Promise<void> {
	if (!host || obj.deleted || !obj.fields["repeat"]) return;
	if (isWaiting(obj.fields)) {
		const since = waitingSeen.get(obj.id);
		if (since === undefined) {
			waitingSeen.set(obj.id, newestChat(obj).ts);
			return;
		}
		const reply = newestChat(obj, true);
		if (reply.ts <= since || !(await servesHere(obj.id))) return;
		if (await asksAnAgent(obj, reply.text)) answeredByAsk.add(obj.id);
		console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}) answered in chat: clearing Stuck`);
		await deleteField(obj.id, STUCK_KEY);
		return;
	}
	if (!waitingSeen.delete(obj.id) || !(await servesHere(obj.id))) return;
	// Cleared by the object's own run (its agent saw the reply arrive): that run carries on; no second one.
	if (running.has(obj.id)) {
		answeredByAsk.delete(obj.id);
		console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}) unstuck by its own run`);
		return;
	}
	if (answeredByAsk.delete(obj.id)) {
		const d = dueOf(obj);
		if (d && d.firedFor === d.next && !running.has(d.id)) await completeOccurrence(d);
		console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}) unstuck by a reply to its agent: no second run`);
		return;
	}
	console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}) unstuck: running it again`);
	await setField(obj.id, RUN_REQUEST_KEY, { mapValue: { entries: { at: { intValue: Date.now() } } } });
}

/** Every recurring object this machine serves, with its clock. */
async function recurringMine(): Promise<Due[]> {
	const rows: QueryRow[] = await queryAll({ filters: [{ key: "repeat", condition: "exists" }] });
	const dues = rows.map(dueOf).filter((d): d is Due => d !== null);
	await primeServing(dues.map((d) => d.id));
	const out: Due[] = [];
	for (const d of dues) if (await servesHere(d.id)) out.push(d);
	return out;
}

/** Wire the host and arm; `serve` calls this once after boot catch-up. */
export async function startScheduler(h: ScheduleHost): Promise<void> {
	host = h;
	const mine = await recurringMine().catch(() => [] as Due[]);
	// Nothing runs at boot: a Run left Running is one this computer was stopped in.
	await failInterruptedRuns(mine.map((d) => d.id), "interrupted: this computer stopped during the run - Retry run continues it while its occurrence is open").catch((err) => console.error("[schedule] interrupted runs:", err instanceof Error ? err.message : err));
	// Nor is a Running… mark left by a run this computer was killed in.
	for (const d of mine) {
		const obj = await fetchObject(d.id).catch(() => null);
		// A reply posted while this computer was off reads as already seen.
		if (d.waiting && obj) waitingSeen.set(d.id, newestChat(obj).ts);
		if (obj?.fields[RUN_ACTIVE_KEY]) await deleteField(d.id, RUN_ACTIVE_KEY).catch(() => {});
		// A minute/hour object's run cut off by the restart stays open and would stop it for good
		// (nothing flags one): finish it, so the next occurrence runs on time.
		if (obj && subDaily(obj) && d.firedFor === d.next && !d.waiting) await completeOccurrence(d).catch(() => {});
		// An occurrence completed while this computer was off: its Waiting Run is Done.
		if (obj) await settleRuns(obj).catch(() => {});
		// A Run now asked for while this computer was off.
		if (obj?.fields[RUN_REQUEST_KEY]) await handleRunRequest(obj);
	}
	await arm();
	// An occurrence that never finished stops its object for good: say so on its Error.
	// And a run a login blocked retries itself once that login is fixed.
	const checks = () => {
		void flagStuckRuns().catch((err) => console.error("[schedule] stuck-run check:", err instanceof Error ? err.message : err));
		void retryUnblockedRuns().catch((err) => console.error("[schedule] blocked-run check:", err instanceof Error ? err.message : err));
		void flagUnservedRepeats().catch((err) => console.error("[schedule] unserved check:", err instanceof Error ? err.message : err));
	};
	checks();
	stuckTimer ??= setInterval(checks, STUCK_CHECK_MS);
}

/** Blocked occurrences already retried by themselves (object:occurrence): one automatic retry each. */
const autoRetried = new Set<string>();

/**
 * A run a login blocked - its Error names a credential signed out, or a
 * service the agent had no credential for, or it is an open run whose last
 * message (quoted in its stuck Error) names one of its agent's logins - is
 * retried once that is fixed:
 * the named credential is active again and was reconnected since the run,
 * or the agent now lists an active credential for the service. It says so
 * in the object's chat ("↻ retried because …"), then asks for a run the
 * way Retry run does (`run_now`), so an open occurrence is retried and
 * finishing it moves the schedule on. Once per occurrence: a retry that is
 * blocked again waits for the next fix by a person or the next occurrence.
 */
let retryPass: Promise<number> | null = null;
/** One pass at a time: credential edits arrive in bursts, and two passes must not retry one run twice. */
export function retryUnblockedRuns(): Promise<number> {
	retryPass ??= retryBlocked().finally(() => (retryPass = null));
	return retryPass;
}

async function retryBlocked(): Promise<number> {
	if (!host) return 0;
	let started = 0;
	const me = await machineId();
	for (const d of await recurringMine()) {
		const key = `${d.id}:${d.next}`;
		if (running.has(d.id) || autoRetried.has(key)) continue;
		const obj = await fetchObject(d.id).catch(() => null);
		if (!obj || obj.deleted || obj.fields[RUN_REQUEST_KEY]) continue;
		const error = str(obj.fields, "error");
		const badged = parseIssuesBadge(error);
		// An open run whose agent said a login needs reconnecting itself ("Matcherino - Sharky needs
		// Reconnect") carries the stuck badge, its last message quoted: the logins it names count.
		const stuck = !badged && error.startsWith(STUCK_BADGE);
		if (!badged && !stuck) continue;
		const ranAt = obj.fields["repeat"]?.mapValue?.entries?.["last_run"]?.mapValue?.entries?.["at"]?.intValue ?? 0;
		const owner = await ownerOf(obj);
		const agent = owner ? await fetchObject(owner.agentId).catch(() => null) : null;
		if (!agent) continue;
		const active = (await Promise.all(agentCredentialIds(agent).map((id) => fetchObject(id).catch(() => null)))).filter(
			(c): c is ObjectJSON => !!c && !c.deleted && str(c.fields, "status") === "active",
		);
		const named = (c: ObjectJSON) => str(c.fields, "name");
		const blocked = badged ?? { signedOut: active.map(named).filter((name) => name && error.includes(name)), missing: [] };
		// Reconnected since the run: a login that stayed "active" yet hit a sign-in wall is not fixed by waiting.
		const reconnected = blocked.signedOut.map((name) => active.find((c) => named(c) === name && c.updatedAt > ranAt));
		const added = blocked.missing.map((service) => active.find((c) => str(c.fields, "service") === service));
		const fixed = [...reconnected, ...added];
		if (fixed.length === 0 || fixed.some((c) => !c)) continue;
		autoRetried.add(key);
		const why = [
			...reconnected.map((c) => `"${str(c!.fields, "name")}" was reconnected`),
			...added.map((c) => `"${str(c!.fields, "name")}" was added to ${str(agent.fields, "name") || "the agent"}`),
		].join(" and ");
		await postScheduled(humanRef(obj.id), `\u21bb Retried "${str(obj.fields, "name") || "this"}" because ${why}`, d, me);
		await setField(obj.id, RUN_REQUEST_KEY, { mapValue: { entries: { at: { intValue: Date.now() } } } });
		console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}) retried: ${why}`);
		started += 1;
	}
	return started;
}

/** Error-badge prefix for an occurrence that fired and never finished. */
export const STUCK_BADGE = "run never finished: ";
const STUCK_CHECK_MS = 10 * 60_000;
let stuckTimer: Timer | undefined;
const UNIT_MS: Record<string, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 28 * 86_400_000, year: 365 * 86_400_000 };

/**
 * How long after an occurrence the next one is due, roughly (the rule's
 * unit x interval, divided among its times of day). Null for minute/hour
 * repeats and quiet timers, which the scheduler completes itself.
 */
export function occurrenceGap(rule: Record<string, ValueJSON>): number | null {
	if (rule["after"]?.boolValue === true) return null;
	const unit = UNIT_MS[rule["freq"]?.stringValue ?? ""];
	if (!unit) return null;
	const interval = Math.max(1, rule["interval"]?.intValue ?? 1);
	const times = Math.max(1, rule["times"]?.valuesValue?.items?.length ?? 1);
	return (unit * interval) / times;
}

/** The newest message in an object's chat - usually what stopped the run. */
function lastChatLine(obj: ObjectJSON): { author: string; text: string } {
	let best = { ts: -1, author: "", text: "" };
	for (const b of obj.blocks) {
		const m = b.content.custom?.meta;
		if (b.content.custom?.contentType !== "chat" || !m?.text || m.author === "scheduler") continue;
		const ts = Number(m.ts ?? 0);
		if (ts > best.ts) best = { ts, author: m.author ?? "", text: m.text };
	}
	return { author: best.author, text: best.text.replace(/\s+/g, " ").trim() };
}

/**
 * Whom a stuck run waits on: an agent the last message @-mentions (one of
 * the object's guests, not its author) - "Marco Dev Bot (runs on
 * geepOmenComp)" - else "".
 */
async function waitingOn(obj: ObjectJSON, last: { author: string; text: string }): Promise<string> {
	for (const id of guestAgents(obj.fields)) {
		if (id === last.author) continue;
		const agent = await fetchObject(id).catch(() => null);
		const name = agent ? str(agent.fields, "name") : "";
		if (!name || !last.text.includes(`@${name}`)) continue;
		const pin = str(agent!.fields, "served_by");
		const machine = pin ? (await queryAll({ type: "machine" })).find((m) => str(m.fields, "machine_id") === pin) : undefined;
		return machine ? `${name} (runs on ${str(machine.fields, "name")})` : name;
	}
	return "";
}

/**
 * An object's repeat rule changed: if it carries the never-finished badge and
 * no run is open any more (finished, Retried to the end, Skipped), the badge
 * goes now - not at the next stuck check, up to 10 minutes later.
 */
export async function clearFinishedStuck(obj: ObjectJSON): Promise<void> {
	if (!str(obj.fields, "error").startsWith(STUCK_BADGE)) return;
	const rule = obj.fields["repeat"]?.mapValue?.entries ?? {};
	const next = rule["next"]?.intValue;
	if (next !== undefined && rule["fired_for"]?.intValue === next) return;
	await deleteField(obj.id, "error");
}

/** Each object's repeat clock (`next:fired_for`) when its Waiting Runs were last settled: an unchanged clock finishes nothing. */
const runsSettledAt = new Map<string, string>();

/**
 * A repeating object changed: its Waiting Runs whose occurrence is no
 * longer open - the agent's occurrence_complete, a person ticking Done,
 * Skip this run - are Done now. On the computer that serves it, once per
 * change of its clock.
 */
export async function settleRuns(obj: ObjectJSON): Promise<void> {
	if (!host) return;
	const rule = obj.fields["repeat"]?.mapValue?.entries ?? {};
	const clock = `${rule["next"]?.intValue}:${rule["fired_for"]?.intValue}`;
	if (runsSettledAt.get(obj.id) === clock || !(await servesHere(obj.id))) return;
	runsSettledAt.set(obj.id, clock);
	try {
		const finished = await finishWaitingRuns(obj);
		if (finished > 0) console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}): ${finished} waiting run(s) done`);
	} catch (err) {
		runsSettledAt.delete(obj.id);
		throw err;
	}
}

/**
 * A day-or-longer occurrence that fired but is still open once the next one
 * would have been due is stuck: the schedule waits on it for good. Its
 * object's Error says so - when, whom it waits on (an agent the last message
 * asked) or else the last thing said in its chat - and how to fix it: Retry
 * run (Run now on an open occurrence retries it) or Skip this run. Cleared
 * once it finishes. Only this badge is touched: another Error (a person's, a
 * signed-out login) stays.
 */
export async function flagStuckRuns(now = Date.now()): Promise<number> {
	let stuck = 0;
	for (const d of await recurringMine()) {
		const obj = await fetchObject(d.id).catch(() => null);
		if (!obj) continue;
		const rule = obj.fields["repeat"]?.mapValue?.entries ?? {};
		const gap = occurrenceGap(rule);
		const badge = str(obj.fields, "error");
		// Waiting on a person (Stuck) is a held run, not one that never finished.
		const isStuck = !d.waiting && gap !== null && d.firedFor === d.next && !running.has(d.id) && now > d.next + gap;
		if (isStuck) {
			stuck += 1;
			const when = new Date(d.next).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
			const last = lastChatLine(obj);
			const waiting = last.text ? await waitingOn(obj, last) : "";
			const why = waiting ? ` It is waiting for a reply from ${waiting}.` : last.text ? ` Last message: "${last.text.slice(0, 120)}".` : "";
			const next = `${STUCK_BADGE}the ${when} run is still open, so this hasn't run since.${why} Fix that, then Retry run (under Repeat) or Skip this run.`.slice(0, 300);
			if ((!badge || badge.startsWith(STUCK_BADGE)) && badge !== next) {
				await setField(d.id, "error", sv(next));
				console.log(`[schedule] "${str(obj.fields, "name")}" (${d.id.slice(0, 8)}) stuck since ${when}${waiting ? `, waiting for ${waiting}` : ""}`);
			}
		} else if (badge.startsWith(STUCK_BADGE)) {
			await deleteField(d.id, "error");
		}
	}
	return stuck;
}

/** Error-badge prefix for a repeat none of whose agents runs on any computer. */
export const UNSERVED_BADGE = "not served: ";

/** A guest agent as the unserved check sees it: its name and its pin (`served_by`). */
interface GuestPin {
	name: string;
	pin: string;
}

/**
 * The not-served badge for a repeating object's agents, "" when none is due:
 * no agents, or one of them is pinned to a computer that exists. An agent
 * runs only on its own computer (`agentRunsOn`), so with none runnable the
 * repeat fires into nothing.
 */
export function unservedBadge(guests: GuestPin[], computers: ReadonlySet<string>): string {
	if (guests.length === 0 || guests.some((g) => g.pin && computers.has(g.pin))) return "";
	const names = guests.map((g) => g.name);
	const list = names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
	return `${UNSERVED_BADGE}no computer runs ${list} - set Served by on ${names.length === 1 ? "it" : "them"}`;
}

/**
 * What this computer last wrote as an object's not-served badge ("" = it
 * removed one), and when. A write whose read-back doesn't show it yet (a
 * slow or broken object) must not be repeated on every change event: each
 * write is itself an event, so that loops and floods the store.
 */
const unservedWritten = new Map<string, { text: string; at: number }>();
const UNSERVED_REWRITE_MS = 15 * 60_000;

/** Write `text` ("" = remove) as the badge unless this computer just did. */
async function writeUnserved(id: string, text: string): Promise<boolean> {
	const last = unservedWritten.get(id);
	if (last && last.text === text && Date.now() - last.at < UNSERVED_REWRITE_MS) return false;
	unservedWritten.set(id, { text, at: Date.now() });
	if (text) await setField(id, "error", sv(text));
	else await deleteField(id, "error");
	return true;
}

/**
 * Keep one object's not-served badge in step: set (or reworded) on an
 * active repeat whose agents all run nowhere, gone otherwise. The text
 * follows from the data alone, so every computer may evaluate it and only
 * a change is written - once per 15 minutes at most (`writeUnserved`).
 * Another Error (a person's, a stuck run) is never overwritten.
 */
async function applyUnserved(obj: { id: string; fields: Record<string, ValueJSON> }, agent: (id: string) => Promise<GuestPin | null>, computers: ReadonlySet<string>): Promise<boolean> {
	const guests: GuestPin[] = [];
	if (dueOf(obj)) {
		for (const id of guestAgents(obj.fields)) {
			const g = await agent(id);
			if (g) guests.push(g);
		}
	}
	const want = unservedBadge(guests, computers);
	const badge = str(obj.fields, "error");
	if (want) {
		if ((!badge || badge.startsWith(UNSERVED_BADGE)) && badge !== want && (await writeUnserved(obj.id, want))) {
			console.log(`[schedule] "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)}) ${want}`);
		}
		return true;
	}
	if (badge.startsWith(UNSERVED_BADGE)) await writeUnserved(obj.id, "");
	return false;
}

const computerIds = async (): Promise<Set<string>> => new Set((await machines()).map((m) => m.machineId).filter(Boolean));

/** One object changed (its repeat, agents or Error): its not-served badge follows. */
export async function checkUnserved(obj: ObjectJSON): Promise<void> {
	if (obj.deleted) return;
	const lookup = async (id: string): Promise<GuestPin | null> => {
		const a = await fetchObject(id).catch(() => null);
		// Only an agent runs anything: a link to another object (a note, say) is no agent - as in the full pass.
		return a && !a.deleted && a.typeKey === "agent" ? { name: str(a.fields, "name") || id.slice(0, 8), pin: str(a.fields, "served_by") } : null;
	};
	await applyUnserved(obj, lookup, await computerIds());
}

let unservedPass: Promise<number> | null = null;
let unservedAgain = false;
/**
 * Every repeating object's not-served badge, in one pass: on the stuck
 * check's clock and whenever an agent's pin or a computer changes. Calls
 * during a pass coalesce into one more. Resolves to how many are unserved.
 */
export function flagUnservedRepeats(): Promise<number> {
	if (unservedPass) {
		unservedAgain = true;
		return unservedPass;
	}
	unservedPass = (async () => {
		let unserved = 0;
		do {
			unservedAgain = false;
			unserved = 0;
			const [rows, agents, computers] = await Promise.all([queryAll({ filters: [{ key: "repeat", condition: "exists" }] }), queryAll({ type: "agent" }), computerIds()]);
			const byId = new Map(agents.map((a) => [a.id, { name: str(a.fields, "name") || a.id.slice(0, 8), pin: str(a.fields, "served_by") }]));
			for (const row of rows) if (await applyUnserved(row, async (id) => byId.get(id) ?? null, computers)) unserved += 1;
		} while (unservedAgain);
		return unserved;
	})().finally(() => (unservedPass = null));
	return unservedPass;
}
/** Completion signal for deterministic tests; production ignores it. */
export function waitForTurnEnd(): Promise<void> {
	return new Promise((resolve) => {
		turnEnded = resolve;
	});
}
/** Test seam: drop host/timer without touching exported behavior. */
export function resetScheduler(): void {
	turnEnded = undefined;
	clearTimeout(timer);
	timer = undefined;
	host = null;
	arming = false;
	armAgain = false;
	firing = false;
	pushWaiting.clear();
	pushRetries.clear();
	running.clear();
	unservedWritten.clear();
	runsSettledAt.clear();
	generation += 1;
	clearInterval(stuckTimer);
	stuckTimer = undefined;
	unservedPass = null;
	unservedAgain = false;
}

/**
 * Point the timer at the earliest unfired occurrence. Cheap to call on
 * every commit that could move it (a `repeat` edit, a `served_by` or
 * `requires` change, a capability or install flip): concurrent calls
 * coalesce into one re-query.
 */
export async function arm(): Promise<void> {
	if (arming) {
		armAgain = true;
		return;
	}
	arming = true;
	try {
		do {
			armAgain = false;
			let soonest = Infinity;
			for (const d of await recurringMine()) {
				if (!d.waiting && d.firedFor !== d.next && d.next < soonest) soonest = d.next;
			}
			clearTimeout(timer);
			timer = undefined;
			// Not started, or stopped (tests) while the query ran: nothing to point at.
			if (soonest === Infinity || !host) continue;
			const delay = Math.min(Math.max(0, soonest - Date.now()), MAX_DELAY_MS);
			timer = setTimeout(() => void fire(), delay);
			console.log(`[schedule] next occurrence at ${new Date(soonest).toISOString()} (in ${Math.round(delay / 1000)}s)`);
		} while (armAgain);
	} catch (err) {
		console.error("[schedule] arm failed:", err instanceof Error ? err.message : err);
	} finally {
		arming = false;
	}
}

/** Fire everything due, oldest first, then re-arm. */
async function fire(): Promise<void> {
	if (firing) return;
	firing = true;
	try {
		const now = Date.now();
		// An object mid-run waits: it fires when that run ends (runExclusive re-arms).
		const due = (await recurringMine()).filter((d) => !d.waiting && d.next <= now && d.firedFor !== d.next && !running.has(d.id)).sort((a, b) => a.next - b.next);
		const me = await machineId();
		for (const d of due) {
			try {
				await mutate("occurrence_fire", { object_id: d.id, for_ms: d.next, machine: me, now_ms: Date.now() });
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				// Another writer won this occurrence (or advanced past it).
				if (msg.includes("occurrence already fired") || msg.includes("stale occurrence")) continue;
				// Deleted (or its space was) since the query: it has no next occurrence.
				if (wasDeleted(err)) console.log(`[schedule] ${d.id.slice(0, 8)} skipped: ${msg}`);
				else console.error(`[schedule] fire ${d.id.slice(0, 8)} failed: ${msg}`);
				continue;
			}
			// Turns run for as long as the agent needs; the next due object
			// must not wait on them. `fired_for` is already committed, so a
			// re-arm mid-turn cannot fire this occurrence twice.
			void runExclusive(d, me, "scheduled").catch((err) => {
				// Deleted mid-run: the run has nowhere left to be recorded.
				if (wasDeleted(err)) console.log(`[schedule] dispatch ${d.id.slice(0, 8)} stopped: ${err.message}`);
				else console.error(`[schedule] dispatch ${d.id.slice(0, 8)} failed:`, err instanceof Error ? err.message : err);
			});
		}
	} catch (err) {
		console.error("[schedule] fire failed:", err instanceof Error ? err.message : err);
	} finally {
		firing = false;
	}
	await arm();
}

/** Agent ids a field may name: a string, a link, or a list of either. */
function agentIdsOf(v: ValueJSON | undefined): string[] {
	return guestAgents({ agent: v as ValueJSON });
}

/**
 * The served agent responsible for the object, if any: the one its Repeat
 * editor picked (`assignee`), then its guest list in order.
 */
async function ownerOf(obj: ObjectJSON): Promise<{ agentId: string } | undefined> {
	if (!host) return undefined;
	// The agent the Repeat editor picked (`assignee`) runs it; else the first on the guest list.
	const candidates = [...new Set([...agentIdsOf(obj.fields["assignee"]), ...agentIdsOf(obj.fields["agent"])])];
	for (const id of candidates) {
		const s = await host.served(id);
		if (s) return { agentId: s.agentId };
	}
	// No agent named at all: there is no default mind to fall back to. Say
	// so on the object's Error badge (the same honest-error convention as
	// capability holdups) and do not fire - unless its Check first does the
	// work (an import page: it needs no agent).
	if (candidates.length === 0 && linkIds(obj.fields, "check_first").length === 0) await setField(obj.id, "error", sv("recurring object has no agent; add one to its Agent property"));
	return undefined;
}

/**
 * The agent whose TypeSafe credential pays for an object's Score with: the first on it (its
 * assignee, then its Agent list) that has one - not necessarily the one that runs the turn
 * (an inbox's space agent runs it; its email bot holds the TypeSafe login).
 */
async function scoringAgent(obj: ObjectJSON): Promise<string> {
	const candidates = [...new Set([...agentIdsOf(obj.fields["assignee"]), ...agentIdsOf(obj.fields["agent"])])];
	for (const id of candidates) {
		const agent = await fetchObject(id).catch(() => null);
		if (!agent || agent.deleted) continue;
		const creds = await Promise.all(agentCredentialIds(agent).map((c) => fetchObject(c).catch(() => null)));
		if (creds.some((c) => c && !c.deleted && str(c.fields, "service") === "typesafe")) return id;
	}
	return "";
}

/** A scheduler message: same block shape as an ingested copy, tagged with its occurrence. */
async function postScheduled(ref: ConvRef, text: string, d: Due, me: string): Promise<void> {
	await addConvBlock(ref, {
		id: crypto.randomUUID(),
		childrenIds: [],
		content: {
			custom: {
				contentType: "chat",
				meta: { author: "scheduler", text, ts: String(Date.now()), origin: "schedule", origin_object: d.id, occurrence: String(d.next), fired_by: me },
			},
		},
	});
}

/**
 * Which run this is: the clock's occurrence, a person retrying the open
 * occurrence that never finished (it may complete it), an extra run
 * outside the schedule (it must not), or a push - its source said it
 * changed (gmail-push.ts) - which is also outside the schedule.
 */
type RunKind = "scheduled" | "retry" | "extra" | "push";

/**
 * Tell the owner: an agent gets the instructions and a turn, a person gets
 * a reminder - unless the object's Check first finds nothing to do.
 */
/** `why`: for a push, what arrived - the agent is told, so it knows what to look at. */
async function dispatch(d: Due, me: string, kind: RunKind = "scheduled", why = ""): Promise<void> {
	if (!host) return;
	try {
		const obj = await fetchObject(d.id);
		const name = str(obj.fields, "name") || "(untitled)";
		const when = new Date(d.next).toLocaleString();
		const owner = await ownerOf(obj);
		const checkId = linkIds(obj.fields, "check_first")[0];
		let finding = "";
		/** What the check found, as the Run's plan keeps it. */
		let found = "";
		/** The occurrence this run is of: a scheduled one, or the open one a person retried. */
		const occurrence = (kind === "scheduled" || kind === "retry") && d.next >= 0 ? d.next : undefined;
		if (checkId) {
			let check: { name: string; value: unknown };
			try {
				check = await runToolObject(checkId, { object_id: obj.id }, { agentId: owner?.agentId ?? "", channelId: str(obj.fields, "channel"), boundObject: obj.id, credentialsFrom: obj.id, depth: 0, touched: new Set() });
			} catch (err) {
				const failure = `check failed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 300);
				// The run's record lives on the repeat rule; a push-only object has none (and the Error below must still land).
				if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run: { at: Date.now(), machine: me, error: failure } });
				await setField(obj.id, "error", sv(failure));
				// Completed anyway: the next occurrence is the retry.
				await completeOccurrence(d);
				// Its receipt: a Failed Run saying why - no agent worked.
				const failed = await openRun(obj, owner?.agentId ?? "", occurrence, { instructions: str(obj.fields, INSTRUCTIONS_KEY).trim(), found: "" });
				await closeRun(failed.id, "Failed", "", failure);
				console.log(`[schedule] "${name}" (${obj.id.slice(0, 8)}) ${failure}`);
				return;
			}
			if (isEmptyResult(check.value)) {
				if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run: { at: Date.now(), machine: me, result: "nothing new" } });
				await clearRunBadge(obj, false);
				await completeOccurrence(d);
				console.log(`[schedule] "${name}" (${obj.id.slice(0, 8)}) - ${check.name} found nothing new; no turn`);
				return;
			}
			// Score with: the Jev Skills that grade each object the check
			// brought in, before the agent sees them - paid with the owner
			// agent's TypeSafe credential. Then the acting queries run
			// (view-actions.ts), so what one bins is left out of what the
			// agent is shown.
			let value = check.value;
			const skillIds = linkIds(obj.fields, SCORE_WITH_KEY);
			const ids = foundIds(value);
			if (ids.length > 0) {
				if (skillIds.length > 0) {
					const problems: string[] = [];
					const payer = await scoringAgent(obj);
					if (!payer) problems.push("Score with needs an agent on this object with a TypeSafe credential (it pays for the scores)");
					else {
						for (const skillId of skillIds) {
							try {
								const rows = await scoreWithSkill(await fetchObject(skillId), ids, payer);
								for (const row of rows) if (row.error && row.error !== "deleted") problems.push(`${row.name || row.id.slice(0, 8)}: ${row.error}`);
							} catch (err) {
								problems.push(err instanceof Error ? err.message : String(err));
							}
						}
					}
					if (problems.length > 0) {
						const text = `scoring failed: ${problems.join("; ")}`.slice(0, 300);
						await setField(obj.id, "error", sv(text));
						if (owner) await flagAgent(owner.agentId, text);
					}
					else if (str(obj.fields, "error").startsWith("scoring failed:")) await deleteField(obj.id, "error");
				}
				const binned = await runViewActions().catch((err) => {
					console.error(`[schedule] view actions for "${name}":`, err instanceof Error ? err.message : err);
					return new Set<string>();
				});
				const gone = ids.filter((id) => binned.has(id));
				if (gone.length > 0) {
					if (Array.isArray(value)) value = value.filter((item) => !(item && typeof item === "object" && "id" in item && binned.has(String(item.id))));
					console.log(`[schedule] "${name}" (${obj.id.slice(0, 8)}) - queries binned ${gone.length} of what it found`);
					if (isEmptyResult(value)) {
						if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run: { at: Date.now(), machine: me, result: `nothing left (${gone.length} binned by queries)` } });
						await completeOccurrence(d);
						return;
					}
				}
			}
			const shown = typeof value === "string" ? value : JSON.stringify(value, null, 1);
			found = shown.length > FINDING_CAP ? `${shown.slice(0, FINDING_CAP)}\n… (cut at ${FINDING_CAP} characters)` : shown;
			finding = `Check first (${check.name}) found:\n${found}`;
		}
		if (!owner) {
			// A push with no agent to tell: the check already did the work.
			if (kind === "push") return;
			// An import page (a Check first, no agent): the check was the run.
			if (checkId && agentIdsOf(obj.fields["agent"]).length + agentIdsOf(obj.fields["assignee"]).length === 0) {
				await clearRunBadge(obj, true);
				if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run: { at: Date.now(), machine: me, result: "imported" } });
				await completeOccurrence(d);
				return;
			}
			await postScheduled(humanRef(obj.id), kind === "extra" ? `\u21bb "${name}" was run now` : kind === "retry" ? `\u21bb "${name}" (due ${when}) was retried` : `\u21bb "${name}" is due (${when})`, d, me);
			if (subDaily(obj)) await completeOccurrence(d);
			console.log(`[schedule] reminded "${name}" (${obj.id.slice(0, 8)}) - no served agent owns it`);
			return;
		}
		const instructions = str(obj.fields, INSTRUCTIONS_KEY).trim();
		if (!instructions && checkId) {
			// An import page whose agent only pays for its scores (Score with): the check was the run.
			await clearRunBadge(obj, true);
			if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run: { at: Date.now(), machine: me, result: "imported" } });
			await completeOccurrence(d);
			return;
		}
		if (!instructions) {
			// Nothing says what the run is for: no turn (the page is not
			// instructions). Completed, as a failed check is: the next
			// occurrence is the retry, once someone writes them.
			const text = `${NO_INSTRUCTIONS_BADGE} write what each run should do in its Repeat instructions property`;
			if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run: { at: Date.now(), machine: me, error: text } });
			await setField(obj.id, "error", sv(text));
			await completeOccurrence(d);
			console.log(`[schedule] "${name}" (${obj.id.slice(0, 8)}) has no Repeat instructions; no turn`);
			return;
		}
		// A query, collection or type: what it holds now, so the agent works
		// on its objects without having to run the view first.
		if (!finding && (obj.typeKey === "query" || obj.typeKey === "collection" || obj.typeKey === "type")) finding = await setListing(obj).catch(() => "");
		const ending = kind === "extra" || kind === "push"
			? `this is an extra run ${kind === "push" ? "started because new data arrived" : "started by a person with Run now"}, not a scheduled occurrence - don't call occurrence_complete.`
			: subDaily(obj)
				? "the scheduler completes this run when your turn ends - don't call occurrence_complete."
				: `occurrence_complete on object ${obj.id} ends the run when they say it is done.`;
		const header =
			kind === "push"
				? `Run of "${name}" (${obj.typeKey || "object"}) because new data arrived (a push)${why ? `: ${why}` : ""}`
				: kind === "extra"
					? `Run now of "${name}" (${obj.typeKey || "object"})`
					: kind === "retry"
						? `Retry of "${name}" (${obj.typeKey || "object"}): the occurrence due ${when} never finished, and a person pressed Retry - do it again now, from the start`
						: `Scheduled occurrence of "${name}" (${obj.typeKey || "object"}), due ${when}`;
		const shown = instructions.length > INSTRUCTIONS_CAP ? `${instructions.slice(0, INSTRUCTIONS_CAP)}\n… (cut at ${INSTRUCTIONS_CAP} characters)` : instructions;
		// The Run this run works in: a new one, or the open occurrence's own when this retries it.
		const opened = await openRun(obj, owner.agentId, occurrence, { instructions, found });
		const frame = [
			`${header}. ${finding ? (checkId ? "What its check found, then its Repeat instructions" : "What it holds now, then its Repeat instructions") : "Its Repeat instructions"} follow; ${ending}`,
			`The object is "${name}" (${obj.typeKey || "object"}, id ${obj.id}); its page is not part of this message - open it with your tools only when the instructions need it.`,
			`This run is the Run "${opened.name}" (id ${opened.id}): you are answering in its chat, and your final reply is its result.${opened.previous ? ` The run before it: ${opened.previous}` : ""}`,
			...(finding ? [finding] : []),
			"Repeat instructions:",
			shown,
		].join("\n");
		await postScheduled(humanRef(opened.id), frame, d, me);
		console.log(`[schedule] "${name}" (${obj.id.slice(0, 8)}) → agent ${owner.agentId.slice(0, 8)} in run ${opened.id.slice(0, 8)}`);
		takeCredentialIssues(owner.agentId); // a chat turn's leftovers are not this run's
		const { error, reply, conversation } = await host.turn(owner.agentId, opened.id, kind === "extra" ? RUN_NOW_SUFFIX : kind === "push" ? PUSH_SUFFIX : TURN_SUFFIX);
		const blockedBy = takeCredentialIssues(owner.agentId);
		const run: Record<string, unknown> = { at: Date.now(), machine: me, ...(conversation ? { conversation } : {}) };
		if (error) run.error = error;
		else if (blockedBy.length > 0) run.error = issuesBadge(blockedBy);
		// The run's record lives on the repeat rule: an object run only by pushes has none. Its
		// failing record threw past the Error badge below - a failed push run showed nowhere.
		if (obj.fields.repeat) await mutate("run_record", { object_id: obj.id, run });
		// The error badge: a failed run sets it, and so does a run a login
		// blocked - signed out, or none listed for the service (the turn
		// itself "succeeds" - the agent just says why it couldn't); a clean
		// run clears what either wrote (or the no-agent badge, once the
		// object names one). A login's badge is what retryUnblockedRuns reads.
		if (error) await setField(obj.id, "error", sv(`run failed: ${error}`.slice(0, 300)));
		else if (blockedBy.length > 0) {
			await setField(obj.id, "error", sv(issuesBadge(blockedBy)));
			await flagAgent(owner.agentId, issuesBadge(blockedBy));
		}
		else await clearRunBadge(obj, true);
		// The run's answer also lands on the object's own chat, as the agent,
		// with a link to its Run - so the object shows what its run did.
		if (!error && reply.trim() && obj.id !== owner.agentId) {
			await chatPost(obj.id, `${reply.trim()}\n\n🧾 [${opened.name}](/app/object/${opened.id})`, owner.agentId).catch((err) => console.error(`[schedule] posting the run's answer on ${obj.id.slice(0, 8)}:`, err instanceof Error ? err.message : err));
		}
		if (subDaily(obj)) await completeOccurrence(d);
		// The receipt. A day-or-longer occurrence the turn left open keeps its
		// Run Waiting until it completes (finishWaitingRuns).
		const failure = error ? `run failed: ${error}` : blockedBy.length > 0 ? issuesBadge(blockedBy) : "";
		const stillOpen = !failure && occurrence !== undefined && openOccurrence(await fetchObject(obj.id)) === occurrence;
		await closeRun(opened.id, failure ? "Failed" : stillOpen ? "Waiting" : "Done", reply, failure);
		// Completed while Waiting was being written (a person ticking Done): finished now, not at its next change.
		if (stillOpen) await finishWaitingRuns(await fetchObject(obj.id));
	} finally {
		turnEnded?.();
	}
}

/** A Run now turn's own words: the object's instructions as usual, but the schedule is not this run's to move. */
const RUN_NOW_SUFFIX =
	"This turn was started by a person pressing Run now on the object - an extra run, not a scheduled occurrence. Follow the object's Repeat instructions exactly - they decide what to post. If they say to stop, end with no reply. Never call occurrence_complete in this run; if something blocks it, say what, once.";

/** On a repeating object: a person asked for Run now ({at}), or another writer a push ({at, push: true, why}: an importer saying a message from this person arrived); the computer that serves it starts the run and deletes this. */
export const RUN_REQUEST_KEY = "run_now";
/** On a repeating object while a run of it is in progress ({at, machine, manual}): every device shows it; another run waits. */
const RUN_ACTIVE_KEY = "run_active";

/** Objects with a run in progress on this computer. */
const running = new Set<string>();

/** Mark the run on the object, run it, then clear the mark and look again for what waited on it. */
async function runExclusive(d: Due, me: string, kind: RunKind, why = ""): Promise<void> {
	const gen = generation;
	running.add(d.id);
	try {
		await setField(d.id, RUN_ACTIVE_KEY, { mapValue: { entries: { at: { intValue: Date.now() }, machine: sv(me), manual: { boolValue: kind !== "scheduled" } } } }).catch(() => {});
		await dispatch(d, me, kind, why);
	} finally {
		// A run that outlived its scheduler (tests reset it) neither frees nor re-arms the new one.
		if (gen === generation) {
			running.delete(d.id);
			await deleteField(d.id, RUN_ACTIVE_KEY).catch(() => {});
			// An occurrence that came due mid-run was held back: fire it now (unless reset meanwhile).
			if (gen === generation) {
				void arm();
				// The Error says where things stand now - stuck, waiting on whom, or fine.
				void flagStuckRuns().catch(() => {});
				// A push that came in mid-run: its data may have landed after this run read. Run again.
				const waited = pushWaiting.get(d.id);
				if (waited !== undefined && pushWaiting.delete(d.id)) runNow(d.id, waited || "pushed during the last run");
			}
		}
	}
}

/** A push's own words: the object's instructions as usual, outside the schedule. */
const PUSH_SUFFIX =
	"This turn was started because new data arrived for this object (a push), not by its schedule or a person. Follow the object's Repeat instructions exactly - they decide what to post. If they say to stop, end with no reply. Never call occurrence_complete in this run; if something blocks it, say what, once.";

/** Objects pushed while a run of them was in progress, with what arrived: each gets one more run when it ends. */
const pushWaiting = new Map<string, string>();

/** Push runs that failed before they could run (the store unreachable...): how many tries so far. */
const pushRetries = new Map<string, number>();
/** Waits between tries of a failed push run: 1 min, doubling, at most 15 min. */
const PUSH_RETRY_MS = 60_000;
const PUSH_RETRY_MAX_MS = 15 * 60_000;

/**
 * Run an object now because its source changed (gmail-push.ts): the same
 * path as an occurrence - Check first, then a turn only when it found
 * something - with nothing fired or completed. One run at a time per
 * object: a push during a run queues exactly one more, after it.
 *
 * A run that fails before it can run (the store down: the push note is
 * already acknowledged, so nothing else would bring that data in) is tried
 * again, backing off, until it gets through - and each failure goes on the
 * object's Error where a person sees it, until a run gets through and
 * clears it.
 */
export function runNow(objectId: string, why: string): void {
	if (!host) return;
	if (running.has(objectId)) {
		const before = pushWaiting.get(objectId);
		pushWaiting.set(objectId, before && why && before !== why ? `${before}; ${why}` : why || before || "");
		return;
	}
	running.add(objectId);
	void (async () => {
		const me = await machineId();
		console.log(`[schedule] ${objectId.slice(0, 8)} run now: ${why}`);
		// No occurrence: `next` matches none, so the run completes nothing.
		await runExclusive({ id: objectId, next: -1, firedFor: undefined, waiting: false }, me, "push", why);
		// Got through after failing: whatever this run found or didn't, those failures are over.
		if (pushRetries.delete(objectId)) await clearRunBadge(await fetchObject(objectId), false);
	})().catch((err) => {
		running.delete(objectId);
		const message = err instanceof Error ? err.message : String(err);
		// The object is gone (deleted, vanished): nothing left to run, so nothing to retry.
		if (/: 404\b|was deleted|no object/i.test(message)) {
			pushRetries.delete(objectId);
			console.error(`[schedule] push run ${objectId.slice(0, 8)} dropped: ${message}`);
			return;
		}
		const tries = (pushRetries.get(objectId) ?? 0) + 1;
		pushRetries.set(objectId, tries);
		const wait = Math.min(PUSH_RETRY_MS * 2 ** (tries - 1), PUSH_RETRY_MAX_MS);
		console.error(`[schedule] push run ${objectId.slice(0, 8)} failed (try ${tries}, again in ${wait / 60_000} min): ${message}`);
		// Written when the store takes it; while it is down the retry is what counts.
		void setField(objectId, "error", sv(`run failed: ${message} - trying again in ${wait / 60_000} min (${tries} ${tries === 1 ? "try" : "tries"} so far)`.slice(0, 300))).catch(() => {});
		setTimeout(() => runNow(objectId, why || "retrying a run that failed"), wait);
	});
}

/**
 * A Run now request on `obj` (its `run_now` field, written by any device):
 * the computer that serves the object claims it - deletes the request - and
 * starts a run exactly as an occurrence runs (Check first, the agent's turn
 * with its Repeat instructions, the run record). While an occurrence is
 * open (fired, never finished) that run is a Retry of it - finishing it
 * moves the schedule on, which is how a stuck object is fixed; otherwise
 * it is an extra run outside the schedule. A request while a run is in
 * progress is dropped; the app shows Running… and offers no Run now then.
 */
export async function handleRunRequest(obj: ObjectJSON): Promise<void> {
	if (!host || !obj.fields[RUN_REQUEST_KEY]) return;
	// A push asked for by another writer (an importer: "new email from …", or a person catching up a
	// push-only inbox): wake it now, saying why. A push-only object has no Repeat, and needs none for this.
	const request = obj.fields[RUN_REQUEST_KEY]?.mapValue?.entries ?? {};
	if (!request["push"]?.boolValue && !obj.fields["repeat"]) return;
	if (!(await servesHere(obj.id))) return;
	if (request["push"]?.boolValue) {
		await deleteField(obj.id, RUN_REQUEST_KEY);
		runNow(obj.id, request["why"]?.stringValue ?? "");
		return;
	}
	// Check and claim with no await between: two events for one click can't both start a run.
	if (running.has(obj.id)) {
		await deleteField(obj.id, RUN_REQUEST_KEY).catch(() => {});
		console.log(`[schedule] run now of ${obj.id.slice(0, 8)} skipped: a run is in progress`);
		return;
	}
	running.add(obj.id);
	try {
		await deleteField(obj.id, RUN_REQUEST_KEY);
		const me = await machineId();
		const due = dueOf(obj);
		const open = !!due && due.firedFor === due.next && !subDaily(obj);
		console.log(`[schedule] ${open ? "retry" : "run now"} of "${str(obj.fields, "name")}" (${obj.id.slice(0, 8)})`);
		// A retry is the open occurrence itself; an extra run has no `next` to match, so it completes nothing.
		const d: Due = open ? due! : { id: obj.id, next: -1, firedFor: undefined, waiting: false };
		void runExclusive(d, me, open ? "retry" : "extra").catch((err) => console.error(`[schedule] run now ${obj.id.slice(0, 8)} failed:`, err instanceof Error ? err.message : err));
	} catch (err) {
		running.delete(obj.id);
		throw err;
	}
}

