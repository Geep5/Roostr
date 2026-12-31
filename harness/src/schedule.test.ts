import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialBadge, issuesBadge, missingBadge, parseIssuesBadge } from "./credential-issues";
import { invalidateServing } from "./machine";
import { checkUnserved, clearFinishedStuck, settleObject, flagStuckRuns, flagUnservedRepeats, handleStuckChange, isEmptyResult, NO_INSTRUCTIONS_BADGE, resetScheduler, retryUnblockedRuns, runNow, STUCK_BADGE, startScheduler, UNSERVED_BADGE, unservedBadge, waitForTurnEnd } from "./schedule";

let root = "";
let previousRoot: string | undefined;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
	previousRoot = process.env.GLON_DATA;
	root = await mkdtemp(join(tmpdir(), "roostr-schedule-"));
	await writeFile(join(root, "api-token"), "a".repeat(64), { mode: 0o600 });
	process.env.GLON_DATA = root;
});

afterEach(async () => {
	resetScheduler();
	globalThis.fetch = originalFetch;
	if (previousRoot === undefined) delete process.env.GLON_DATA;
	else process.env.GLON_DATA = previousRoot;
	await rm(root, { recursive: true, force: true });
});

function respond(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

/** A block_add body's text block (the Run's page) or chat message (the scheduler's frame). */
interface AddedBlock {
	content: { text?: { text: string; style: number }; custom?: { meta: Record<string, string> } };
}

/** The block a block_add mutation adds; undefined for any other mutation. */
const blockOf = (m: Record<string, unknown>): AddedBlock | undefined => (m.action === "block_add" ? (m.block as AddedBlock) : undefined);

/** A turn that ended clean, saying nothing. */
const QUIET = { error: "", reply: "", conversation: "" };

test("a fired Repeat makes a Run: the plan on its page, the scheduler's message and the turn in its chat, then its receipt", async () => {
	const now = Date.now();
	const next = now - 1000;
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83";
	const channelId = "34e8f017-dfd1-4062-abaf-f7574f2b5176";
	const guestAgentId = "856fcc37-9ad6-43e8-a1d8-5ee236699183";
	const calls: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
	let machine = "";
	const fetchMock = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		calls.push({ path: url.pathname, method, body });
		const filter = Array.isArray(body.filters) ? body.filters[0] : undefined;
		if (url.pathname === "/api/query") {
			if (body.type === "machine") return respond({ records: [], total: 0 });
			if (filter?.key === "repeat") {
				return respond({
					records: [{ id: objectId, typeKey: "marketing_task", fields: { repeat: { mapValue: { entries: { next: { intValue: next } } } } } }],
					total: 1,
				});
			}
			return respond({ records: [], total: 0 });
		}
		if (url.pathname === "/api/serving") {
			const ids = (body.objectIds as string[]) ?? [];
			return respond(Object.fromEntries(ids.map((id) => [id, { machineId: machine, reason: "agent", skills: [], candidates: [machine] }])));
		}
		if (url.pathname === `/api/objects/${objectId}`) {
			return respond({
				id: objectId,
				typeKey: "marketing_task",
				fields: {
					channel: { stringValue: channelId },
					name: { stringValue: "Retweet recent tagged in posts" },
					agent: { valuesValue: { items: [{ stringValue: guestAgentId }] } },
					repeat: { mapValue: { entries: {} } },
					repeat_instructions: { stringValue: "Remove tournaments that already started." },
				},
				blocks: [],
				deleted: false,
				createdAt: now,
				updatedAt: now,
			});
		}
		if (url.pathname === "/api/mutate") {
			if (["occurrence_fire", "block_add", "run_record", "create", "set_field", "chat_post"].includes(String(body.action))) return respond({ ok: true, id: "message" });
			return respond({ ok: false, error: `unexpected ${String(body.action)}` }, 400);
		}
		return respond({ error: `unexpected ${method} ${url.pathname}` }, 404);
	}) as typeof fetch;
	globalThis.fetch = fetchMock;
	const turns: Array<{ agentId: string; runId: string }> = [];
	const turnDone = waitForTurnEnd();
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	machine = "test-machine";
	await startScheduler({
		async served(agentId) {
			return agentId === guestAgentId ? { agentId } : undefined;
		},
		async turn(agentId, runId) {
			turns.push({ agentId, runId });
			return { error: "", reply: "Removed 1 tournament that had already started.", conversation: `${runId}:__thread__transcript` };
		},
	});
	await turnDone;
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	// The space gets the Run type (task layout) and its properties the first time it needs them.
	expect(mutations.find((m) => m.action === "create" && m.type_key === "type")).toMatchObject({ id: `type-run-${channelId}`, fields: { key: { stringValue: "run" }, layout: { stringValue: "task" } } });
	expect(mutations.some((m) => m.action === "create" && m.id === `rel-run_status-${channelId}`)).toBe(true);
	// One Run of the object, its agent's, Running, for this occurrence.
	const created = mutations.filter((m) => m.action === "create" && m.type_key === "run");
	expect(created.length).toBe(1);
	const runId = String(created[0].id);
	expect(String(created[0].name)).toStartWith("Retweet recent tagged in posts · ");
	expect(created[0].fields).toMatchObject({
		channel: { stringValue: channelId },
		run_of: { valuesValue: { items: [{ linkValue: { targetId: objectId } }] } },
		run_agent: { valuesValue: { items: [{ linkValue: { targetId: guestAgentId } }] } },
		run_status: { valuesValue: { items: [{ stringValue: "Running" }] } },
		run_occurrence: { intValue: next },
	});
	// Never on its guest list: deleting a Run must not take an agent only it names (object_agent_cascade).
	expect(created[0].fields).not.toHaveProperty("agent");
	// Its page is the plan: the Repeat instructions as they were.
	const page = mutations.filter((m) => m.object_id === runId).map((m) => blockOf(m)?.content.text?.text).filter(Boolean);
	expect(page.slice(0, 2)).toEqual(["Plan", "Remove tournaments that already started."]);
	// The scheduler's message goes into the Run's chat, and the turn is the agent answering there.
	const frames = mutations.filter((m) => blockOf(m)?.content.custom);
	expect(frames.length).toBe(1);
	expect(frames[0]).toMatchObject({ object_id: runId, target_id: "__discussion__" });
	const frame = blockOf(frames[0])?.content.custom?.meta;
	expect(frame).toMatchObject({ author: "scheduler", origin: "schedule" });
	expect(frame?.text).toContain("Remove tournaments that already started.");
	expect(turns).toEqual([{ agentId: guestAgentId, runId }]);
	// The run's answer lands on the object's own chat too, as the agent, linking its Run.
	const answer = mutations.find((m) => m.action === "chat_post" && m.object_id === objectId);
	expect(String(answer?.text)).toStartWith("Removed 1 tournament that had already started.");
	expect(String(answer?.text)).toContain(`(/app/object/${runId})`);
	expect(answer?.as_author).toBe(guestAgentId);
	expect((mutations.find((m) => m.action === "run_record")?.run as Record<string, unknown>)?.conversation).toBe(`${runId}:__thread__transcript`);
	// The receipt: the reply, when it finished, Done.
	const receipt = Object.fromEntries(mutations.filter((m) => m.action === "set_field" && m.object_id === runId).map((m) => [m.key, m.value]));
	expect(receipt.run_result).toEqual({ stringValue: "Removed 1 tournament that had already started." });
	expect((receipt.run_finished as { intValue: number }).intValue).toBeGreaterThanOrEqual(now);
	expect(receipt.run_status).toEqual({ valuesValue: { items: [{ stringValue: "Done" }] } });
});

test("a scheduled object with no agent gets an error badge and no turn", async () => {
	const now = Date.now();
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83";
	const channelId = "34e8f017-dfd1-4062-abaf-f7574f2b5176";
	const calls: Array<{ path: string; method: string; body: Record<string, unknown> }> = [];
	let machine = "";
	const fetchMock = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const method = init?.method ?? (input instanceof Request ? input.method : "GET");
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		calls.push({ path: url.pathname, method, body });
		const filter = Array.isArray(body.filters) ? body.filters[0] : undefined;
		if (url.pathname === "/api/query") {
			if (body.type === "machine") return respond({ records: [], total: 0 });
			if (filter?.key === "repeat") {
				return respond({
					records: [{ id: objectId, typeKey: "marketing_task", fields: { repeat: { mapValue: { entries: { next: { intValue: now - 1000 } } } } } }],
					total: 1,
				});
			}
			return respond({ records: [], total: 0 });
		}
		if (url.pathname === "/api/serving") {
			const ids = (body.objectIds as string[]) ?? [];
			return respond(Object.fromEntries(ids.map((id) => [id, { machineId: machine, reason: "pinned", skills: [], candidates: [machine] }])));
		}
		if (url.pathname === `/api/objects/${objectId}`) {
			return respond({
				id: objectId,
				typeKey: "marketing_task",
				fields: { channel: { stringValue: channelId }, name: { stringValue: "Retweet recent tagged in posts" } },
				blocks: [],
				deleted: false,
				createdAt: now,
				updatedAt: now,
			});
		}
		if (url.pathname === "/api/mutate") {
			if (body.action === "occurrence_fire") return respond({ ok: true });
			if (body.action === "block_add") return respond({ ok: true, id: "message" });
			if (body.action === "set_field") return respond({ ok: true });
			return respond({ ok: false, error: `unexpected ${String(body.action)}` }, 400);
		}
		return respond({ error: `unexpected ${method} ${url.pathname}` }, 404);
	}) as typeof fetch;
	globalThis.fetch = fetchMock;
	const turns: string[] = [];
	const turnDone = waitForTurnEnd();
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	machine = "test-machine";
	await startScheduler({
		async served() {
			return undefined;
		},
		async turn(agentId) {
			turns.push(agentId);
			return QUIET;
		},
	});
	await turnDone;
	// No agent owns the occurrence: no turn, no run record; the object's
	// Error badge says why, and the human gets the reminder instead.
	expect(turns).toEqual([]);
	expect(calls.some((c) => c.body.action === "run_record")).toBe(false);
	const badge = calls.find((c) => c.body.action === "set_field" && c.body.key === "error");
	expect((badge?.body.value as { stringValue?: string })?.stringValue).toBe("recurring object has no agent; add one to its Agent property");
	const reminders = calls.filter((c) => c.body.action === "block_add");
	expect(reminders.some((c) => c.body.object_id === objectId && c.body.target_id === "__discussion__")).toBe(true);
});

test("a check result counts as nothing new only when it is empty", () => {
	for (const empty of [null, undefined, "", "  ", [], {}, "[]", " {} ", "null"]) expect(isEmptyResult(empty)).toBe(true);
	for (const found of [0, false, "no", [{}], { n: 0 }, "[1]", "nothing new"]) expect(isEmptyResult(found)).toBe(false);
});

/**
 * A minute-repeat object whose Check first links a custom Tool running
 * `code`, owned by a served agent (or, `withAgent` false, an import page
 * with no agent). Returns the daemon calls and turns.
 */
async function checkFirstRun(code: string, withAgent = true, instructions = "Triage each new email."): Promise<{ calls: Array<{ path: string; body: Record<string, unknown> }>; turns: string[] }> {
	const now = Date.now();
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83";
	const toolId = "7a1d0c3e-0000-4000-8000-000000000003";
	const agentId = "856fcc37-9ad6-43e8-a1d8-5ee236699183";
	const clock: Record<string, { stringValue?: string; intValue?: number }> = { freq: { stringValue: "minute" }, next: { intValue: now - 1000 } };
	const repeat = { mapValue: { entries: clock } };
	const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		calls.push({ path: url.pathname, body });
		const filter = Array.isArray(body.filters) ? body.filters[0] : undefined;
		if (url.pathname === "/api/query") {
			if (filter?.key === "repeat") return respond({ records: [{ id: objectId, typeKey: "task", fields: { repeat } }], total: 1 });
			return respond({ records: [], total: 0 });
		}
		if (url.pathname === "/api/serving") {
			const ids = (body.objectIds as string[]) ?? [];
			return respond(Object.fromEntries(ids.map((id) => [id, { machineId: "test-machine", reason: "agent", skills: [], candidates: ["test-machine"] }])));
		}
		if (url.pathname === `/api/objects/${objectId}`) {
			return respond({
				id: objectId,
				typeKey: "task",
				fields: { channel: { stringValue: "34e8f017-dfd1-4062-abaf-f7574f2b5176" }, name: { stringValue: "Check support inbox" }, ...(withAgent ? { agent: { valuesValue: { items: [{ stringValue: agentId }] } } } : {}), check_first: { valuesValue: { items: [{ linkValue: { targetId: toolId } }] } }, repeat, repeat_instructions: { stringValue: instructions } },
				blocks: [{ id: "b", childrenIds: [], content: { text: { text: "Notes: the support inbox moved in May.", style: 0 } } }],
				deleted: false,
				createdAt: now,
				updatedAt: now,
			});
		}
		if (url.pathname === `/api/objects/${toolId}`) {
			return respond({
				id: toolId,
				typeKey: "tool",
				fields: { name: { stringValue: "check_inbox" }, tool_inputs: { stringValue: "object_id: string" } },
				blocks: [{ id: "code", childrenIds: [], content: { text: { text: code, style: 5 } } }],
				deleted: false,
				createdAt: now,
				updatedAt: now,
			});
		}
		if (url.pathname === "/api/mutate") {
			// The engine's bookkeeping as the scheduler reads it: a fired occurrence doesn't fire again, a completed one moves on.
			if (body.action === "occurrence_fire") {
				if (clock.fired_for?.intValue === clock.next?.intValue) return respond({ ok: false, error: "occurrence already fired" }, 400);
				clock.fired_for = { intValue: clock.next?.intValue };
			}
			if (body.action === "occurrence_complete") clock.next = { intValue: now + 60_000 };
			return respond({ ok: true, id: "message" });
		}
		return respond({ error: `unexpected ${url.pathname}` }, 404);
	}) as typeof fetch;
	const turns: string[] = [];
	const turnDone = waitForTurnEnd();
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served(id) {
			return id === agentId ? { agentId } : undefined;
		},
		async turn(id) {
			turns.push(id);
			return QUIET;
		},
	});
	await turnDone;
	return { calls, turns };
}

test("a check that finds nothing records the run, completes the occurrence, wakes no agent and makes no Run", async () => {
	// The check gets the repeating object's id; [] means nothing new.
	const { calls, turns } = await checkFirstRun('return input.object_id === "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83" ? [] : ["wrong input"];');
	expect(turns).toEqual([]);
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	expect(mutations.find((m) => m.action === "run_record")?.run).toMatchObject({ machine: "test-machine", result: "nothing new" });
	expect(mutations.some((m) => m.action === "occurrence_complete")).toBe(true);
	expect(mutations.some((m) => m.action === "block_add")).toBe(false);
	expect(mutations.some((m) => m.action === "create")).toBe(false);
});

test("a check that finds something puts it in the turn's frame ahead of the instructions, and in its Run's plan", async () => {
	const { calls, turns } = await checkFirstRun('return [{ subject: "Refund please" }];');
	expect(turns).toEqual(["856fcc37-9ad6-43e8-a1d8-5ee236699183"]);
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	const text = mutations.map(blockOf).find((b) => b?.content.custom)?.content.custom?.meta.text ?? "";
	expect(text).toContain("Check first (check_inbox) found:");
	expect(text.indexOf("Refund please")).toBeLessThan(text.indexOf("Triage each new email."));
	// The page is the object, not the run's instructions: it is not sent.
	expect(text).not.toContain("the support inbox moved in May");
	// Its Run keeps the plan: the instructions, then what the check found.
	const runId = mutations.find((m) => m.action === "create" && m.type_key === "run")?.id;
	const page = mutations.filter((m) => m.object_id === runId).map((m) => blockOf(m)?.content.text?.text).filter(Boolean);
	expect(page.slice(0, 3)).toEqual(["Plan", "Triage each new email.", "What the check found"]);
	expect(page.some((line) => line?.includes("Refund please"))).toBe(true);
	// A minute repeat: the scheduler completes the run itself once the turn ends - and its Run is Done.
	expect(calls.some((c) => c.body.action === "occurrence_complete")).toBe(true);
	expect(mutations.filter((m) => m.action === "set_field" && m.object_id === runId && m.key === "run_status").pop()?.value).toEqual({ valuesValue: { items: [{ stringValue: "Done" }] } });
});

test("a Check first that fails makes a Failed Run saying why, and wakes no agent", async () => {
	const { calls, turns } = await checkFirstRun('throw new Error("inbox unreachable");');
	expect(turns).toEqual([]);
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	const runId = mutations.find((m) => m.action === "create" && m.type_key === "run")?.id;
	expect(runId).toBeDefined();
	const receipt = Object.fromEntries(mutations.filter((m) => m.action === "set_field" && m.object_id === runId).map((m) => [m.key, m.value]));
	expect(receipt.run_status).toEqual({ valuesValue: { items: [{ stringValue: "Failed" }] } });
	expect(receipt.error).toEqual({ stringValue: expect.stringContaining("inbox unreachable") });
	// The object's own Error says so too, as before.
	expect(mutations.some((m) => m.action === "set_field" && m.object_id !== runId && m.key === "error")).toBe(true);
});

test("a Check first with an agent but no Repeat instructions just imports: no turn, no Run, no message, no Error", async () => {
	const { calls, turns } = await checkFirstRun('return [{ id: "gmail-1", subject: "Refund please" }];', true, "");
	expect(turns).toEqual([]);
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	expect(mutations.find((m) => m.action === "run_record")?.run).toMatchObject({ result: "imported" });
	expect(mutations.some((m) => m.action === "occurrence_complete")).toBe(true);
	expect(mutations.some((m) => m.action === "create" || m.action === "block_add" || m.action === "chat_post")).toBe(false);
	expect(mutations.some((m) => m.action === "set_field" && m.key === "error")).toBe(false);
});

test("an import page (a Check first, no agent) just imports: no 'no agent' error, no reminder, the run recorded", async () => {
	const { calls, turns } = await checkFirstRun('return [{ id: "sms-1", from: "Ann" }];', false);
	expect(turns).toEqual([]);
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	expect(mutations.some((m) => m.action === "set_field" && m.key === "error")).toBe(false);
	expect(mutations.some((m) => m.action === "block_add")).toBe(false);
	expect(mutations.find((m) => m.action === "run_record")?.run).toMatchObject({ machine: "test-machine", result: "imported" });
	expect(mutations.some((m) => m.action === "occurrence_complete")).toBe(true);
});

test("an occurrence still open when the next would be due is flagged on its Error, quoting the chat; finishing it clears the flag", async () => {
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83";
	const day = 86_400_000;
	const next = Date.now() - 2 * day; // fired two days ago, never completed
	let fields: Record<string, unknown> = {
		name: { stringValue: "Update Featured Tournaments" },
		repeat: { mapValue: { entries: { freq: { stringValue: "day" }, interval: { intValue: 1 }, next: { intValue: next }, fired_for: { intValue: next } } } },
	};
	const blocks = [
		{ id: "a", childrenIds: [], content: { custom: { contentType: "chat", meta: { author: "scheduler", text: "Scheduled occurrence…", ts: String(next) } } } },
		{ id: "b", childrenIds: [], content: { custom: { contentType: "chat", meta: { author: "agent-1", text: "Matcherino - Sharky needs Reconnect", ts: String(next + 30_000) } } } },
	];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		if (url.pathname === "/api/query") return respond({ records: [{ id: objectId, typeKey: "task", fields }], total: 1 });
		if (url.pathname === "/api/serving") return respond({ [objectId]: { machineId: "test-machine", reason: "pinned", skills: [], candidates: ["test-machine"] } });
		if (url.pathname === `/api/objects/${objectId}`) return respond({ id: objectId, typeKey: "task", fields, blocks, deleted: false, createdAt: 0, updatedAt: 0 });
		if (url.pathname === "/api/mutate") {
			if (body.action === "set_field") fields = { ...fields, [String(body.key)]: body.value };
			if (body.action === "delete_field") fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== body.key));
			return respond({ ok: true });
		}
		return respond({ error: "unexpected" }, 404);
	}) as typeof fetch;
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));

	expect(await flagStuckRuns()).toBe(1);
	const badge = (fields.error as { stringValue: string }).stringValue;
	expect(badge.startsWith(STUCK_BADGE)).toBe(true);
	expect(badge).toContain('Last message: "Matcherino - Sharky needs Reconnect"');

	// A person ticked Done: the occurrence moved on and the flag goes.
	fields = { ...fields, repeat: { mapValue: { entries: { freq: { stringValue: "day" }, next: { intValue: Date.now() + day }, fired_for: { intValue: next } } } } };
	expect(await flagStuckRuns()).toBe(0);
	expect(fields.error).toBeUndefined();

	// Fired but its next is not due yet: a run in progress, not stuck.
	fields = { ...fields, repeat: { mapValue: { entries: { freq: { stringValue: "day" }, next: { intValue: Date.now() - 60_000 }, fired_for: { intValue: Date.now() - 60_000 } } } } };
	expect(await flagStuckRuns()).toBe(0);
});

test("a run a login blocked retries itself once that login is fixed - once, saying why in the chat", async () => {
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83";
	const agentId = "856fcc37-9ad6-43e8-a1d8-5ee236699183";
	const credId = "c0ffee00-0000-4000-8000-000000000001";
	const ranAt = Date.now() - 3_600_000;
	const next = ranAt - 1000; // fired, the run said it couldn't, still open
	let fields: Record<string, unknown> = {
		name: { stringValue: "Remove Old Tournaments" },
		agent: { valuesValue: { items: [{ stringValue: agentId }] } },
		error: { stringValue: missingBadge(["matcherino"]) },
		repeat: { mapValue: { entries: { freq: { stringValue: "day" }, next: { intValue: next }, fired_for: { intValue: next }, last_run: { mapValue: { entries: { at: { intValue: ranAt } } } } } } },
	};
	const agentFields: Record<string, unknown> = { name: { stringValue: "Matcherino Space" }, credentials: { valuesValue: { items: [] } } };
	let cred = { status: "active", service: "matcherino", name: "Matcherino - Sharky", updatedAt: ranAt - 60_000 };
	const posted: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		const filter = Array.isArray(body.filters) ? body.filters[0] : undefined;
		if (url.pathname === "/api/query") return respond(filter?.key === "repeat" ? { records: [{ id: objectId, typeKey: "task", fields }], total: 1 } : { records: [], total: 0 });
		if (url.pathname === "/api/serving") return respond({ [objectId]: { machineId: "test-machine", reason: "pinned", skills: [], candidates: ["test-machine"] } });
		if (url.pathname === `/api/objects/${objectId}`) return respond({ id: objectId, typeKey: "task", fields, blocks: [], deleted: false, createdAt: 0, updatedAt: 0 });
		if (url.pathname === `/api/objects/${agentId}`) return respond({ id: agentId, typeKey: "agent", fields: agentFields, blocks: [], deleted: false, createdAt: 0, updatedAt: Date.now() });
		if (url.pathname === `/api/objects/${credId}`) return respond({ id: credId, typeKey: "credential", fields: { status: { stringValue: cred.status }, service: { stringValue: cred.service }, name: { stringValue: cred.name } }, blocks: [], deleted: false, createdAt: 0, updatedAt: cred.updatedAt });
		if (url.pathname === "/api/mutate") {
			if (body.action === "set_field") fields = { ...fields, [String(body.key)]: body.value };
			if (body.action === "delete_field") fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== body.key));
			const meta = (body.block as { content?: { custom?: { meta?: { text?: string } } } } | undefined)?.content?.custom?.meta;
			if (meta?.text) posted.push(meta.text);
			return respond({ ok: true, id: "message" });
		}
		return respond({ error: `unexpected ${url.pathname}` }, 404);
	}) as typeof fetch;
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served(id) {
			return id === agentId ? { agentId } : undefined;
		},
		async turn() {
			return QUIET;
		},
	});

	// The agent still lists no Matcherino login: nothing to retry.
	expect(await retryUnblockedRuns()).toBe(0);
	expect(fields.run_now).toBeUndefined();

	// Someone adds one: the run is asked for once, and the chat says why.
	agentFields.credentials = { valuesValue: { items: [{ linkValue: { targetId: credId } }] } };
	expect(await retryUnblockedRuns()).toBe(1);
	expect(fields.run_now).toBeDefined();
	expect(posted.some((t) => t.includes('because "Matcherino - Sharky" was added to Matcherino Space'))).toBe(true);

	// Blocked again on the same occurrence: no second automatic retry.
	fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "run_now"));
	expect(await retryUnblockedRuns()).toBe(0);
});

test("a blocked run's Error names the logins to reconnect or add, and reads back as them", async () => {
	const badge = credentialBadge(["Matcherino - Sharky"]);
	expect(parseIssuesBadge(badge)).toEqual({ signedOut: ["Matcherino - Sharky"], missing: [] });
	expect(parseIssuesBadge(missingBadge(["matcherino", "google-account"]))).toEqual({ signedOut: [], missing: ["matcherino", "google-account"] });
	expect(parseIssuesBadge("run failed: boom")).toBeNull();
	// A dead login is the one named first: reconnecting it is what a person does.
	expect(issuesBadge([{ kind: "missing", service: "x" }, { kind: "signed_out", name: "Y" }])).toBe(credentialBadge(["Y"]));
});

test("Stuck holds an open run: never flagged as unfinished, and clearing it asks for the run again", async () => {
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb83";
	const day = 86_400_000;
	const next = Date.now() - 20 * day; // fired weeks ago, held open by Stuck
	let agentName = "";
	let fields: Record<string, unknown> = {
		name: { stringValue: "Lou Fasulo" },
		stuck: { stringValue: "Ping Lou about integrating the bracket into Matcherino" },
		repeat: { mapValue: { entries: { freq: { stringValue: "week" }, interval: { intValue: 2 }, next: { intValue: next }, fired_for: { intValue: next } } } },
	};
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		if (url.pathname === "/api/query") return respond(body.type === "run" ? { records: [], total: 0 } : { records: [{ id: objectId, typeKey: "person", fields }], total: 1 });
		if (url.pathname === "/api/serving") return respond({ [objectId]: { machineId: "test-machine", reason: "pinned", skills: [], candidates: ["test-machine"] } });
		if (url.pathname === `/api/objects/${objectId}`) return respond({ id: objectId, typeKey: "person", fields, blocks: [], deleted: false, createdAt: 0, updatedAt: 0 });
		if (url.pathname === "/api/objects/a9c326b4-89e8-4a37-82c0-3d72a0bc1207") return respond({ id: "a9c326b4-89e8-4a37-82c0-3d72a0bc1207", typeKey: "agent", fields: { name: { stringValue: agentName } }, blocks: [], deleted: false, createdAt: 0, updatedAt: 0 });
		if (url.pathname === "/api/mutate") {
			if (body.action === "set_field") fields = { ...fields, [String(body.key)]: body.value };
			if (body.action === "delete_field") fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== body.key));
			return respond({ ok: true });
		}
		return respond({ error: "unexpected" }, 404);
	}) as typeof fetch;
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served() { return undefined; }, async turn() { return QUIET; } });

	expect(await flagStuckRuns()).toBe(0);
	expect(fields.error).toBeUndefined();

	const chat = (author: string, ts: number, text = "…") => ({ id: `c${ts}`, childrenIds: [], content: { custom: { contentType: "chat", meta: { author, ts: String(ts), text } } } });
	const obj = (blocks: unknown[]) => ({ id: objectId, typeKey: "person", fields: fields as Record<string, never>, blocks: blocks as never[], deleted: false, createdAt: 0, updatedAt: 0 });
	// The agent's own message after getting stuck is not an answer.
	await handleStuckChange(obj([chat("a9c326b4-89e8-4a37-82c0-3d72a0bc1207", 2000)]));
	expect(fields.stuck).toBeDefined();
	// Grant answers in the chat: Stuck clears.
	await handleStuckChange(obj([chat("a9c326b4-89e8-4a37-82c0-3d72a0bc1207", 2000), chat("816854963a03323d816854963a03323d816854963a03323d816854963a03323d", 3000)]));
	expect(fields.stuck).toBeUndefined();
	// ...and with Stuck gone the held run is asked for again.
	await handleStuckChange(obj([]));
	expect(fields.run_now).toBeDefined();
	// Stuck again, answered by a reply that @-asks the object's agent: that chat turn handles it - Stuck clears, no second run.
	fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "run_now"));
	fields.stuck = { stringValue: "Is the white label ready?" };
	fields.agent = { valuesValue: { items: [{ linkValue: { relationKey: "agent", targetId: "a9c326b4-89e8-4a37-82c0-3d72a0bc1207" } }] } };
	agentName = "Lou Agent";
	await handleStuckChange(obj([chat("a9c326b4-89e8-4a37-82c0-3d72a0bc1207", 4000)]));
	await handleStuckChange(obj([chat("816854963a03323d816854963a03323d816854963a03323d816854963a03323d", 5000, "@Lou Agent it shipped")]));
	expect(fields.stuck).toBeUndefined();
	await handleStuckChange(obj([]));
	expect(fields.run_now).toBeUndefined();
	delete fields.agent;
	// Without Stuck, the same open run is flagged as unfinished again.
	fields = Object.fromEntries(Object.entries(fields).filter(([k]) => k !== "run_now"));
	expect(await flagStuckRuns()).toBe(1);
});

test("a minute repeat whose run a restart cut off is finished at boot, so it keeps running", async () => {
	const objectId = "7891d9df-26c7-40b4-9756-947c8c567a55";
	const next = Date.now() - 20 * 3_600_000; // fired, then the harness restarted mid-run
	const fields = { name: { stringValue: "Check messages" }, repeat: { mapValue: { entries: { freq: { stringValue: "minute" }, interval: { intValue: 1 }, next: { intValue: next }, fired_for: { intValue: next } } } } };
	const actions: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		if (url.pathname === "/api/query") return respond(body.type === "run" ? { records: [], total: 0 } : { records: [{ id: objectId, typeKey: "page", fields }], total: 1 });
		if (url.pathname === "/api/serving") return respond({ [objectId]: { machineId: "test-machine", reason: "pinned", skills: [], candidates: ["test-machine"] } });
		if (url.pathname === `/api/objects/${objectId}`) return respond({ id: objectId, typeKey: "page", fields, blocks: [], deleted: false, createdAt: 0, updatedAt: 0 });
		if (url.pathname === "/api/mutate") {
			actions.push(String(body.action));
			return respond({ ok: true });
		}
		return respond({ error: "unexpected" }, 404);
	}) as typeof fetch;
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served() { return undefined; }, async turn() { return QUIET; } });
	expect(actions).toContain("occurrence_complete");
});

test("a push run that fails while the store is down is retried until it gets through: the failure shows on the Error meanwhile, and the run that gets through clears it", async () => {
	const objectId = "5dadce02-0000-4000-8000-000000000001";
	let storeUp = false;
	let error = "";
	const errorWrites: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		if (url.pathname === "/api/query") return respond({ records: [], total: 0 });
		if (url.pathname === `/api/objects/${objectId}`) {
			// The store is down for reads; writes reach it (a crash loop lets some requests through).
			if (!storeUp) throw new TypeError("Unable to connect. Is the computer able to access the url?");
			const fields: Record<string, unknown> = { name: { stringValue: "Check grant@ inbox" }, agent: { valuesValue: { items: [{ stringValue: "agent-served-elsewhere" }] } } };
			if (error) fields.error = { stringValue: error };
			return respond({ id: objectId, typeKey: "task", fields, blocks: [], deleted: false, createdAt: 1, updatedAt: 1 });
		}
		if (url.pathname === "/api/mutate") {
			if (body.object_id === objectId && body.key === "error") {
				if (body.action === "set_field") {
					error = String((body.value as { stringValue?: string }).stringValue ?? "");
					errorWrites.push(error);
				}
				if (body.action === "delete_field") error = "";
			}
			return respond({ ok: true });
		}
		return respond({ error: `unexpected ${url.pathname}` }, 404);
	}) as typeof fetch;
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	// The retry waits a minute or more: run those waits at once.
	const realSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((fn: () => void, ms?: number) => realSetTimeout(fn, (ms ?? 0) >= 60_000 ? 5 : ms)) as typeof setTimeout;
	try {
		await startScheduler({
		async served() { return undefined; }, async turn() { return QUIET; } });
		runNow(objectId, "new mail in grant@");
		for (let i = 0; i < 100 && errorWrites.length === 0; i++) await Bun.sleep(5);
		expect(errorWrites[0]).toStartWith("run failed: Unable to connect");
		expect(error).toStartWith("run failed:");
		storeUp = true;
		for (let i = 0; i < 200 && error !== ""; i++) await Bun.sleep(5);
		expect(error).toBe("");
	} finally {
		globalThis.setTimeout = realSetTimeout;
	}
});

test("the never-finished badge goes as soon as the open run closes, and stays while it is still open", async () => {
	const deletes: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		if (body.action === "delete_field") deletes.push(String(body.object_id));
		return respond({ ok: true });
	}) as typeof fetch;
	const badged = (id: string, entries: Record<string, { intValue: number }>) => ({
		id,
		typeKey: "task",
		fields: { error: { stringValue: `${STUCK_BADGE}the Oct 17 at 9:00 AM run is still open` }, repeat: { mapValue: { entries } } },
		blocks: [],
		deleted: false,
		createdAt: 1,
		updatedAt: 1,
	});
	// Still open: fired for the occurrence that is next.
	await clearFinishedStuck(badged("open", { next: { intValue: 1000 }, fired_for: { intValue: 1000 } }));
	// Completed: the schedule moved on, nothing fired for the new next.
	await clearFinishedStuck(badged("done", { next: { intValue: 2000 }, fired_for: { intValue: 1000 } }));
	expect(deletes).toEqual(["done"]);
});

test("an agent finishing cleanly on an object shows it working: a stuck run is closed and automatic errors go, a person's note stays", async () => {
	const writes: Array<{ action: string; id: string }> = [];
	const objects: Record<string, Record<string, unknown>> = {
		stuck: { error: { stringValue: `${STUCK_BADGE}the Oct 17 at 9:00 AM run is still open` }, repeat: { mapValue: { entries: { next: { intValue: 1000 }, fired_for: { intValue: 1000 } } } } },
		failed: { error: { stringValue: "run failed: anthropic 401" } },
		person: { error: { stringValue: "Waiting on legal - do not run" } },
	};
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
		if (url.pathname.startsWith("/api/objects/")) return respond({ id, typeKey: "task", fields: objects[id], blocks: [], deleted: false, createdAt: 1, updatedAt: 1 });
		writes.push({ action: String(body.action), id: String(body.object_id) });
		return respond({ ok: true });
	}) as typeof fetch;
	for (const id of Object.keys(objects)) await settleObject(id);
	expect(writes).toEqual([
		{ action: "occurrence_complete", id: "stuck" },
		{ action: "delete_field", id: "stuck" },
		{ action: "delete_field", id: "failed" },
	]);
});

/** A store of repeating objects, agents and computers; records error writes. Objects in `dropWrites` never keep a write (a broken or lagging store). */
function unservedDag(objects: Record<string, Record<string, unknown>>, agents: Record<string, { name: string; served_by?: string }>, computers: string[], dropWrites: ReadonlySet<string> = new Set()) {
	invalidateServing();
	const writes: Array<{ action: string; id: string; text?: string }> = [];
	const row = (id: string, typeKey: string, fields: Record<string, unknown>) => ({ id, typeKey, fields, blocks: [], deleted: false, createdAt: 1, updatedAt: 1 });
	const agentRow = (id: string) => row(id, "agent", { name: { stringValue: agents[id].name }, ...(agents[id].served_by ? { served_by: { stringValue: agents[id].served_by } } : {}) });
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		if (url.pathname === "/api/query") {
			const records =
				body.type === "machine" ? computers.map((m) => row(`computer-${m}`, "machine", { machine_id: { stringValue: m } }))
				: body.type === "agent" ? Object.keys(agents).map(agentRow)
				: Object.entries(objects).map(([id, fields]) => row(id, "task", fields));
			return respond({ records, total: records.length });
		}
		if (url.pathname.startsWith("/api/objects/")) {
			const id = decodeURIComponent(url.pathname.split("/").pop() ?? "");
			if (agents[id]) return respond(agentRow(id));
			return objects[id] ? respond(row(id, "task", objects[id])) : respond({ error: "not found" }, 404);
		}
		const v = (body.value as { stringValue?: string } | undefined)?.stringValue;
		writes.push({ action: String(body.action), id: String(body.object_id), ...(v ? { text: v } : {}) });
		const target = objects[String(body.object_id)];
		if (dropWrites.has(String(body.object_id))) return respond({ ok: true });
		if (body.action === "set_field") target.error = body.value;
		if (body.action === "delete_field") delete target.error;
		return respond({ ok: true });
	}) as typeof fetch;
	return writes;
}

const repeating = (agentIds: string[], extra: Record<string, unknown> = {}) => ({
	repeat: { mapValue: { entries: { next: { intValue: 1000 } } } },
	agent: { valuesValue: { items: agentIds.map((targetId) => ({ linkValue: { relationKey: "agent", targetId } })) } },
	...extra,
});

test("a repeat whose only agent has no Served by says so on its Error, and the badge goes once the agent is served", async () => {
	const objects = { inbox: repeating(["ann"]) };
	const agents: Record<string, { name: string; served_by?: string }> = { ann: { name: "Ann" } };
	let writes = unservedDag(objects, agents, ["mac-1"]);
	expect(await flagUnservedRepeats()).toBe(1);
	expect(writes).toEqual([{ action: "set_field", id: "inbox", text: `${UNSERVED_BADGE}no computer runs Ann - set Served by on it` }]);

	// Every computer may look again: the same text is not written twice.
	writes.length = 0;
	expect(await flagUnservedRepeats()).toBe(1);
	expect(writes).toEqual([]);

	// Pinned to a computer that does not exist: still runs nowhere.
	agents.ann.served_by = "gone-machine";
	expect(await flagUnservedRepeats()).toBe(1);
	expect(writes).toEqual([]);

	agents.ann.served_by = "mac-1";
	writes = unservedDag(objects, agents, ["mac-1"]);
	expect(await flagUnservedRepeats()).toBe(0);
	expect(writes).toEqual([{ action: "delete_field", id: "inbox" }]);
});

test("one served agent of two is enough: no not-served badge", async () => {
	const writes = unservedDag({ report: repeating(["ann", "bob"]) }, { ann: { name: "Ann" }, bob: { name: "Bob", served_by: "mac-1" } }, ["mac-1"]);
	expect(await flagUnservedRepeats()).toBe(0);
	expect(writes).toEqual([]);
	expect(unservedBadge([{ name: "Ann", pin: "" }, { name: "Bob", pin: "" }], new Set())).toBe(`${UNSERVED_BADGE}no computer runs Ann and Bob - set Served by on them`);
});

test("the not-served badge never overwrites another Error, and a repeat with no agents - or only links to non-agents - gets none", async () => {
	const objects = {
		person: repeating(["ann"], { error: { stringValue: "Waiting on legal - do not run" } }),
		stuck: repeating(["ann"], { error: { stringValue: `${STUCK_BADGE}the Oct 17 at 9:00 AM run is still open` } }),
		lonely: repeating([]),
		// Its Agent links a plain object, not an agent: still no agents.
		notAnAgent: repeating(["lonely"]),
	};
	const writes = unservedDag(objects, { ann: { name: "Ann" } }, ["mac-1"]);
	await flagUnservedRepeats();
	for (const id of Object.keys(objects)) await checkUnserved({ id, typeKey: "task", fields: objects[id as keyof typeof objects] as never, blocks: [], deleted: false, createdAt: 1, updatedAt: 1 });
	expect(writes).toEqual([]);
});

test("a repeat that stops (or loses its agents) drops its not-served badge on its own change", async () => {
	const badge = { error: { stringValue: `${UNSERVED_BADGE}no computer runs Ann - set Served by on it` } };
	const objects: Record<string, Record<string, unknown>> = { cleared: { ...badge }, noAgents: repeating([], badge) };
	const writes = unservedDag(objects, { ann: { name: "Ann" } }, ["mac-1"]);
	for (const id of Object.keys(objects)) await checkUnserved({ id, typeKey: "task", fields: objects[id] as never, blocks: [], deleted: false, createdAt: 1, updatedAt: 1 });
	expect(writes).toEqual([{ action: "delete_field", id: "cleared" }, { action: "delete_field", id: "noAgents" }]);
});

test("an object whose write doesn't read back is not written again on every look: no write storm", async () => {
	// "Get recent Fansly messages": its writes never stuck, every write was a change
	// event, every event a re-check - thousands of writes queued the whole store.
	const objects = { broken: repeating(["ann"]) };
	const writes = unservedDag(objects, { ann: { name: "Ann" } }, ["mac-1"], new Set(["broken"]));
	for (let i = 0; i < 5; i++) {
		await checkUnserved({ id: "broken", typeKey: "task", fields: objects.broken as never, blocks: [], deleted: false, createdAt: 1, updatedAt: 1 });
		await flagUnservedRepeats();
	}
	expect(writes).toEqual([{ action: "set_field", id: "broken", text: `${UNSERVED_BADGE}no computer runs Ann - set Served by on it` }]);
});

test("a repeating query's run hands the agent its Repeat picked what it holds now, with each object's properties, ahead of its Repeat instructions", async () => {
	const now = Date.now();
	const viewId = "5a1f0c2e-0000-4000-8000-0000000000aa";
	const channelId = "34e8f017-dfd1-4062-abaf-f7574f2b5176";
	const agentId = "856fcc37-9ad6-43e8-a1d8-5ee236699183";
	// First on the guest list, but not the one the Repeat picked.
	const spaceAgent = "79d8beb8-2ec6-463c-aae7-c5d7c7103295";
	const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		calls.push({ path: url.pathname, body });
		if (url.pathname === "/api/channels") return respond([{ id: channelId, name: "Matcherino" }]);
		if (url.pathname === "/api/query") {
			const filter = Array.isArray(body.filters) ? (body.filters[0] as Record<string, unknown>) : undefined;
			if (body.type === "machine" || body.type === "relation") return respond({ records: [], total: 0 });
			// Link targets, named for the listing.
			if (filter?.key === "id") return respond({ records: [{ id: spaceAgent, typeKey: "agent", name: "Matcherino Space", fields: {} }], total: 1 });
			if (filter?.key === "repeat") {
				return respond({ records: [{ id: viewId, typeKey: "query", fields: { repeat: { mapValue: { entries: { next: { intValue: now - 1000 } } } } } }], total: 1 });
			}
			// The view's own run: its setId.
			if (body.setId === viewId) {
				return respond({
					records: [
						{ id: "email-1", typeKey: "email", fields: { name: { stringValue: "Refund please" }, stage: { stringValue: "New" }, owner: { linkValue: { relationKey: "owner", targetId: spaceAgent } } } },
						{ id: "email-2", typeKey: "email", fields: { name: { stringValue: "Where is my payout" } } },
					],
					total: 2,
				});
			}
			return respond({ records: [], total: 0 });
		}
		if (url.pathname === "/api/serving") {
			const ids = (body.objectIds as string[]) ?? [];
			return respond(Object.fromEntries(ids.map((id) => [id, { machineId: "test-machine", reason: "agent", skills: [], candidates: ["test-machine"] }])));
		}
		if (url.pathname === `/api/objects/${viewId}`) {
			return respond({
				id: viewId,
				typeKey: "query",
				fields: {
					channel: { stringValue: channelId },
					name: { stringValue: "Needs Attention" },
					agent: { valuesValue: { items: [{ stringValue: spaceAgent }, { stringValue: agentId }] } },
					assignee: { stringValue: agentId },
					viewRelations: { valuesValue: { items: [{ mapValue: { entries: { key: { stringValue: "name" } } } }, { mapValue: { entries: { key: { stringValue: "stage" } } } }, { mapValue: { entries: { key: { stringValue: "owner" } } } }] } },
					repeat: { mapValue: { entries: {} } },
					repeat_instructions: { stringValue: "Triage each one." },
				},
				blocks: [],
				deleted: false,
				createdAt: now,
				updatedAt: now,
			});
		}
		if (url.pathname === `/api/objects/${agentId}`) return respond({ id: agentId, typeKey: "agent", fields: {}, blocks: [], deleted: false, createdAt: now, updatedAt: now });
		if (url.pathname === "/api/mutate") return respond({ ok: true, id: "message" });
		return respond({ records: [], total: 0 });
	}) as typeof fetch;
	const turns: string[] = [];
	const turnDone = waitForTurnEnd();
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served(id) {
			return { agentId: id };
		},
		async turn(id) {
			turns.push(id);
			return QUIET;
		},
	});
	await turnDone;
	const text = calls.map((c) => blockOf(c.body)).find((b) => b?.content.custom)?.content.custom?.meta.text ?? "";
	expect(text).toContain('"Needs Attention" holds 2 objects right now, each with its properties:');
	expect(turns).toEqual([agentId]);
	expect(text).toContain("- Refund please (email, id email-1) - stage: New; owner: Matcherino Space");
	expect(text.indexOf("Where is my payout")).toBeLessThan(text.indexOf("Triage each one."));
});

test("a run with no Repeat instructions does not happen: no turn, its Error says why, the occurrence moves on", async () => {
	const now = Date.now();
	const objectId = "9c1d0e2f-0000-4000-8000-0000000000bb";
	const agentId = "856fcc37-9ad6-43e8-a1d8-5ee236699183";
	const next = now - 1000;
	const calls: Array<{ path: string; body: Record<string, unknown> }> = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		calls.push({ path: url.pathname, body });
		const filter = Array.isArray(body.filters) ? (body.filters[0] as Record<string, unknown>) : undefined;
		if (url.pathname === "/api/query") {
			if (filter?.key === "repeat") return respond({ records: [{ id: objectId, typeKey: "person", fields: { repeat: { mapValue: { entries: { next: { intValue: next } } } } } }], total: 1 });
			return respond({ records: [], total: 0 });
		}
		if (url.pathname === "/api/serving") {
			const ids = (body.objectIds as string[]) ?? [];
			return respond(Object.fromEntries(ids.map((id) => [id, { machineId: "test-machine", reason: "agent", skills: [], candidates: ["test-machine"] }])));
		}
		if (url.pathname === `/api/objects/${objectId}`) {
			return respond({
				id: objectId,
				typeKey: "person",
				fields: {
					name: { stringValue: "Lou Fasulo" },
					agent: { valuesValue: { items: [{ stringValue: agentId }] } },
					repeat: { mapValue: { entries: { next: { intValue: next }, fired_for: { intValue: next } } } },
				},
				// A person's notes: not what a run should do.
				blocks: [{ id: "b1", childrenIds: [], content: { text: { text: "Met at GDC; prefers email.", style: 0 } } }],
				deleted: false,
				createdAt: now,
				updatedAt: now,
			});
		}
		if (url.pathname === "/api/mutate") return respond({ ok: true });
		return respond({ records: [], total: 0 });
	}) as typeof fetch;
	const turns: string[] = [];
	const turnDone = waitForTurnEnd();
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served(id) {
			return id === agentId ? { agentId: id } : undefined;
		},
		async turn(id) {
			turns.push(id);
			return QUIET;
		},
	});
	await turnDone;
	const mutations = calls.filter((c) => c.path === "/api/mutate").map((c) => c.body);
	expect(turns).toEqual([]);
	expect(mutations.some((m) => m.action === "block_add")).toBe(false);
	const badge = mutations.find((m) => m.action === "set_field" && m.key === "error")?.value as { stringValue: string } | undefined;
	expect(badge?.stringValue.startsWith(NO_INSTRUCTIONS_BADGE)).toBe(true);
	expect((mutations.find((m) => m.action === "run_record")?.run as Record<string, unknown>)?.error).toBe(badge?.stringValue);
	expect(mutations.some((m) => m.action === "occurrence_complete")).toBe(true);
});

test("an open run whose agent said a login needs reconnecting retries itself once that login is reconnected", async () => {
	const objectId = "0b6c86a7-7063-4dcd-81d8-3c5707bbeb84";
	const agentId = "856fcc37-9ad6-43e8-a1d8-5ee236699184";
	const credId = "c0ffee00-0000-4000-8000-000000000002";
	const ranAt = Date.now() - 3_600_000;
	const next = ranAt - 1000;
	let fields: Record<string, unknown> = {
		name: { stringValue: "Update Featured Tournaments" },
		agent: { valuesValue: { items: [{ stringValue: agentId }] } },
		error: { stringValue: `${STUCK_BADGE}the Dec 12 at 6:19 PM run is still open, so this hasn't run since. Last message: "Matcherino - Sharky needs Reconnect". Fix that, then Retry run (under Repeat) or Skip this run.` },
		repeat: { mapValue: { entries: { freq: { stringValue: "day" }, next: { intValue: next }, fired_for: { intValue: next }, last_run: { mapValue: { entries: { at: { intValue: ranAt } } } } } } },
	};
	const agentFields: Record<string, unknown> = { name: { stringValue: "Matcherino Space" }, credentials: { valuesValue: { items: [{ linkValue: { targetId: credId } }] } } };
	let cred = { status: "needs_auth", updatedAt: ranAt - 60_000 };
	const posted: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
		const filter = Array.isArray(body.filters) ? body.filters[0] : undefined;
		if (url.pathname === "/api/query") return respond(filter?.key === "repeat" ? { records: [{ id: objectId, typeKey: "task", fields }], total: 1 } : { records: [], total: 0 });
		if (url.pathname === "/api/serving") return respond({ [objectId]: { machineId: "test-machine", reason: "pinned", skills: [], candidates: ["test-machine"] } });
		if (url.pathname === `/api/objects/${objectId}`) return respond({ id: objectId, typeKey: "task", fields, blocks: [], deleted: false, createdAt: 0, updatedAt: 0 });
		if (url.pathname === `/api/objects/${agentId}`) return respond({ id: agentId, typeKey: "agent", fields: agentFields, blocks: [], deleted: false, createdAt: 0, updatedAt: Date.now() });
		if (url.pathname === `/api/objects/${credId}`) return respond({ id: credId, typeKey: "credential", fields: { status: { stringValue: cred.status }, service: { stringValue: "matcherino" }, name: { stringValue: "Matcherino - Sharky" } }, blocks: [], deleted: false, createdAt: 0, updatedAt: cred.updatedAt });
		if (url.pathname === "/api/mutate") {
			if (body.action === "set_field") fields = { ...fields, [String(body.key)]: body.value };
			const meta = (body.block as { content?: { custom?: { meta?: { text?: string } } } } | undefined)?.content?.custom?.meta;
			if (meta?.text) posted.push(meta.text);
			return respond({ ok: true, id: "message" });
		}
		return respond({ error: `unexpected ${url.pathname}` }, 404);
	}) as typeof fetch;
	await writeFile(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	await startScheduler({
		async served(id) {
			return id === agentId ? { agentId } : undefined;
		},
		async turn() {
			return QUIET;
		},
	});

	// Still signed out: nothing to retry.
	expect(await retryUnblockedRuns()).toBe(0);
	// Reconnected after the run: it is asked for once, and the chat says why.
	cred = { status: "active", updatedAt: Date.now() };
	expect(await retryUnblockedRuns()).toBe(1);
	expect(fields.run_now).toBeDefined();
	expect(posted.some((t) => t.includes('because "Matcherino - Sharky" was reconnected'))).toBe(true);
});
