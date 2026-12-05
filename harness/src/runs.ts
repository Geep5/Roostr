/**
 * Runs: the receipt of every time a Repeat (or a push) gives an agent work.
 *
 * The scheduler (schedule.ts) makes one Run object per run that gives an
 * agent a turn - and one for a Check first that failed - and carries it from
 * start to finish:
 *
 * - its page is the plan: the repeating object's Repeat instructions as they
 *   were when it started (plus what Check first found), and a line naming the
 *   object's previous Run, its status and result;
 * - its chat is where the work happens: the scheduler's message, the agent's
 *   live thinking and steps, its answer (runner.ts `answerRun`) - so every
 *   run starts on a fresh conversation;
 * - its properties are the receipt: Run of, Run by, Run status (Running,
 *   Waiting, Done, Failed), Started, Finished, Occurrence, Result and Error.
 *
 * A day-or-longer occurrence the turn did not finish keeps its Run Waiting,
 * with no timeout, until the occurrence completes (`occurrence_complete`, a
 * person ticking Done, Skip this run); Retry run continues that same Run.
 * Runs are never pruned.
 *
 * The type and its properties are made per space the first time a run there
 * needs them, under fixed ids (create-if-absent), as space-defaults.ts makes
 * a space's defaults.
 */

import { createDefault, createObject, deleteField, iv, lv, num, query, queryAll, setField, str, sv, type ObjectJSON, type QueryRow, type ValueJSON } from "./api";
import { appendMarkdown } from "./markdown";
import { defaultSpaceId } from "./spacemap";
import { linkList } from "./tool-objects";

export const RUN_TYPE = "run";
export const RUN_OF_KEY = "run_of";
/**
 * The agent that runs it - a Run-only link, never the `agent` guest list:
 * deleting an object takes an agent no other object lists with it
 * (`object_agent_cascade`), and a Run may be the last to name one.
 */
export const RUN_AGENT_KEY = "run_agent";
export const RUN_STATUS_KEY = "run_status";
export const RUN_STARTED_KEY = "run_started";
export const RUN_FINISHED_KEY = "run_finished";
export const RUN_RESULT_KEY = "run_result";
/** The occurrence (its due time) a scheduled run is of; absent on Run now and push runs. */
export const RUN_OCCURRENCE_KEY = "run_occurrence";

export type RunStatus = "Running" | "Waiting" | "Done" | "Failed";

const RUN_PROPERTIES: Array<{ key: string; name: string; format: string; emoji: string; role: string; description: string; options?: Array<[RunStatus, string]>; pickerType?: string }> = [
	{ key: RUN_OF_KEY, name: "Run of", format: "object", emoji: "↻", role: "details", description: "On a Run: the repeating object it is a run of." },
	{ key: RUN_AGENT_KEY, name: "Run by", format: "object", emoji: "🤖", role: "who", description: "On a Run: the agent that runs it.", pickerType: "agent" },
	{
		key: RUN_STATUS_KEY,
		name: "Run status",
		format: "status",
		emoji: "🚦",
		role: "state",
		description: "On a Run: Running while its agent works, Waiting while its occurrence is open (until it is marked done), then Done - or Failed, with its Error.",
		options: [["Running", "blue"], ["Waiting", "yellow"], ["Done", "lime"], ["Failed", "red"]],
	},
	{ key: RUN_STARTED_KEY, name: "Started", format: "date", emoji: "▶️", role: "when", description: "On a Run: when it started." },
	{ key: RUN_FINISHED_KEY, name: "Finished", format: "date", emoji: "🏁", role: "when", description: "On a Run: when it finished (Done or Failed)." },
	{ key: RUN_OCCURRENCE_KEY, name: "Occurrence", format: "date", emoji: "📅", role: "when", description: "On a Run: the scheduled occurrence it runs (empty for Run now and push runs)." },
	{ key: RUN_RESULT_KEY, name: "Result", format: "longtext", emoji: "🧾", role: "details", description: "On a Run: its agent's final reply." },
];

/** Spaces whose Run type this process has made sure of. */
const typeReady = new Map<string, Promise<void>>();

/** The Run type and its properties in `space`, made the first time a run there needs them. */
export function ensureRunType(space: string): Promise<void> {
	let ready = typeReady.get(space);
	if (!ready) {
		ready = seedRunType(space).catch((err) => {
			typeReady.delete(space);
			throw err;
		});
		typeReady.set(space, ready);
	}
	return ready;
}

async function seedRunType(space: string): Promise<void> {
	const inSpace = [{ key: "channel", condition: "equal", value: space }];
	const [types, relations] = await Promise.all([queryAll({ type: "type", filters: inSpace }), queryAll({ type: "relation", filters: inSpace })]);
	// One a person deleted for good is not made again (createDefault), and never stops a run.
	if (!types.some((t) => str(t.fields, "key") === RUN_TYPE)) {
		await createDefault("Run", "type", {
			channel: sv(space),
			key: sv(RUN_TYPE),
			name: sv("Run"),
			description: sv("One run of a repeating object: its plan (the Repeat instructions it started with) on its page, the agent's work in its chat, and its receipt in its properties."),
			iconEmoji: sv("🧾"),
			layout: sv("task"),
			system: { boolValue: true },
		}, `type-${RUN_TYPE}-${space}`);
	}
	for (const p of RUN_PROPERTIES) {
		if (relations.some((r) => str(r.fields, "key") === p.key)) continue;
		await createDefault(p.name, "relation", {
			channel: sv(space),
			key: sv(p.key),
			name: sv(p.name),
			description: sv(p.description),
			format: sv(p.format),
			iconEmoji: sv(p.emoji),
			role: sv(p.role),
			hidden: { boolValue: false },
			readOnly: { boolValue: false },
			maxCount: { intValue: 1 },
			options: {
				valuesValue: {
					items: (p.options ?? []).map(([text, color], i) => ({
						mapValue: { entries: { id: sv(`${p.key}-${text}`), text: sv(text), color: sv(color), orderId: sv(String(i).padStart(6, "0")) } },
					})),
				},
			},
			bundled: { boolValue: false },
			system: { boolValue: true },
			// Its picker lists the space's agents, as the bundled Agent's does.
			...(p.pickerType ? { object_types: lv([`bundled-type-${p.pickerType}-${space.slice(0, 8)}`]) } : {}),
		}, `rel-${p.key}-${space}`);
	}
}

/** A Run's status (a select stores a one-item list). */
export const runStatus = (fields: Record<string, ValueJSON>): string => str(fields, RUN_STATUS_KEY) || (fields[RUN_STATUS_KEY]?.valuesValue?.items?.[0]?.stringValue ?? "");

const ofObject = (objectId: string) => ({ key: RUN_OF_KEY, condition: "in", value: [objectId] });

/** The Run of `objectId`'s occurrence `occurrence`, if one was made. */
export async function runOfOccurrence(objectId: string, occurrence: number): Promise<QueryRow | undefined> {
	return (await query({ type: RUN_TYPE, filters: [ofObject(objectId), { key: RUN_OCCURRENCE_KEY, condition: "equal", value: occurrence }], limit: 1 }))[0];
}

/** The newest Run of `objectId` other than `except`. */
async function previousRun(objectId: string, except = ""): Promise<QueryRow | undefined> {
	const rows = await query({ type: RUN_TYPE, filters: [ofObject(objectId)], sorts: [{ key: RUN_STARTED_KEY, type: "desc" }], limit: 2 });
	return rows.find((r) => r.id !== except);
}

/** A run's result in one line, for the next run's page. */
function oneLine(text: string): string {
	const line = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

/** "[Name](/app/object/<id>) - Done: what it said" - the previous Run, as the next one names it. */
export function runLine(run: Pick<QueryRow, "id" | "fields">): string {
	const result = oneLine(str(run.fields, RUN_RESULT_KEY) || str(run.fields, "error"));
	return `[${str(run.fields, "name") || "Run"}](/app/object/${run.id}) - ${runStatus(run.fields) || "unknown"}${result ? `: ${result}` : ""}`;
}

const stamp = (ms: number): string => new Date(ms).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

/** What a run is asked to do, as its page keeps it. */
export interface RunPlan {
	/** The object's Repeat instructions, as they are now. */
	instructions: string;
	/** What its Check first found ("" when it has none, or found nothing). */
	found: string;
}

export interface OpenedRun {
	id: string;
	name: string;
	/** The previous Run of the object, as `runLine` writes it; "" for its first. */
	previous: string;
}

/**
 * The Run a run works in: for an occurrence that already has one (a Retry
 * of an open occurrence, Waiting or Failed) that Run, Running again;
 * otherwise a new one - its page the plan and a line naming the object's
 * previous Run.
 */
export async function openRun(obj: ObjectJSON, agentId: string, occurrence: number | undefined, plan: RunPlan): Promise<OpenedRun> {
	// Its object's space: a space is its own, an unstamped object is in the default one.
	const space = obj.typeKey === "channel" ? obj.id : str(obj.fields, "channel") || (await defaultSpaceId());
	await ensureRunType(space);
	const existing = occurrence === undefined ? undefined : await runOfOccurrence(obj.id, occurrence);
	if (existing) {
		await setField(existing.id, RUN_STATUS_KEY, lv(["Running"]));
		if (existing.fields[RUN_FINISHED_KEY]) await deleteField(existing.id, RUN_FINISHED_KEY);
		if (existing.fields["error"]) await deleteField(existing.id, "error");
		if (agentId && !JSON.stringify(existing.fields[RUN_AGENT_KEY] ?? null).includes(agentId)) await setField(existing.id, RUN_AGENT_KEY, linkList(RUN_AGENT_KEY, [agentId]));
		const before = await previousRun(obj.id, existing.id);
		return { id: existing.id, name: str(existing.fields, "name"), previous: before ? runLine(before) : "" };
	}
	const before = await previousRun(obj.id);
	const now = Date.now();
	const id = crypto.randomUUID();
	const name = `${str(obj.fields, "name") || "(untitled)"} · ${stamp(now)}`;
	await createObject(name, RUN_TYPE, {
		channel: sv(space),
		[RUN_OF_KEY]: linkList(RUN_OF_KEY, [obj.id]),
		...(agentId ? { [RUN_AGENT_KEY]: linkList(RUN_AGENT_KEY, [agentId]) } : {}),
		[RUN_STATUS_KEY]: lv(["Running"]),
		[RUN_STARTED_KEY]: iv(now),
		...(occurrence === undefined ? {} : { [RUN_OCCURRENCE_KEY]: iv(occurrence) }),
	}, id);
	const previous = before ? runLine(before) : "";
	const page = [
		"## Plan",
		plan.instructions || "(no Repeat instructions)",
		...(plan.found ? ["## What the check found", plan.found] : []),
		...(previous ? ["## Previous run", previous] : []),
	];
	await appendMarkdown(id, page.join("\n"));
	return { id, name, previous };
}

/**
 * The receipt: Done or Failed (with `error`) finishes the Run; Waiting
 * leaves it open for its occurrence to complete. `result` is the agent's
 * final reply.
 */
export async function closeRun(runId: string, status: Exclude<RunStatus, "Running">, result: string, error = ""): Promise<void> {
	if (result.trim()) await setField(runId, RUN_RESULT_KEY, sv(result.trim()));
	if (error) await setField(runId, "error", sv(error.slice(0, 300)));
	if (status !== "Waiting") await setField(runId, RUN_FINISHED_KEY, iv(Date.now()));
	await setField(runId, RUN_STATUS_KEY, lv([status]));
}

/** The occurrence a repeating object has open (fired, not completed), if any. */
export function openOccurrence(obj: Pick<ObjectJSON, "fields">): number | undefined {
	const rule = obj.fields["repeat"]?.mapValue?.entries;
	const next = rule?.["next"]?.intValue;
	return next !== undefined && rule?.["fired_for"]?.intValue === next ? next : undefined;
}

/**
 * Waiting Runs of `obj` whose occurrence is no longer open - the agent
 * called occurrence_complete, a person ticked Done or skipped it - are Done
 * now. Resolves to how many it finished.
 */
export async function finishWaitingRuns(obj: ObjectJSON): Promise<number> {
	const open = openOccurrence(obj);
	const waiting = await queryAll({ type: RUN_TYPE, filters: [ofObject(obj.id), { key: RUN_STATUS_KEY, condition: "in", value: ["Waiting"] }] });
	let finished = 0;
	for (const run of waiting) {
		if (open !== undefined && num(run.fields, RUN_OCCURRENCE_KEY) === open) continue;
		await closeRun(run.id, "Done", "");
		finished += 1;
	}
	return finished;
}

/** Runs of `objectIds` left Running (a run this computer was stopped in): Failed, saying so. Retry run continues one whose occurrence is still open. */
export async function failInterruptedRuns(objectIds: string[], why: string): Promise<number> {
	if (objectIds.length === 0) return 0;
	const rows = await queryAll({ type: RUN_TYPE, filters: [{ key: RUN_OF_KEY, condition: "in", value: objectIds }, { key: RUN_STATUS_KEY, condition: "in", value: ["Running"] }] });
	for (const run of rows) await closeRun(run.id, "Failed", "", why);
	return rows.length;
}
