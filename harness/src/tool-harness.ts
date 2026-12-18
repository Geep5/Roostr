/**
 * The harness's side of a tool's calls back to it (tool-sdk.ts HarnessApi):
 * what a Tool's code can only ask for, because only the harness running the
 * turn has it - the agent's grants and Project folder, this computer's shell
 * and browser and capability ledger, the agent's credentials' secrets, its
 * subagents, whether its turn is a top-level one. `harnessFor(ctx)` answers
 * one run's calls (tool-host.ts carries them) for that run's agent and turn:
 * nothing a tool passes names another agent, and every check here holds
 * whatever the tool's code says - the shell and the web only for an agent
 * whose Tools list them (tools.ts GATED_TOOLS), agent_ask only from a
 * top-level turn, a credential only the agent's own, and its secrets stay
 * here: a page or an API answer comes back with them blanked out.
 */
import { flagAgent } from "./agent-errors";
import { fetchObject, setField, str, sv, type AgentEndpoint, type AgentMessage } from "./api";
import { credentialPageAction, LOGIN_WALL } from "./browser";
import { fetchCapabilities } from "./capabilities";
import { requestCapability } from "./capability-messages";
import { agentSubject } from "./conv";
import { noteCredentialIssue } from "./credential-issues";
import { agentCredential, CredentialMissing, CredentialNotConnected, requestCredentialCheck, type AgentCredential } from "./credential-objects";
import { actionsOf, blankSecrets, blankSecretsDeep, secretList } from "./credentials";
import { serverOf } from "./machine";
import { sendMessage } from "./mailbox";
import { credentialActions, credentialApis } from "./extensions";
import { queryPostgres, rowLimit, urlSecrets, type SqlResult } from "./sql";
import { fileHoldup, skillReady } from "./skillmgr";
import { listSkills } from "./skills";
import { scoreWithSkill } from "./jev";
import { browserAct } from "./pass-browser";
import { browserOnComputer } from "./remote-browser";
import { machineId } from "./roster";
import type { HarnessServe } from "./tool-host";
import type { AskMessage, CredentialAnswer, HarnessApi, HarnessMethod, ShellRun } from "./tool-sdk";
import type { ToolContext } from "./tools";

const SHELL_TIMEOUT_MS = 5 * 60 * 1000;
/** What a tool gets of each stream of a shell command: its last 256 KB. */
const SHELL_STREAM_CAP = 256 * 1024;
const WEB_PAGE_TIMEOUT_MS = 60_000;
/** What a tool gets of a rendered page's HTML. */
const WEB_PAGE_CAP = 2_000_000;
const METHODS: Readonly<Record<string, true>> = { GET: true, POST: true, PUT: true, PATCH: true, DELETE: true };

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** A text argument as the tool's process sent it, or the call is refused. */
function textArg(value: unknown, what: string): string {
	if (typeof value !== "string") throw new Error(`${what} must be text`);
	return value;
}

/** A gated built-in's power, refused to an agent whose Tools don't list it; an internal run (no toolset: a check, a test) has them all. */
function requireGrant(ctx: ToolContext, tool: string): void {
	if (ctx.toolset && !ctx.toolset.granted.has(tool)) throw new Error(`${tool} is not one of your tools - your Tools don't list it, so this computer won't do that for you.`);
}

function shq(v: string): string {
	return `'${v.replace(/'/g, `'\''`)}'`;
}

/** After a command ends, how long its output may still arrive: a process it left running can hold the pipes open forever. */
const OUTPUT_GRACE_MS = 3000;

/** A stream read as it arrives: what came so far, whether it ended, and a stop. */
function collect(stream: ReadableStream<Uint8Array>): { ended: Promise<void>; text: () => string; stop: () => void } {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	const ended = (async () => {
		for (;;) {
			const { value, done } = await reader.read();
			if (done) return;
			text += decoder.decode(value, { stream: true });
		}
	})().catch(() => {});
	return { ended, text: () => text, stop: () => void reader.cancel().catch(() => {}) };
}

/** `pid` and every process under it, children first found by `pgrep -P`. */
function processTree(pid: number): number[] {
	const out = Bun.spawnSync(["pgrep", "-P", String(pid)]).stdout.toString();
	const children = out.split("\n").map(Number).filter((n) => Number.isInteger(n) && n > 0);
	return [...children.flatMap(processTree), pid];
}

/** Stop `pid` and everything it started (a stopped shell's children would run on, orphaned). */
function stopTree(pid: number): void {
	for (const p of processTree(pid)) {
		try {
			process.kill(p, "SIGKILL");
		} catch {
			// Already gone.
		}
	}
}

/**
 * `sh -lc command` in `cwd`. Past `timeoutMs`, or when the run ends, the command and every
 * process it started are stopped. It answers once the command ends: a process the command
 * left running on purpose (a server, a `&` job) that still holds its output doesn't keep the
 * agent waiting - it is left running and the answer says so.
 */
export async function sh(command: string, cwd: string | undefined, timeoutMs: number, signal: AbortSignal, graceMs = OUTPUT_GRACE_MS): Promise<ShellRun> {
	const proc = Bun.spawn(["sh", "-lc", command], { cwd, stdout: "pipe", stderr: "pipe" });
	let stopped = "";
	const stop = (why: string) => {
		stopped ||= why;
		stopTree(proc.pid);
	};
	const limit = setTimeout(() => stop(`[stopped: the command ran longer than ${Math.round(timeoutMs / 1000)}s - it and everything it started were stopped]`), timeoutMs);
	const aborted = () => stop("[stopped: the run ended]");
	if (signal.aborted) aborted();
	else signal.addEventListener("abort", aborted, { once: true });
	const out = collect(proc.stdout);
	const err = collect(proc.stderr);
	const exitCode = await proc.exited;
	clearTimeout(limit);
	signal.removeEventListener("abort", aborted);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const drained = await Promise.race([Promise.all([out.ended, err.ended]).then(() => true), new Promise<false>((r) => (timer = setTimeout(() => r(false), graceMs)))]);
	clearTimeout(timer);
	const notes = [stopped];
	if (!drained) {
		out.stop();
		err.stop();
		notes.push("[the command finished, but a process it started is still running and holding its output; it was left running]");
	}
	const note = notes.filter(Boolean).join("\n");
	return { exitCode, stdout: out.text(), stderr: [err.text(), note].filter(Boolean).join(err.text().endsWith("\n") || !err.text() ? "" : "\n") };
}

// ── Capability holdups ───────────────────────────────────────────
//
// A capability failure files a holdup in the machine ledger (Machine panel)
// and tells the agent the truth, so it can answer honestly instead of
// inventing a coordinator.

/**
 * Why the serving rule left this object here without the capability, if
 * that is the case: a human pin to a machine that lacks it, or no machine
 * having it at all. Empty otherwise (the object never required it).
 */
async function resolutionNote(capability: string, ctx: ToolContext): Promise<string> {
	if (!ctx.boundObject) return "";
	const s = await serverOf(ctx.boundObject).catch(() => null);
	if (!s || !s.skills.includes(capability)) return "";
	if (s.reason === "pinned-uncapable") return ` (serving: pinned-uncapable - the object is pinned to this machine, which lacks ${capability})`;
	if (s.reason === "unsatisfied") return ` (serving: unsatisfied - no machine has ${capability})`;
	return "";
}

/** File a holdup with best-effort agent/object names; never throws. */
export async function fileCapabilityHoldup(capability: string, error: string, ctx: ToolContext): Promise<void> {
	let agentName = ctx.agentId.slice(0, 8);
	let objectId = ctx.boundObject ?? "";
	let objectName = "";
	try {
		const agent = await fetchObject(ctx.agentId);
		agentName = str(agent.fields, "name") || agentName;
		if (objectId) objectName = str((await fetchObject(objectId)).fields, "name");
	} catch {
		/* names are cosmetic */
	}
	try {
		await fileHoldup({ capability, agentId: ctx.agentId, agentName, objectId, objectName, error: error + (await resolutionNote(capability, ctx)) });
	} catch {
		/* the ledger must never break the turn */
	}
	// The same problem lands on the object's Error badge (prefix "needs
	// <cap>:" - clearing the holdup clears exactly this).
	if (ctx.boundObject) {
		try {
			await setField(ctx.boundObject, "error", sv(`needs ${capability}: ${error}`.slice(0, 300)));
		} catch {
			/* badge must never break the turn */
		}
	}
	// And on the agent: the one that couldn't do the work.
	await flagAgent(ctx.agentId, `needs ${capability}: ${error}`);
}

// ── Credentials ─────────────────────────────────────────────────

/**
 * The run's credential for `service` (the one named `pick` - its name or
 * id - when given), or why it can't be used; one that is signed out is noted
 * for the run's badge (credential-issues.ts). An import page's own Check
 * first signs in with the credentials its page lists (`credentialsFrom`),
 * then with its agent's; a run with no agent uses its object's, as an agent
 * would; a turn only ever uses its agent's own.
 */
async function credentialFor(ctx: ToolContext, service: string, pick = ""): Promise<{ ok: true; cred: AgentCredential } | { ok: false; error: string }> {
	if (ctx.credentialsFrom) {
		try {
			return { ok: true, cred: await agentCredential(await fetchObject(ctx.credentialsFrom), service, pick) };
		} catch (error) {
			// The page lists none for this service: its agent's, below. One it lists but can't use is the answer.
			if (!(error instanceof CredentialMissing) || !ctx.agentId) return { ok: false, error: errorText(error) };
		}
	}
	const holder = ctx.agentId || ctx.boundObject || "";
	try {
		if (!holder) throw new CredentialMissing("This run has no agent and no object to take a credential from.");
		return { ok: true, cred: await agentCredential(await fetchObject(holder), service, pick) };
	} catch (error) {
		if (ctx.agentId && error instanceof CredentialNotConnected) noteCredentialIssue(ctx.agentId, { kind: "signed_out", name: error.credentialName });
		else if (ctx.agentId && error instanceof CredentialMissing) noteCredentialIssue(ctx.agentId, { kind: "missing", service });
		return { ok: false, error: errorText(error) };
	}
}

/**
 * Every value of a credential's that is a secret, longest first: its
 * session cookies as stored and decoded - and the strings inside one that
 * holds JSON (a refresh token kept in a cookie) - its pasted keys, and
 * tokens minted from them.
 */
function secretsOf(cred: AgentCredential, minted: string[] = []): string[] {
	const values = [...minted, ...Object.values(cred.keys ?? {})];
	const leaves = (v: unknown): string[] => (typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(leaves) : []);
	for (const c of cred.cookies) {
		values.push(c.value);
		try {
			const decoded = decodeURIComponent(c.value);
			values.push(decoded);
			values.push(...leaves(JSON.parse(decoded)));
		} catch {
			/* not URI-encoded JSON: the value itself is the secret */
		}
	}
	return secretList(values);
}

// ── Agent messages ──────────────────────────────────────────────

/** The question a tool asks to send, as its process sent it; refused unless it is one. */
function askArg(value: unknown): AskMessage {
	if (typeof value !== "object" || value === null) throw new Error("the message must be an object");
	const recipients: unknown[] = "recipients" in value && Array.isArray(value.recipients) ? value.recipients : [];
	const text = "text" in value ? textArg(value.text, "text").trim() : "";
	if (recipients.length === 0 || !text) throw new Error("recipient objects and nonempty text are required");
	return {
		recipients: recipients.map((r): AgentEndpoint => {
			if (typeof r !== "object" || r === null || !("objectId" in r) || !("agentId" in r) || typeof r.objectId !== "string" || typeof r.agentId !== "string") throw new Error("each recipient is {objectId, agentId}");
			return { objectId: r.objectId, agentId: r.agentId };
		}),
		text,
		exchangeId: "exchangeId" in value ? textArg(value.exchangeId, "exchangeId") : "",
		replyTo: "replyTo" in value ? textArg(value.replyTo, "replyTo") : "",
		title: "title" in value ? textArg(value.title, "title") : "",
	};
}

// ── One run's calls ─────────────────────────────────────────────

type Handlers = { [M in HarnessMethod]: (args: unknown[], signal: AbortSignal) => ReturnType<HarnessApi[M]> };

/** The answers to one tool run's harness calls, for the agent and turn `ctx` is. */
export function harnessFor(ctx: ToolContext): HarnessServe {
	/** API tokens minted for this run, by credential: one sign-in for its several calls. */
	const tokens = new Map<string, string>();
	/** One request to `service`'s own API, signed in with the agent's credential for it; secrets blanked out of the answer. */
	const signedCall = async (service: string, path: string, method: string, body: unknown): Promise<CredentialAnswer> => {
		const api = credentialApis[service];
		if (!api) return { ok: false, signedOut: false, error: `the harness signs no API requests for "${service}" credentials` };
		const found = await credentialFor(ctx, service);
		if (!found.ok) return { ok: false, signedOut: false, error: found.error };
		const { row } = found.cred;
		let token = tokens.get(row.id);
		if (!token) {
			try {
				token = await api.token(row.fields);
			} catch (error) {
				noteCredentialIssue(ctx.agentId, { kind: "signed_out", name: row.name });
				await requestCredentialCheck(row.id);
				return { ok: false, signedOut: true, error: blankSecrets(errorText(error), secretsOf(found.cred)) };
			}
			tokens.set(row.id, token);
		}
		const secrets = secretsOf(found.cred, [token]);
		try {
			return { ok: true, body: blankSecretsDeep(await api.call(token, path, method, body), secrets) };
		} catch (error) {
			return { ok: false, signedOut: false, error: blankSecrets(errorText(error), secrets) };
		}
	};
	const handlers: Handlers = {
		shell: async ([command], signal) => {
			requireGrant(ctx, "shell_exec");
			const run = await sh(textArg(command, "command"), ctx.workspacePath || process.env.HOME, SHELL_TIMEOUT_MS, signal);
			return { exitCode: run.exitCode, stdout: run.stdout.slice(-SHELL_STREAM_CAP), stderr: run.stderr.slice(-SHELL_STREAM_CAP) };
		},
		webPage: async ([rawUrl], signal) => {
			requireGrant(ctx, "web_fetch");
			const url = textArg(rawUrl, "url").trim();
			if (!/^https?:\/\//i.test(url)) throw new Error("url must be absolute http(s)");
			const ready = await skillReady("browserless");
			if (!ready.ok) {
				await fileCapabilityHoldup("browserless", ready.reason, ctx);
				return { ok: false, unavailable: true, reason: ready.reason };
			}
			const run = await sh(`browserless ${shq(url)}`, process.env.HOME, WEB_PAGE_TIMEOUT_MS, signal);
			if (run.exitCode !== 0 || !run.stdout.trim()) {
				const reason = `browserless failed on ${url}: ${(run.stderr || run.stdout || "no output").trim().slice(0, 300)}`;
				await fileCapabilityHoldup("browserless", reason, ctx);
				return { ok: false, unavailable: false, reason };
			}
			return { ok: true, html: run.stdout.slice(0, WEB_PAGE_CAP) };
		},
		browser: async ([input]) => {
			requireGrant(ctx, "browser");
			if (typeof input !== "object" || input === null || Array.isArray(input)) throw new Error("input must be an object");
			// The chat this turn answers in: the object's, or on the agent's own page the agent's.
			const turn = { agentId: ctx.agentId, surface: ctx.boundObject || ctx.agentId, space: ctx.channelId, ...(ctx.browserTab !== undefined ? { tab: ctx.browserTab } : {}) };
			if (ctx.browserMachine === "unidentified") {
				throw new Error("Roostr Ext hasn't identified this computer's Chrome. On the computer the person is chatting from, connect Roostr Ext to its local Roostr (./glon-odin pass install <extension id>) and reload the side panel. Don't use another computer's Chrome.");
			}
			if (ctx.browserMachine && ctx.browserMachine !== (await machineId())) {
				try {
					return await browserOnComputer(ctx.browserMachine, turn, input as Record<string, unknown>);
				} catch (error) {
					const where = ctx.browserName || "the computer this chat came from";
					throw new Error(`${where}'s Chrome: ${error instanceof Error ? error.message : String(error)}`);
				}
			}
			return browserAct(turn, input as Record<string, unknown>);
		},
		credential: async ([service, pick]) => {
			const found = await credentialFor(ctx, textArg(service, "service"), pick === undefined ? "" : textArg(pick, "pick").trim());
			if (!found.ok) return found;
			const { row, cookies } = found.cred;
			return { ok: true, name: row.name, service: row.service, account: row.account, actions: actionsOf(row.fields), browserSignIn: cookies.length > 0 };
		},
		credentialPage: async ([service, rawUrl, rawScript, rawOptions]) => {
			const url = textArg(rawUrl, "url").trim();
			if (!/^https?:\/\//i.test(url)) throw new Error("url must be absolute http(s)");
			const script = textArg(rawScript, "script");
			const wanted = rawOptions && typeof rawOptions === "object" && "capture" in rawOptions ? rawOptions.capture : undefined;
			if (wanted !== undefined && (!Array.isArray(wanted) || wanted.some((c) => typeof c !== "string" || !c.trim()))) throw new Error("capture must be a list of request names or URL pieces");
			const capture = (wanted as string[] | undefined) ?? [];
			const found = await credentialFor(ctx, textArg(service, "service"));
			if (!found.ok) return { ok: false, unavailable: true, error: found.error };
			const { row, cookies } = found.cred;
			if (cookies.length === 0) return { ok: false, unavailable: true, error: `"${row.name}" has no browser sign-in yet - Roostr Ext brings it from Chrome once the person signs in there.` };
			const page = await credentialPageAction(cookies, url, script, undefined, capture).catch((error: unknown) => new Error(errorText(error)));
			if (page instanceof Error) return { ok: false, unavailable: false, error: page.message };
			const signedOut = !page.arrived && LOGIN_WALL.test(page.url + page.title);
			if (signedOut) {
				noteCredentialIssue(ctx.agentId, { kind: "signed_out", name: row.name });
				await requestCredentialCheck(row.id);
			}
			const secrets = secretsOf(found.cred);
			const captured = page.captured.map((r) => ({ name: r.name, url: blankSecrets(r.url, secrets), body: blankSecrets(r.body, secrets) }));
			return { ok: true, name: row.name, arrived: page.arrived, signedOut, url: blankSecrets(page.url, secrets), title: blankSecrets(page.title, secrets), text: blankSecrets(page.text, secrets), result: blankSecrets(page.actionResult, secrets), captured };
		},
		credentialApi: async ([service, rawPath, request]) => {
			const name = textArg(service, "service");
			const path = textArg(rawPath, "path");
			if (typeof request !== "object" || request === null) throw new Error("request must be an object");
			const method = "method" in request && request.method !== undefined ? textArg(request.method, "method").toUpperCase() : "GET";
			if (!Object.hasOwn(METHODS, method)) throw new Error(`${method} is not an HTTP method`);
			return signedCall(name, path, method, "body" in request ? request.body : undefined);
		},
		credentialAct: async ([service, rawAction, rawInput]) => {
			const name = textArg(service, "service");
			const action = textArg(rawAction, "action");
			if (typeof rawInput !== "object" || rawInput === null || Array.isArray(rawInput)) throw new Error("input must be an object");
			const input = rawInput as Record<string, unknown>;
			const found = await credentialFor(ctx, name);
			if (!found.ok) return { ok: false, error: found.error };
			const { row } = found.cred;
			// Having the credential is the permission; its actions are its service's.
			if (!actionsOf(row.fields).some((a) => a.key === action)) return { ok: false, error: `"${row.name}" has no action "${action}"` };
			const run = credentialActions[name]?.[action];
			if (!run) return { ok: false, error: `${name}.${action} is declared on the credential but this computer has no code for it` };
			const api = (path: string, request: { method?: string; body?: unknown } = {}): Promise<CredentialAnswer> => {
				const method = (request.method ?? "GET").toUpperCase();
				if (!Object.hasOwn(METHODS, method)) return Promise.resolve({ ok: false, signedOut: false, error: `${method} is not an HTTP method` });
				return signedCall(name, path, method, request.body);
			};
			// Whatever the action returns or throws, with this run's secrets (a token it minted too) blanked out.
			const outcome = await run(input, api).then((result) => ({ ok: true as const, result }), (error: unknown) => ({ ok: false as const, error: errorText(error) }));
			const secrets = secretsOf(found.cred, [tokens.get(row.id) ?? ""]);
			return outcome.ok ? { ok: true, result: blankSecretsDeep(outcome.result, secrets) } : { ok: false, error: blankSecrets(outcome.error, secrets) };
		},
		credentialSql: async ([service, rawSql, rawOptions]) => {
			const sql = textArg(rawSql, "sql");
			const options = typeof rawOptions === "object" && rawOptions !== null ? rawOptions : {};
			const pick = "credential" in options && options.credential !== undefined ? textArg(options.credential, "credential").trim() : "";
			const maxRows = "maxRows" in options ? options.maxRows : undefined;
			// Having the credential is the permission: one the agent's Credentials list, of this service, active.
			const found = await credentialFor(ctx, textArg(service, "service"), pick);
			if (!found.ok) return found;
			const { row, keys } = found.cred;
			const url = keys?.url ?? "";
			if (!url) return { ok: false, error: `"${row.name}" has no Database URL (key_url) - tell the person to fill it in.` };
			const secrets = secretList([...secretsOf(found.cred), ...urlSecrets(url)]);
			try {
				const result = await queryPostgres({ id: row.id, url, sshHost: str(row.fields, "ssh_host") }, sql, rowLimit(maxRows));
				return { ok: true, ...(blankSecretsDeep(result, secrets) as SqlResult) };
			} catch (error) {
				return { ok: false, error: blankSecrets(errorText(error), secrets) };
			}
		},
		skills: () => listSkills(ctx.agentId, ctx.toolset?.granted),
		// A Jev Skill this agent may use (its Skills list, as listed to it), with its own TypeSafe credential.
		jev: async ([rawSkill, rawIds]) => {
			const want = textArg(rawSkill, "skill").trim().toLowerCase();
			if (!Array.isArray(rawIds)) throw new Error("objectIds must be a list of ids");
			const ids = rawIds.map((id) => textArg(id, "object id"));
			if (!ctx.agentId) throw new Error("Jev Skills run for an agent: its Skills and its TypeSafe credential");
			const listed = await listSkills(ctx.agentId, ctx.toolset?.granted);
			const hit = listed.find((s) => s.id === want || s.name.toLowerCase() === want);
			if (!hit) throw new Error(`no Skill "${textArg(rawSkill, "skill")}" in your Skills - your Jev Skills are listed there`);
			return scoreWithSkill(await fetchObject(hit.id), ids, ctx.agentId);
		},
		capabilities: () => fetchCapabilities(),
		requestCapability: async ([capabilityObjectId, operation, text]) => {
			const agent = await fetchObject(ctx.agentId);
			return requestCapability({
				sender: { objectId: agentSubject(agent), agentId: agent.id },
				capabilityObjectId: textArg(capabilityObjectId, "capabilityObjectId"),
				operation: textArg(operation, "operation"),
				author: agent.id,
				text: textArg(text, "text"),
			});
		},
		ask: async ([raw]) => {
			// Only human-rooted top-level turns start an exchange; a helper works for its parent.
			if (ctx.depth !== 0) throw new Error("agent_ask is only available to top-level turns, not sub-agents");
			const ask = askArg(raw);
			if (ask.recipients.some((r) => r.agentId === ctx.agentId)) throw new Error("an agent cannot send a request to itself");
			const me = await fetchObject(ctx.agentId);
			const message: AgentMessage = {
				id: crypto.randomUUID(),
				exchangeId: ask.exchangeId || crypto.randomUUID(),
				// From the object this turn is about (on the agent's own page, its home) and this agent - never who the tool says.
				sender: { objectId: ctx.boundObject ?? agentSubject(me), agentId: me.id },
				recipients: ask.recipients,
				text: ask.text,
				replyTo: ask.replyTo,
				sentAt: Date.now(),
				title: ask.title || str(me.fields, "name") || me.id,
				requestReply: true,
				historical: false,
				operation: "",
				author: me.id,
			};
			return sendMessage(message);
		},
		spawn: async ([task, template]) => {
			if (!ctx.spawn) throw new Error("spawn unavailable at this depth");
			return ctx.spawn(textArg(task, "task"), textArg(template, "template") || "task", ctx);
		},
		submitResult: async ([content]) => {
			if (!ctx.submitResult) throw new Error("submit_result is subagent-only");
			ctx.submitResult(textArg(content, "content"));
		},
	};
	const known = (method: string): method is HarnessMethod => Object.hasOwn(handlers, method);
	return (method, args, signal) => (known(method) ? handlers[method](args, signal) : Promise.reject(new Error(`the harness has no call "${method}"`)));
}
