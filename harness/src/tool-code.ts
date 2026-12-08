/**
 * Every built-in tool as this harness ships it: its code lives in its Tool
 * object. Each `tool-code/<name>.ts` is one tool: its description, its
 * inputs (the `tool_inputs` line format) and its code - a default-exported
 * function whose body is exactly what the Tool object holds
 * (tool-objects.ts seeds it; tool-runtime.ts runs the object's code).
 * Being source files, they are type-checked like the rest of the harness.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TOOL_HEADER } from "./tool-host";
import type { Roostr } from "./tool-sdk";
import * as agent_ask from "./tool-code/agent_ask";
import * as capability_list from "./tool-code/capability_list";
import * as capability_request from "./tool-code/capability_request";
import * as chat_reply_on from "./tool-code/chat_reply_on";
import * as credential_action from "./tool-code/credential_action";
import * as credential_fetch from "./tool-code/credential_fetch";
import * as discussion_read from "./tool-code/discussion_read";
import * as find from "./tool-code/find";
import * as memory_amend_milestone from "./tool-code/memory_amend_milestone";
import * as memory_list_facts from "./tool-code/memory_list_facts";
import * as memory_list_milestones from "./tool-code/memory_list_milestones";
import * as memory_recall from "./tool-code/memory_recall";
import * as memory_upsert_fact from "./tool-code/memory_upsert_fact";
import * as memory_upsert_milestone from "./tool-code/memory_upsert_milestone";
import * as neighborhood from "./tool-code/neighborhood";
import * as object_add_link from "./tool-code/object_add_link";
import * as object_add_property from "./tool-code/object_add_property";
import * as property_edit from "./tool-code/property_edit";
import * as object_add_text from "./tool-code/object_add_text";
import * as object_check from "./tool-code/object_check";
import * as object_clear_field from "./tool-code/object_clear_field";
import * as object_clear_repeat from "./tool-code/object_clear_repeat";
import * as object_pin from "./tool-code/object_pin";
import * as tabs_edit from "./tool-code/tabs_edit";
import * as tabs_list from "./tool-code/tabs_list";
import * as object_create from "./tool-code/object_create";
import * as object_delete from "./tool-code/object_delete";
import * as object_edit_block from "./tool-code/object_edit_block";
import * as object_flag_error from "./tool-code/object_flag_error";
import * as object_get from "./tool-code/object_get";
import * as object_list from "./tool-code/object_list";
import * as object_move_block from "./tool-code/object_move_block";
import * as object_remove_blocks from "./tool-code/object_remove_blocks";
import * as object_restore from "./tool-code/object_restore";
import * as object_search from "./tool-code/object_search";
import * as object_set_block_style from "./tool-code/object_set_block_style";
import * as object_set_field from "./tool-code/object_set_field";
import * as object_set_repeat from "./tool-code/object_set_repeat";
import * as object_set_type from "./tool-code/object_set_type";
import * as occurrence_complete from "./tool-code/occurrence_complete";
import * as object_move_next_run from "./tool-code/object_move_next_run";
import * as query_run from "./tool-code/query_run";
import * as shell_exec from "./tool-code/shell_exec";
import * as skill_read from "./tool-code/skill_read";
import * as space_activity from "./tool-code/space_activity";
import * as space_map from "./tool-code/space_map";
import * as spawn from "./tool-code/spawn";
import * as sql_query from "./tool-code/sql_query";
import * as shortcut from "./tool-code/shortcut";
import * as submit_result from "./tool-code/submit_result";
import * as web_fetch from "./tool-code/web_fetch";
import * as browser from "./tool-code/browser";
import * as jev_score from "./tool-code/jev_score";

/** One shipped tool as its Tool object starts out. */
export interface ShippedCode {
	name: string;
	description: string;
	inputs: string;
	code: string;
}

/**
 * A shipped file's function body: the lines inside its default export
 * (opened by TOOL_HEADER, closed by its last line), one tab less indented.
 * The body runs alone in its Tool object, so the file imports nothing but
 * types: a helper imported here would type-check and then be missing there.
 */
export function shippedBody(source: string): string {
	const lines = source.trimEnd().split("\n");
	const start = lines.indexOf(TOOL_HEADER);
	if (start < 0 || lines.at(-1) !== "}") throw new Error("a shipped tool file ends with its default export, opened by TOOL_HEADER");
	if (lines.slice(0, start).some((line) => line.startsWith("import ") && !line.startsWith("import type "))) throw new Error("a shipped tool file imports only types: its body runs alone in its Tool object");
	// Only `description` and `inputs` may sit outside the function: anything else declared there is missing when the body runs.
	const outside = lines.slice(0, start).find((line) => /^(export )?(const|let|var|function|async function|class|enum) /.test(line) && !/^export const (description|inputs)\b/.test(line));
	if (outside) throw new Error(`a shipped tool file declares everything inside its default export (its body runs alone in its Tool object): move "${outside.trim().slice(0, 60)}" inside`);
	return lines
		.slice(start + 1, -1)
		.map((line) => line.replace(/^\t/, ""))
		.join("\n");
}

/** In the order agents are offered them. */
/** A shipped tool's module: what it says it does, its inputs, and the code. */
export interface ShippedTool {
	description: string;
	inputs: string;
	default: (input: Record<string, unknown>, roostr: Roostr) => Promise<unknown>;
}

/** Every shipped tool, by name: what seeds the Tool objects, and what `roostr` (roostr-cli.ts) runs. */
export const SHIPPED_TOOLS: ReadonlyArray<[string, ShippedTool]> = [
	["object_search", object_search],
	["object_list", object_list],
	["object_get", object_get],
	["space_map", space_map],
	["neighborhood", neighborhood],
	["find", find],
	["query_run", query_run],
	["discussion_read", discussion_read],
	["object_create", object_create],
	["object_set_field", object_set_field],
	["object_set_repeat", object_set_repeat],
	["object_clear_repeat", object_clear_repeat],
	["object_pin", object_pin],
	["tabs_list", tabs_list],
	["tabs_edit", tabs_edit],
	["object_add_property", object_add_property],
	["property_edit", property_edit],
	["object_clear_field", object_clear_field],
	["object_set_type", object_set_type],
	["occurrence_complete", occurrence_complete],
	["object_move_next_run", object_move_next_run],
	["object_add_text", object_add_text],
	["object_edit_block", object_edit_block],
	["object_set_block_style", object_set_block_style],
	["object_check", object_check],
	["object_remove_blocks", object_remove_blocks],
	["object_move_block", object_move_block],
	["object_add_link", object_add_link],
	["object_delete", object_delete],
	["object_restore", object_restore],
	["chat_reply_on", chat_reply_on],
	["memory_upsert_fact", memory_upsert_fact],
	["memory_upsert_milestone", memory_upsert_milestone],
	["memory_amend_milestone", memory_amend_milestone],
	["memory_list_facts", memory_list_facts],
	["memory_list_milestones", memory_list_milestones],
	["memory_recall", memory_recall],
	["object_flag_error", object_flag_error],
	["space_activity", space_activity],
	["skill_read", skill_read],
	["credential_action", credential_action],
	["credential_fetch", credential_fetch],
	["sql_query", sql_query],
	["shortcut", shortcut],
	["web_fetch", web_fetch],
	["browser", browser],
	["jev_score", jev_score],
	["capability_list", capability_list],
	["capability_request", capability_request],
	["agent_ask", agent_ask],
	["spawn", spawn],
	["shell_exec", shell_exec],
	["submit_result", submit_result],
];

export const SHIPPED_CODE: readonly ShippedCode[] = SHIPPED_TOOLS.map(([name, file]) => ({
	name,
	description: file.description,
	inputs: file.inputs,
	code: shippedBody(readFileSync(join(import.meta.dir, "tool-code", `${name}.ts`), "utf8")),
}));
