/**
 * Runs (runs.ts) against a real daemon (a temporary vault) and the mock
 * model: a day repeat's occurrence fires, its agent answers in the Run's
 * own chat, the Run waits for the occurrence to finish, a Retry continues
 * that same Run, and finishing the occurrence finishes it.
 *
 * The scheduler runs in its own `bun` process: ./api reads GLON_API when it
 * loads, and the test files of one run share their modules.
 */

import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const BIN = process.env.GLON_ODIN_BIN ?? resolve(import.meta.dir, "../../glon-odin");
const root = mkdtempSync(join(tmpdir(), "roostr-runs-"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A free local port. */
function freePort(): number {
	const server = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
	const port = server.port;
	server.stop(true);
	return port;
}

/**
 * In a fresh process against the daemon: a space, a mock-model agent served
 * by this computer, and a task repeating daily whose occurrence is due. The
 * scheduler starts (the occurrence fires), then Retry run, then the
 * occurrence is completed; the task's Runs after each step, the Run's chat
 * and the agent's own page.
 */
const SCRIPT = `
const api = await import(${JSON.stringify(join(import.meta.dir, "api.ts"))});
const schedule = await import(${JSON.stringify(join(import.meta.dir, "schedule.ts"))});
const runner = await import(${JSON.stringify(join(import.meta.dir, "runner.ts"))});
const conv = await import(${JSON.stringify(join(import.meta.dir, "conv.ts"))});
// A real daemon process starting: nothing to await but its API answering, so this polls (bounded).
for (const deadline = Date.now() + 30_000; ; await Bun.sleep(100)) {
	if (await api.queryAll({ type: "agent" }).then(() => true, () => false)) break;
	if (Date.now() > deadline) throw new Error("the test daemon did not start");
}
const { id: space } = await api.mutate("channel_create", { name: "Runs" });
const { id: agent } = await api.createObject("Report Agent", "agent", { channel: api.sv(space), model: api.lv(["mock"]), served_by: api.sv("test-machine") });
const { id: task } = await api.createObject("Daily report", "task", {
	channel: api.sv(space),
	agent: { valuesValue: { items: [{ linkValue: { relationKey: "agent", targetId: agent } }] } },
	repeat_instructions: api.sv("Write the daily report."),
});
await api.mutate("repeat_set", { object_id: task, rule: { freq: "day", interval: 1, weekdays: [], monthly: "date", times: [540], tz: "UTC", window: [0, 1439] }, now_ms: Date.now(), tz_offset_min: 0 });
// Its occurrence is due now.
const rule = (await api.fetchObject(task)).fields.repeat.mapValue.entries;
const due = Date.now() - 60_000;
await api.setField(task, "repeat", { mapValue: { entries: { ...rule, next: { intValue: due } } } });

const runs = async () => (await api.queryAll({ type: "run", filters: [{ key: "run_of", condition: "in", value: [task] }] })).map((r) => ({ id: r.id, name: r.fields.name?.stringValue, status: r.fields.run_status?.valuesValue?.items?.[0]?.stringValue, occurrence: r.fields.run_occurrence?.intValue, finished: r.fields.run_finished?.intValue, result: r.fields.run_result?.stringValue ?? "", runBy: r.fields.run_agent?.valuesValue?.items?.[0]?.linkValue?.targetId, guests: r.fields.agent ?? null }));
// The host index.ts wires: the agent answering the Run's chat.
const host = {
	async served(id) { return id === agent ? { agentId: id } : undefined; },
	async turn(agentId, runId, systemSuffix) {
		try {
			const { reply, conversation } = await runner.answerRun(agentId, runId, { systemSuffix, a2aTurn: true });
			return { error: "", reply, conversation };
		} catch (err) {
			return { error: err instanceof Error ? err.message : String(err), reply: "", conversation: "" };
		}
	},
};

let ended = schedule.waitForTurnEnd();
await schedule.startScheduler(host);
await ended;
const fired = await runs();
const runId = fired[0]?.id;
const runPage = (await api.fetchObject(runId)).blocks.flatMap((b) => (b.content.text ? [b.content.text.text] : []));
const types = (await api.queryAll({ type: "type", filters: [{ key: "channel", condition: "equal", value: space }] })).filter((t) => t.fields.key?.stringValue === "run").map((t) => t.fields.layout?.stringValue);

// Retry run: the occurrence is still open, so Run now retries it.
ended = schedule.waitForTurnEnd();
await api.setField(task, "run_now", { mapValue: { entries: { at: { intValue: Date.now() } } } });
await schedule.handleRunRequest(await api.fetchObject(task));
await ended;
const retried = await runs();

// The agent's occurrence_complete (what the tool sends), then the change the harness routes to settleRuns.
await api.mutate("occurrence_complete", { object_id: task, now_ms: Date.now(), tz_offset_min: 0 });
await schedule.settleRuns(await api.fetchObject(task));
const completed = await runs();

// An object's chat messages: in its discussion (what people see), or in all its threads.
const chat = async (id, thread) => (thread ? conv.convBlocks(await api.fetchObject(id), thread).map((row) => row.block) : (await api.fetchObject(id)).blocks).filter((b) => b.content.custom?.contentType === "chat").map((b) => ({ author: b.content.custom.meta.author, text: b.content.custom.meta.text, origin: b.content.custom.meta.origin ?? "" }));
console.log(JSON.stringify({ agent, due, fired, runPage, types, retried, completed, runChat: await chat(runId, conv.HUMAN_THREAD), taskChat: await chat(task, conv.HUMAN_THREAD), agentChat: await chat(agent) }));
schedule.resetScheduler();
process.exit(0);
`;

test.skipIf(!existsSync(BIN))("a day repeat's Run: the turn in its own chat, Waiting until the occurrence completes, the same Run on Retry, then Done", async () => {
	const port = freePort();
	writeFileSync(join(root, "harness.json"), JSON.stringify({ version: 1, agents: [], machineId: "test-machine" }));
	const env = { ...process.env, GLON_DATA: root, GLON_API: `http://127.0.0.1:${port}`, GLON_RECORDS: "1" };
	const daemon = Bun.spawn([BIN, "serve", String(port)], { env, stdout: "ignore", stderr: "ignore" });
	try {
		const run = Bun.spawn(["bun", "-e", SCRIPT], { env, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
		expect(code, err).toBe(0);
		const r = JSON.parse(out.trim().split("\n").pop() ?? "{}");
		// The occurrence fired: one Run, its agent's, of that occurrence - Waiting, since a day repeat finishes only when marked done.
		expect(r.fired).toHaveLength(1);
		// Run by its agent, never on its guest list (`agent`): deleting a Run must not take the agent with it.
		expect(r.fired[0]).toMatchObject({ status: "Waiting", occurrence: r.due, runBy: r.agent, guests: null });
		expect(r.fired[0].name).toStartWith("Daily report · ");
		expect(r.fired[0].finished).toBeUndefined();
		expect(r.fired[0].result).toStartWith("mock reply:");
		// Its page is the plan; the space has the Run type.
		expect(r.runPage.slice(0, 2)).toEqual(["Plan", "Write the daily report."]);
		expect(r.types).toEqual(["task"]);
		// Retry continues that same Run: Waiting again, no second Run.
		expect(r.retried).toHaveLength(1);
		expect(r.retried[0]).toMatchObject({ id: r.fired[0].id, status: "Waiting", runBy: r.agent, guests: null });
		// The occurrence completed: its Run is Done, with when.
		expect(r.completed).toHaveLength(1);
		expect(r.completed[0]).toMatchObject({ id: r.fired[0].id, status: "Done" });
		expect(r.completed[0].finished).toBeGreaterThan(r.due);
		// Both turns happened in the Run's chat: each scheduler message, then the agent's answer.
		const authors = r.runChat.map((m: { author: string }) => (m.author === r.agent ? "agent" : m.author));
		expect(authors).toEqual(["scheduler", "agent", "scheduler", "agent"]);
		expect(r.runChat[0]).toMatchObject({ origin: "schedule" });
		expect(r.runChat[0].text).toContain("Write the daily report.");
		expect(r.runChat[2].text).toContain("Retry of");
		// The task's own chat shows each answer, linking the Run.
		expect(r.taskChat.filter((m: { author: string }) => m.author === r.agent).map((m: { text: string }) => m.text.includes(`(/app/object/${r.fired[0].id})`))).toEqual([true, true]);
		// The agent's own page holds no transcript of the run.
		expect(r.agentChat).toEqual([]);
	} finally {
		daemon.kill();
	}
}, 90_000);
