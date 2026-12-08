/**
 * A new agent's fields, made from its space's agent Template of a kind - as
 * `setup` (index.ts) and the computer's own agent (computer-agent.ts) make
 * one: every field of the template but its own, served by this computer,
 * its kind's model, the space's Anthropic credential, and the shell and web
 * tools.
 */
import { lv, queryAll, str, sv, type ValueJSON } from "./api";
import { TEMPLATE_OWN, kindTemplates, seedCatalog } from "./catalog-seeds";
import { spaceCredential } from "./credential-objects";
import { seedCredentials } from "./credential-seeds";
import { DEFAULT_MODEL, PROMPT_SEEDS } from "./prompts";
import { machineId } from "./roster";
import { ANTHROPIC_SERVICE, seedSpaceDefaults } from "./space-defaults";
import { TOOLS_KEY, defaultAgentTools, linkList } from "./tool-objects";

/** The fields of a new `kindKey` agent in `space`, or why there can't be one. */
export async function templateAgentFields(space: string, kindKey: string): Promise<{ ok: true; fields: Record<string, ValueJSON> } | { ok: false; error: string }> {
	// The kind is the space's agent Template seeded from it (seeded here too:
	// this may run before this vault was ever served), applied like the
	// website applies a template: every field but the template's own.
	await seedCatalog();
	const templates = await queryAll({ type: "template" });
	const template = kindTemplates(templates, kindKey, space)[0];
	if (!template) {
		const kinds = [...new Set(templates.filter((t) => str(t.fields, "channel") === space).map((t) => str(t.fields, "seed_key")).filter(Boolean))];
		return { ok: false, error: `no "${kindKey}" agent template in space ${space.slice(0, 8)}; kinds: ${kinds.join(", ")}` };
	}
	const fields: Record<string, ValueJSON> = {};
	for (const [key, value] of Object.entries(template.fields)) if (!TEMPLATE_OWN[key]) fields[key] = value;
	fields.channel = sv(space);
	fields.served_by = sv(await machineId());
	// The model is the agent's own Model property (nothing falls back to anything): the kind's default unless the template sets one.
	if (!fields.model) fields.model = lv([PROMPT_SEEDS.find((s) => s.key === kindKey)?.model ?? DEFAULT_MODEL]);
	// Its model login: the space's Anthropic credential (seeded with an empty key when the space has none).
	let modelCred = spaceCredential(await queryAll({ type: "credential" }), space, ANTHROPIC_SERVICE);
	if (!modelCred) {
		await seedCredentials();
		await seedSpaceDefaults();
		modelCred = spaceCredential(await queryAll({ type: "credential" }), space, ANTHROPIC_SERVICE);
	}
	if (modelCred && !fields.credentials) fields.credentials = linkList("credentials", [modelCred.id]);
	// A normal agent can run commands and fetch the web: list both built-ins
	// in its Tools (its space's Tool objects).
	fields[TOOLS_KEY] = linkList(TOOLS_KEY, await defaultAgentTools(space));
	return { ok: true, fields };
}
