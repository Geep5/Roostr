/** shell_exec's runner (tool-harness.ts sh): it answers when the command ends, whatever it left running. */
import { expect, test } from "bun:test";
import { sh } from "./tool-harness";

test("a command that leaves a process holding its output answers when it ends, with what it printed", async () => {
	const started = Date.now();
	const run = await sh("echo before; sleep 20 & echo after", undefined, 60_000, new AbortController().signal, 500);
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(run.exitCode).toBe(0);
	expect(run.stdout).toBe("before\nafter\n");
	expect(run.stderr).toContain("still running");
});

test("a plain command's output comes back whole, without a note", async () => {
	const run = await sh("printf 'a\\nb'; echo oops >&2; exit 3", undefined, 60_000, new AbortController().signal);
	expect(run).toEqual({ exitCode: 3, stdout: "a\nb", stderr: "oops\n" });
});

test("past its time limit a command is stopped with everything it started - nothing runs on orphaned", async () => {
	const started = Date.now();
	const run = await sh("sleep 31.5; echo never", undefined, 500, new AbortController().signal, 500);
	expect(Date.now() - started).toBeLessThan(5_000);
	expect(run.stdout).toBe("");
	expect(run.stderr).toContain("ran longer than");
	await Bun.sleep(200);
	expect(Bun.spawnSync(["pgrep", "-f", "sleep 31.5"]).stdout.toString().trim()).toBe("");
});
