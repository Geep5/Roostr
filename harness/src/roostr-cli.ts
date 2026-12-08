/**
 * `roostr`: Roostr for an agent outside it (an omp agent, a voice assistant's brain).
 *
 * It runs the same shipped Tools Roostr's own agents use (tool-code/*) against the store
 * GLON_API / GLON_DATA name, in one space, plus `ask`: an @-mention to one of the space's
 * agents, waiting for its answer. Tools that need Roostr's harness (credentials, shell,
 * asking agents by message, capabilities) are not offered: hand that work to an agent with
 * `ask`.
 *
 *   roostr tools                          the tools, their inputs and what they do
 *   roostr <tool> ['{"json":"input"}']    run one; prints its result as JSON
 *   roostr ask <agent name> <message> [--on <page id>] [--wait <seconds>]
 *
 * The space: ROOSTR_SPACE (an id), else the store's only shared space.
 */
import { chatPost, fetchObject, queryAll, str, type ObjectJSON } from "./api";
import { humanRef } from "./conv";
import { chatBlocks } from "./surfaces";
import { SHIPPED_TOOLS, type ShippedTool } from "./tool-code";
import { createRoostr, harnessCalls } from "./tool-sdk";

/** Tools that act through Roostr's harness, which is not here. */
const NEEDS_HARNESS = new Set([
	"agent_ask",
	"capability_list",
	"capability_request",
	"credential_action",
	"credential_fetch",
	"shell_exec",
	"spawn",
	"submit_result",
	"sql_query",
	"shortcut",
	"web_fetch",
	"browser",
	"jev_score",
	"memory_upsert_fact",
	"memory_upsert_milestone",
	"memory_amend_milestone",
	"memory_list_facts",
	"memory_list_milestones",
	"memory_recall",
	"occurrence_complete",
	"chat_reply_on",
]);

const TOOLS = new Map<string, ShippedTool>(SHIPPED_TOOLS.filter(([name]) => !NEEDS_HARNESS.has(name)));

/** The name of the page `ask` posts on when no --on is given. */
const ASK_PAGE = "FIG";
const ASK_WAIT_S = 180;

function fail(message: string): never {
	console.error(`roostr: ${message}`);
	process.exit(1);
}

async function space(): Promise<string> {
	const named = process.env["ROOSTR_SPACE"]?.trim();
	if (named) return named;
	const spaces = await queryAll({ type: "channel" });
	if (spaces.length === 1) return spaces[0].id;
	fail(`set ROOSTR_SPACE: this store holds ${spaces.length} spaces (${spaces.map((s) => `${str(s.fields, "name")} ${s.id}`).join(", ")})`);
}

async function runTool(name: string, raw: string, channelId: string): Promise<unknown> {
	const tool = TOOLS.get(name);
	if (!tool) fail(`no tool "${name}" - run \`roostr tools\``);
	let input: Record<string, unknown> = {};
	if (raw.trim()) {
		try {
			input = JSON.parse(raw) as Record<string, unknown>;
		} catch {
			fail(`the input must be JSON, e.g. roostr ${name} '{"id":"…"}'`);
		}
	}
	const noHarness = harnessCalls(async (method) => {
		throw new Error(`${method} needs Roostr's harness, which this command has no access to; ask a Roostr agent with \`roostr ask\``);
	});
	const roostr = createRoostr({ agentId: "", objectId: "", channelId, machineId: "" }, new Set(), noHarness);
	return tool.default(input, roostr);
}

/** The space's agent called `name` (any case), else the closest by start of name. */
async function agentNamed(name: string, channelId: string): Promise<ObjectJSON> {
	const agents = (await queryAll({ type: "agent", filters: [{ key: "channel", condition: "equal", value: channelId }] })).filter((a) => !a.id.startsWith("finder-agent-"));
	const want = name.trim().toLowerCase().replace(/^@/, "");
	const hit = agents.find((a) => str(a.fields, "name").toLowerCase() === want) ?? agents.find((a) => str(a.fields, "name").toLowerCase().startsWith(want));
	if (!hit) fail(`no agent "${name}" in this space; its agents: ${agents.map((a) => str(a.fields, "name")).join(", ")}`);
	return fetchObject(hit.id);
}

/** The page `ask` talks on: --on, else the space's "FIG" page (made once). */
async function askPage(on: string, channelId: string): Promise<string> {
	if (on) return on;
	const pages = await queryAll({ filters: [{ key: "channel", condition: "equal", value: channelId }, { key: "name", condition: "equal", value: ASK_PAGE }] });
	const page = pages.find((p) => p.typeKey === "page");
	if (page) return page.id;
	const made = (await runTool("object_create", JSON.stringify({ name: ASK_PAGE, type_key: "page", text: "Where FIG, the home voice assistant, asks this space's agents for things." }), channelId)) as string;
	const id = /[0-9a-f-]{36}/i.exec(String(made))?.[0];
	if (!id) fail(`could not make the "${ASK_PAGE}" page: ${made}`);
	return id;
}

/** Post "@Agent message" on the page, then wait for that agent's reply there. */
async function ask(args: string[], channelId: string): Promise<void> {
	const flag = (name: string): string => {
		const i = args.indexOf(name);
		if (i < 0) return "";
		const [, value] = args.splice(i, 2);
		return value ?? "";
	};
	const on = flag("--on");
	const wait = Number(flag("--wait") || ASK_WAIT_S);
	const [who, ...words] = args;
	const message = words.join(" ").trim();
	if (!who || !message) fail("usage: roostr ask <agent name> <message> [--on <page id>] [--wait <seconds>]");
	const agent = await agentNamed(who, channelId);
	const agentName = str(agent.fields, "name");
	const pageId = await askPage(on, channelId);
	const since = Date.now();
	await chatPost(pageId, `@${agentName} ${message}`);
	const deadline = since + wait * 1000;
	while (Date.now() < deadline) {
		await Bun.sleep(2000);
		const page = await fetchObject(pageId);
		const replies = chatBlocks(page, humanRef(pageId))
			.map((row) => row.block.content.custom?.meta ?? {})
			.filter((m) => m["author"] === agent.id && Number(m["ts"] ?? 0) >= since && (m["text"] ?? "").trim());
		if (replies.length > 0) {
			console.log(JSON.stringify({ agent: agentName, page: pageId, reply: replies.map((m) => m["text"]).join("\n\n") }, null, 1));
			return;
		}
	}
	console.log(JSON.stringify({ agent: agentName, page: pageId, reply: null, note: `no answer within ${wait}s; it may still answer on that page - read it later with discussion_read` }, null, 1));
}

async function main(): Promise<void> {
	const [command, ...rest] = process.argv.slice(2);
	if (!command || command === "help" || command === "--help") {
		console.log("roostr tools | roostr <tool> ['<json input>'] | roostr ask <agent name> <message> [--on <page id>] [--wait <seconds>]");
		return;
	}
	if (command === "tools") {
		for (const [name, tool] of TOOLS) console.log(`## ${name}\n${tool.description}\ninputs:\n${tool.inputs || "(none)"}\n`);
		console.log("## ask\nAsk one of the space's agents (by name) to do or answer something; waits for its reply.\nusage: roostr ask <agent name> <message> [--on <page id>] [--wait <seconds>]");
		return;
	}
	const channelId = await space();
	if (command === "ask") return ask(rest, channelId);
	const result = await runTool(command, rest.join(" "), channelId);
	console.log(typeof result === "string" ? result : JSON.stringify(result, null, 1));
}

main().catch((err) => fail(err instanceof Error ? err.message : String(err)));
