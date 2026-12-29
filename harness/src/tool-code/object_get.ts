import type { Roostr } from "../tool-sdk";

export const description = "Read one object: fields plus full text content. Protected from output pruning — reads stay in context.";
export const inputs = "id: string";

export default async function (input: Record<string, unknown>, roostr: Roostr) {
	const id = String(input.id ?? "");
	roostr.touch(id);
	const obj = await roostr.getInSpace(id);
	const properties = await roostr.properties();
	const fields: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(obj.fields)) {
		// A date reads as one (epoch ms is easy to misread); object_set_field takes it back as is.
		const ms = properties.get(key)?.format === "date" ? value.intValue : undefined;
		fields[key] = ms !== undefined ? new Date(ms).toISOString() : roostr.plain(value);
	}
	// The Properties pane's sections, as the person sees them: field keys under Who, When, State, Setup, Details.
	const labels = { who: "Who", when: "When", state: "State", setup: "Setup", details: "Details" } as const;
	const sections: Record<string, string[]> = {};
	for (const [role, label] of Object.entries(labels)) {
		const keys = Object.keys(obj.fields).filter((k) => k !== "error" && properties.get(k)?.role === role);
		if (keys.length > 0) sections[label] = keys;
	}
	const body = roostr.body(obj);
	const shown = body.slice(0, 400);
	// A link card reads as the linked object's name on the page, so the agent sees that too (plus the id to open it).
	const lines = await Promise.all(
		shown.map(async (b) => {
			const custom = b.block.content.custom;
			if (custom?.contentType === "file" && custom.meta?.["fileId"]) return `[${custom.meta["mime"]?.startsWith("image/") ? "picture" : "file"}] "${custom.meta["name"] || "Untitled"}" (file, object ${custom.meta["fileId"]})`;
			const target = custom?.contentType === "link" ? (custom.meta?.["target"] ?? "") : "";
			if (!target) return b.line;
			const linked = await roostr.get(target).catch(() => null);
			return linked && !linked.deleted ? `[link] "${linked.fields.name?.stringValue || "Untitled"}" (${linked.typeKey}, object ${target})` : `[link to a deleted object ${target}]`;
		}),
	);
	return JSON.stringify(
		{
			id: obj.id,
			typeKey: obj.typeKey,
			fields,
			sections,
			// Body, one entry per block: pass `block` to the object_*_block tools to change it.
			body: shown.map((b, i) => ({ block: b.id, depth: b.depth, line: lines[i].slice(0, 300) })),
			...(body.length > shown.length ? { bodyTruncated: body.length - shown.length } : {}),
		},
		null,
		1,
	);
}
