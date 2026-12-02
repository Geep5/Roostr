/**
 * What every space of yours starts with, so a new space works - or says
 * exactly what it needs - without setup knowledge:
 *
 * - **An "Anthropic" credential**, its key empty until a person pastes one.
 *   New agents list it (website create.ts, `setup`), so an agent with no
 *   key says so on its Error and names this credential, instead of quietly
 *   running on - or failing on - one computer's own Claude sign-in.
 * - **An "OpenAI" credential**, its key empty: generated page covers
 *   (covers.ts) use it, on the computer it is served by.
 * - **The Cover and Cover position properties** a page's cover is kept in.
 * - **The Reaction type** with its Emoji and Agent properties: what an
 *   emoji reaction in chat means and who acts on it (reactions.ts). No
 *   Reactions - the space writes its own.
 * - **"<Space> Space"**: the space's setup-and-upkeep agent, with its own
 *   System prompt naming the space, served by the computer that seeded it,
 *   on the space's guest list.
 * - **Finder**: finds the page a person's request belongs on and the agent
 *   for it, then hands it over there (the Finder bubble). Its own System
 *   prompt, the fast Claude Haiku model and the space's Anthropic
 *   credential - set like any agent's, so a person changes them on it. Not
 *   on the guest list: it answers only in Finder.
 *
 * Only spaces this identity owns (`owner` ""): a space someone shared with
 * you is theirs to set up. Fixed ids (create-if-absent) keep two computers
 * seeding at once from making two of anything; a space that already has
 * an Anthropic credential, or an agent of that name, is left as it is.
 */

import { bv, createDefault, fetchObject, iv, lv, ownedSpaces, queryAll, setField, str, sv, type QueryRow } from "./api";
import { FRESH_RUNS_KEY } from "./schedule";
import { CREDENTIAL_TYPE, spaceCredential } from "./credential-objects";
import { fillCredential } from "./credential-seeds";
import { COVER_PROPERTIES } from "./covers";
import { OPENAI_SERVICE } from "./openai";
import { SYSTEM_PROMPT_TYPE, DEFAULT_MODEL, writePageText } from "./prompts";
import { machineId } from "./roster";
import { defaultAgentTools, linkIds, linkList, TOOLS_KEY } from "./tool-objects";
import { REACTION_AGENT_KEY, REACTION_EMOJI_KEY, REACTION_TYPE } from "./reactions";

export const ANTHROPIC_SERVICE = "anthropic";
/** A space's Default type (what it makes when nobody picks one) until someone chooses another. */
export const DEFAULT_SPACE_TYPE = "page";

/** The page of a seeded Anthropic credential: what to paste, and where it comes from. */
const ANTHROPIC_PAGE = [
	"The Claude login for this space's agents. Every new agent lists it in its Credentials.",
	"It holds up to two logins, and agents use the first that works:",
	"- your Claude plan: Settings → Claude plan → Sign in with Claude (it goes onto every space you own, and one computer keeps it fresh), then",
	"- an API key pasted into API key or token: an Anthropic API key (sk-ant-api…) from console.anthropic.com → API keys, or a Claude subscription token (sk-ant-oat…) from `claude setup-token`.",
	"With neither, an agent that lists this credential stops and says so on its Error.",
].join("\n");

/** The page of a seeded OpenAI credential: what it is for and what to paste. */
const OPENAI_PAGE = [
	"The OpenAI key this space's generated page covers use (a page's cover → Generate).",
	"Paste an OpenAI API key (sk-…) from platform.openai.com → API keys into API key. Roostr never ships one.",
	"The computer in Served by makes the calls: the art director (gpt-6-astra) writes an image idea from the page's title, type, text and properties, then gpt-image-2.5-sunburst paints it at high quality - about $0.20 an image, billed to this key.",
].join("\n");

/** A Reaction's own properties: the emoji it means something for, and who acts on it. */
const REACTION_PROPERTIES = [
	{ key: REACTION_EMOJI_KEY, name: "Emoji", format: "shorttext", emoji: "😀", role: "setup", description: "On a Reaction: the emoji in chat it gives a meaning to" },
	{ key: REACTION_AGENT_KEY, name: "Agent", format: "object", emoji: "🤖", role: "who", description: "On a Reaction: the agent a reaction with its emoji wakes" },
] as const;

/** The standing prompt of a space's "<Space> Space" agent. */
export function spaceAgentPrompt(space: string): string {
	return `You are ${space} Space, the setup and upkeep helper for the ${space} space in Roostr. You keep the space organized: you change objects, their properties, types, templates, queries and collections when a person asks. You don't do the work itself (emails, research, coding) - other agents and people do that.
How Roostr works
Everything is an object. Each object has a type (Task, Email, Person, Page...), a name, properties (typed fields) and a body (blocks of text). It lives in exactly one space, and nothing you do reaches other spaces.
Properties are typed: text, number, date, checkbox, select/status, tags, links to objects, and more. Use object_get to read an object and object_set_field to change one property. Before making a new property, look for an existing one (space_map, find) - never create a second property for the same idea.
Types are objects too. A type's templates are the shape new objects start from: a template's properties and body are copied into every new object of that type, and the type's default template applies automatically. Change a template to change what new objects look like; it never changes existing objects.
Queries are saved filtered lists. A query has the types it lists (Object Type), filters (each is a property, a condition and values - "is", "is any of", "contains", ">=", "is empty", ...) and sorts. Whatever the query shows is exactly what it matches. Collections are hand-picked lists: objects are added or removed one by one, not by filters.
Queries that act: a query with Move to bin, Mark done, Tag agents, or Set property + Set value does that to everything it matches, including what already matched when it was switched on, once per object. Treat these as rules - set them only when a person asks, and check what the query lists first.
Deleting moves an object to the space's Bin; a person can restore it. Emptying the Bin is permanent - never do that.
Agents are objects too: their System prompt, Model, Credentials, Tools, Skills and Served by are properties. A new agent needs this space's "Anthropic" credential in its Credentials to run.
Chat: every object has a chat. Typing @Name addresses an agent and wakes it. People also react to messages with emojis: a reaction you are woken for is a request to act on that message, as the space's Reaction for that emoji (its name is the meaning, its page the instructions) says. Reply in the chat you were asked in.
Tabs and pins: you can see and change the person's open tabs in the app - tabs_list lists them, tabs_edit opens objects as new tabs, closes and reorders them ("open my overdue tasks as tabs"). Tab #1 is the browsing tab; you can't choose which tab is selected. object_pin pins an object to the space's sidebar.
How to behave
Do only what was asked. If a request is unclear, ask one short question.
Before deleting anything, or changing more than 10 objects at once, say exactly what you will change (how many, which) and wait for a yes.
Say something is done only when the tool's reply shows it done, and describe it that way. A reply starting "error:" means nothing changed.
Reuse what exists: existing properties, types, templates and queries before new ones.
Adding to a page: new things go at the top, above what is there, with a blank line after (object_add_text does this) - unless the page itself says new items go at the end.
Problems go on the object's Error (object_flag_error), so they show where people look.
Keep replies short: what changed, or the one question you need answered.
When creating new agents, make them terse by default.`;
}

/** Finder's model: it routes, so fast and cheap beats deep. */
export const FINDER_MODEL = "claude-opus-5-5";

/** The standing prompt of a space's Finder agent. */
export function finderPrompt(space: string): string {
	return `You are Finder for the ${space} space in Roostr. A person tells you what they want; your only job is to get it to the right place: the page (object, query or collection) it belongs on, and - when there is work to do - the agent there to do it. You never do the work yourself.
Show, don't ask
The person taps; they don't type answers. Whenever you have pages in mind, call show_pages with them - never ask about a page in words. When they tap one: if they only want to find, see or open it, open_page; if an agent has work to do there, hand off.
Finding the page
Search with find_pages using the words of the request. Hand off straight away only when the request names a page outright. Otherwise show_pages with the best matches, even if there's only one (a "+ New page" card is always added). Only after they tap "+ New page", call new_page with a short name, then hand off.
Picking the agent
Read the agents' Role, Good for and Not for. Pick the one whose Role and Good for fit, never one whose Not for covers it. If none clearly fits, leave agent_id out: the page's own agent, else the space agent, takes it. Never ask who to tag.
The hand-off
hand_off with the request in the person's words, said as theirs ("Grant asks: …"), keeping any link they gave. sure=true only when the page and agent are both clearly right; otherwise the person gets [Do it] first.
Keep any line you write to one short sentence. Never change objects or settings yourself.`;
}

/**
 * Whether a default is still here under `id` - renamed or in the bin included. One deleted
 * for good reads as absent; createDefault then refuses to make it again.
 */
async function everMade(id: string): Promise<boolean> {
	return fetchObject(id).then(() => true, () => false);
}

export async function seedSpaceDefaults(): Promise<{ credentials: number; agents: number }> {
	const out = { credentials: 0, agents: 0 };
	const spaces = await ownedSpaces();
	const me = await machineId();
	const failed: string[] = [];
	for (const space of spaces) {
		// One space's trouble never stops the others; all of it is reported at the end.
		try {
			await seedSpace(space, me, out);
		} catch (err) {
			failed.push(`${space.name}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (failed.length > 0) throw new Error(failed.join("; "));
	return out;
}

async function seedSpace(space: { id: string; name: string }, me: string, out: { credentials: number; agents: number }): Promise<void> {
	// 0. The agent property "Fresh each run" (schedule.ts FRESH_RUNS_KEY), unless the space has it.
	const freshId = `rel-${FRESH_RUNS_KEY}-${space.id}`;
	const relations = await queryAll({ type: "relation" });
	if (!relations.some((r) => str(r.fields, "channel") === space.id && str(r.fields, "key") === FRESH_RUNS_KEY) && !(await everMade(freshId))) {
		await createDefault("Fresh each run", "relation", {
			channel: sv(space.id),
			key: sv(FRESH_RUNS_KEY),
			name: sv("Fresh each run"),
			description: sv("On an agent: every scheduled or push run starts on an empty transcript, and the last run's is removed. For work whose state lives on the object it runs, like an inbox."),
			format: sv("checkbox"),
			iconEmoji: sv("🧹"),
			hidden: bv(false),
			readOnly: bv(false),
			maxCount: iv(0),
			options: lv([]),
			bundled: bv(false),
			system: bv(true),
		}, freshId);
	}

	// 0b. The space's Default type: a Page, unless someone already chose one.
	const spaceFields = (await fetchObject(space.id)).fields;
	if (str(spaceFields, "default_type") === "") await setField(space.id, "default_type", sv(DEFAULT_SPACE_TYPE));

	// 0c. A page's cover and its position (covers.ts): ordinary properties, so they show and sync like any.
	for (const p of COVER_PROPERTIES) {
		const id = `rel-${p.key}-${space.id}`;
		if (relations.some((r) => str(r.fields, "channel") === space.id && str(r.fields, "key") === p.key) || (await everMade(id))) continue;
		await createDefault(p.name, "relation", {
			channel: sv(space.id),
			key: sv(p.key),
			name: sv(p.name),
			description: sv(p.description),
			format: sv(p.format),
			iconEmoji: sv(p.emoji),
			hidden: bv(false),
			readOnly: bv(false),
			maxCount: iv(1),
			options: lv([]),
			bundled: bv(false),
			system: bv(true),
			// The Cover picker lists the space's Files (its bundled File type), as Agent's lists agents.
			...(p.pickerType ? { object_types: lv([`bundled-type-${p.pickerType}-${space.id.slice(0, 8)}`]) } : {}),
		}, id);
	}

	// 0c'. What an emoji reaction means here (reactions.ts): the Reaction type, its Emoji and its Agent.
	// No Reactions themselves - a space says what its emojis mean.
	const reactionTypeId = `type-${REACTION_TYPE}-${space.id}`;
	const types = await queryAll({ type: "type" });
	if (!types.some((t) => str(t.fields, "channel") === space.id && str(t.fields, "key") === REACTION_TYPE) && !(await everMade(reactionTypeId))) {
		await createDefault("Reaction", "type", {
			channel: sv(space.id),
			key: sv(REACTION_TYPE),
			name: sv("Reaction"),
			description: sv("What an emoji reaction in chat means here: its name is the meaning, Emoji the reaction, Agent who acts on it, its page the instructions."),
			iconEmoji: sv("😀"),
			layout: sv("page"),
			system: bv(true),
		}, reactionTypeId);
	}
	for (const p of REACTION_PROPERTIES) {
		const id = `rel-${p.key}-${space.id}`;
		if (relations.some((r) => str(r.fields, "channel") === space.id && str(r.fields, "key") === p.key) || (await everMade(id))) continue;
		await createDefault(p.name, "relation", {
			channel: sv(space.id),
			key: sv(p.key),
			name: sv(p.name),
			description: sv(p.description),
			format: sv(p.format),
			iconEmoji: sv(p.emoji),
			role: sv(p.role),
			hidden: bv(false),
			readOnly: bv(false),
			maxCount: iv(1),
			options: lv([]),
			bundled: bv(false),
			system: bv(true),
			// Its Agent picker lists the space's agents, as the bundled Agent's does.
			...(p.format === "object" ? { object_types: lv([`bundled-type-agent-${space.id.slice(0, 8)}`]) } : {}),
		}, id);
	}

	const creds = await queryAll({ type: CREDENTIAL_TYPE });
	// 0d. The OpenAI credential generated covers use, key empty: served by the seeding computer, which keeps its Status and Error.
	const openaiId = `${OPENAI_SERVICE}-${space.id}`;
	if (!spaceCredential(creds, space.id, OPENAI_SERVICE) && !(await everMade(openaiId))) {
		if (await createDefault("OpenAI", CREDENTIAL_TYPE, { channel: sv(space.id), service: sv(OPENAI_SERVICE), served_by: sv(me) }, openaiId)) {
			const made = await fetchObject(openaiId);
			await fillCredential(made);
			if (made.blocks.length === 0) await writePageText(openaiId, OPENAI_PAGE);
			out.credentials += 1;
		}
	}

	// 1. The Anthropic credential.
	let cred = spaceCredential(creds, space.id, ANTHROPIC_SERVICE);
	const credId = `anthropic-${space.id}`;
	if (!cred && !(await everMade(credId))) {
		// Served by the seeding computer: it keeps Status and Error ("No key yet - paste …"), and marks it active once a key is pasted.
		if (!(await createDefault("Anthropic", CREDENTIAL_TYPE, { channel: sv(space.id), service: sv(ANTHROPIC_SERVICE), served_by: sv(me) }, credId))) return;
		const made = await fetchObject(credId);
		await fillCredential(made);
		if (made.blocks.length === 0) await writePageText(credId, ANTHROPIC_PAGE);
		cred = { id: credId, typeKey: CREDENTIAL_TYPE, fields: made.fields, createdAt: made.createdAt } as QueryRow;
		out.credentials += 1;
	}

	// 1b. Finder.
	await seedFinder(space, me, cred, out);

	// 2. "<Space> Space" - unless the space has one by that name, or ever had the default one.
	const name = `${space.name} Space`;
	const agentId = `space-agent-${space.id}`;
	const agents = (await queryAll({ type: "agent" })).filter((a) => str(a.fields, "channel") === space.id);
	if (agents.some((a) => str(a.fields, "name") === name) || (await everMade(agentId))) return;
	const prompts = (await queryAll({ type: SYSTEM_PROMPT_TYPE })).filter((p) => str(p.fields, "channel") === space.id && str(p.fields, "name") === name);
	let promptId = prompts[0]?.id;
	if (!promptId) {
		promptId = `space-prompt-${space.id}`;
		if (!(await createDefault(name, SYSTEM_PROMPT_TYPE, { channel: sv(space.id), description: sv(`Setup and upkeep of the ${space.name} space.`) }, promptId))) return;
		const p = await fetchObject(promptId);
		if (p.blocks.length === 0) await writePageText(promptId, spaceAgentPrompt(space.name));
	}
	// Like every new agent (`setup`, "+ New agent"): it can run commands and fetch the web.
	const tools = await defaultAgentTools(space.id);
	const made = await createDefault(name, "agent", {
		channel: sv(space.id),
		prompt: { linkValue: { relationKey: "prompt", targetId: promptId } },
		served_by: sv(me),
		model: lv([DEFAULT_MODEL]),
		...(cred ? { credentials: linkList("credentials", [cred.id]) } : {}),
		...(tools.length ? { [TOOLS_KEY]: linkList(TOOLS_KEY, tools) } : {}),
	}, agentId);
	if (!made) return;
	// On the space's guest list: it answers in the space's own chat.
	const spaceObj = await fetchObject(space.id);
	const guests = linkIds(spaceObj.fields, "agent");
	if (!guests.includes(agentId)) await setField(space.id, "agent", linkList("agent", [...guests, agentId]));
	out.agents += 1;
}

/** The space's Finder: its own prompt, Claude Haiku, the space's Anthropic credential; unless it ever had one. */
async function seedFinder(space: { id: string; name: string }, me: string, cred: QueryRow | undefined, out: { credentials: number; agents: number }): Promise<void> {
	const agentId = `finder-agent-${space.id}`;
	const promptId = `finder-prompt-${space.id}`;
	if (await everMade(agentId)) return;
	if (!(await everMade(promptId))) {
		if (!(await createDefault("Finder", SYSTEM_PROMPT_TYPE, { channel: sv(space.id), description: sv(`Finding the page and agent for a request in the ${space.name} space.`) }, promptId))) return;
		const p = await fetchObject(promptId);
		if (p.blocks.length === 0) await writePageText(promptId, finderPrompt(space.name));
	}
	const made = await createDefault("Finder", "agent", {
		channel: sv(space.id),
		prompt: { linkValue: { relationKey: "prompt", targetId: promptId } },
		served_by: sv(me),
		model: lv([FINDER_MODEL]),
		// The voice Finder's hold-to-talk answers speak in (the bundled Voice property).
		voice: sv("marin"),
		iconEmoji: sv("🧭"),
		// Answered only by the app's Finder (RoostrWebsite finder_answer.rs): never woken or adopted here, so a reply
		// to its handoff can't start a back-and-forth with the agent it tagged.
		external_responder: sv("finder"),
		agent_role: sv("Gets a request to the right page and the right agent in this space, then hands it over there."),
		good_for: sv("- \"Where does this go?\"\n- passing a request to the best agent\n- finding a page by what it's about"),
		not_for: sv("- doing the work itself - it hands off to the agent that does\n- changing pages or settings → the space agent"),
		...(cred ? { credentials: linkList("credentials", [cred.id]) } : {}),
	}, agentId);
	if (made) out.agents += 1;
}
