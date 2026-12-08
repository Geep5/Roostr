/**
 * A tool result naming `[image File <id>]` (the browser tool's screenshot)
 * shows the model that image inside the result - for the newest two such
 * results only, and not once the result was pruned.
 */
import { expect, test } from "bun:test";
import type { ObjectJSON } from "./api";
import { loadAttachments, toolImage, TOOL_IMAGES_SHOWN } from "./attachments";
import { groupIntoTurns } from "./conversation";
import type { AnthropicContent, ClassifiedItem } from "./types";

const ids = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
const image = (n: number): Extract<AnthropicContent, { type: "image" }> => ({ type: "image", source: { type: "base64", media_type: "image/png", data: `img${n}` } });

test("only the newest tool results with images show them", async () => {
	const results = ids.map((file, i) => ({ id: `r${i}`, childrenIds: [], content: { custom: { contentType: "tool_result", meta: { tool_use_id: `u${i}`, content: `Screenshot ${toolImage(file)}` } } } }));
	const plain = { id: "r9", childrenIds: [], content: { custom: { contentType: "tool_result", meta: { tool_use_id: "u9", content: "no image here" } } } };
	const obj = { id: "o", typeKey: "agent", fields: {}, blocks: [{ id: "t", childrenIds: [...results.map((r) => r.id), plain.id], content: {} }, ...results, plain] } as unknown as ObjectJSON;
	// Loaded already this turn: no store reads.
	const cache = new Map(results.map((r, i) => [r.id, [image(i)]]));
	const out = await loadAttachments(obj, "t", "agent-1", cache);
	expect(TOOL_IMAGES_SHOWN).toBe(2);
	expect([...out.keys()]).toEqual(["r1", "r2"]);
	expect(out.get("r2")).toEqual([image(2)]);
});

test("a tool result's images ride inside it, unless it was pruned", () => {
	const items: ClassifiedItem[] = [
		{ kind: "tool_use", blockId: "a", toolUseId: "u1", name: "browser", input: { action: "screenshot" } },
		{ kind: "tool_result", blockId: "b", toolUseId: "u1", content: "Screenshot", isError: false },
		{ kind: "tool_use", blockId: "c", toolUseId: "u2", name: "browser", input: { action: "screenshot" } },
		{ kind: "tool_result", blockId: "d", toolUseId: "u2", content: "[Output truncated — 9 tokens]", isError: false, pruned: true },
	];
	const turns = groupIntoTurns(items, new Map([["b", [image(1)]], ["d", [image(2)]]]));
	expect(turns[1].content).toEqual([{ type: "tool_result", tool_use_id: "u1", content: [{ type: "text", text: "Screenshot" }, image(1)], is_error: undefined }]);
	expect(turns[3].content).toEqual([{ type: "tool_result", tool_use_id: "u2", content: "[Output truncated — 9 tokens]", is_error: undefined }]);
});
