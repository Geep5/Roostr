/**
 * This computer's own agent in a space: the one Roostr Ext's side panel
 * talks to (pass-chat.ts). Named after the computer, served by it, with the
 * shell, the web and the person's Chrome (`browser`) in its Tools; found
 * again by its `computer_agent` field (this computer's machine_id), so each
 * computer has one per space and never two. Made the first time it is
 * needed, from the space's assistant Template, as `setup` makes agents.
 */
import { createObject, fetchObject, lv, queryAll, str, sv, type QueryRow } from "./api";
import { templateAgentFields } from "./agent-setup";
import { machineId, setEnabled } from "./roster";
import { TOOLS_KEY, ensureBuiltinTools, linkIds, linkList } from "./tool-objects";
import { thisComputerName } from "./workspace";

export const COMPUTER_AGENT_KEY = "computer_agent";
/** The model the computer's own agent starts on. */
const COMPUTER_AGENT_MODEL = "claude-opus-5-5";
/** The built-ins it lists in its Tools. */
const COMPUTER_AGENT_TOOLS = ["shell_exec", "web_fetch", "browser"];

export interface ComputerAgent {
	id: string;
	name: string;
	icon: string;
}

const making = new Map<string, Promise<ComputerAgent>>();

/** This computer's agent in `space`, made when it has none yet. */
export function computerAgent(space: string): Promise<ComputerAgent> {
	const inFlight = making.get(space);
	if (inFlight) return inFlight;
	const run = findOrMake(space).finally(() => making.delete(space));
	making.set(space, run);
	return run;
}

/** This computer's agent among a space's agents: the one whose `computer_agent` is `me` (the oldest, should two ever have been made); never another computer's. */
export function pickComputerAgent(rows: readonly QueryRow[], me: string): QueryRow | undefined {
	return rows.filter((r) => str(r.fields, COMPUTER_AGENT_KEY) === me).sort((a, b) => a.createdAt - b.createdAt)[0];
}

async function findOrMake(space: string): Promise<ComputerAgent> {
	const me = await machineId();
	const found = pickComputerAgent(await queryAll({ type: "agent", filters: [{ key: "channel", condition: "equal", value: space }] }), me);
	if (found) return { id: found.id, name: str(found.fields, "name") || "Agent", icon: str(found.fields, "iconEmoji") };
	const made = await templateAgentFields(space, "assistant");
	if (!made.ok) throw new Error(made.error);
	const builtins = await ensureBuiltinTools(space);
	const fields = {
		...made.fields,
		model: lv([COMPUTER_AGENT_MODEL]),
		[TOOLS_KEY]: linkList(TOOLS_KEY, [...new Set([...linkIds(made.fields, TOOLS_KEY), ...COMPUTER_AGENT_TOOLS.flatMap((name) => builtins.get(name) ?? [])])]),
		[COMPUTER_AGENT_KEY]: sv(me),
		iconEmoji: sv("🖥️"),
	};
	const name = await thisComputerName();
	const { id } = await createObject(name, "agent", fields);
	await setEnabled(id, true);
	console.log(`[harness] made ${name} (${id.slice(0, 8)}), this computer's agent in space ${space.slice(0, 8)}`);
	const agent = await fetchObject(id);
	return { id, name, icon: str(agent.fields, "iconEmoji") };
}
