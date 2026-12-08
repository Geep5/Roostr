/**
 * Shared harness types — ported from glon's agent-types.ts, adapted to
 * Roostr's chat-block conversation model:
 *   - user/assistant turns are Discussion chat blocks (contentType "chat";
 *     author === agentId ⇒ assistant, anyone else ⇒ user)
 *   - tool_use / tool_result / compaction_summary are custom blocks under
 *     the same __discussion__ root, ordered by child order (append order).
 */

export const BLOCK_TOOL_USE = "tool_use";
export const BLOCK_TOOL_RESULT = "tool_result";
export const BLOCK_COMPACTION = "compaction_summary";

/** The most of one tool result the model sees and the transcript keeps (~64k tokens). */
export const TOOL_RESULT_TRUNCATE = 256 * 1024;

/** A tool result cut to TOOL_RESULT_TRUNCATE, saying how much was dropped so the model narrows instead of trusting a partial answer. */
export function truncateToolResult(content: string): string {
	if (content.length <= TOOL_RESULT_TRUNCATE) return content;
	return `${content.slice(0, TOOL_RESULT_TRUNCATE)}\n[truncated: ${content.length - TOOL_RESULT_TRUNCATE} more characters - narrow the request]`;
}
export const SUMMARY_MAX_TOKENS = 2048;
export const SUMMARY_TOOL_RESULT_CAP = 2000;

/** Compaction defaults (holdfast agent-types.ts:16-19). */
export const DEFAULT_CONTEXT_WINDOW = 200_000;
export const DEFAULT_RESERVE_TOKENS = 32_768;
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/** OMP-lifted pruning valve defaults (oh-my-pi pruning.ts:18-23). */
export const PRUNE_PROTECT_TOKENS = 40_000;
export const PRUNE_MINIMUM_SAVINGS = 20_000;
/** Tools whose outputs are never pruned (OMP protects read/skill). */
export const PRUNE_PROTECTED_TOOLS = new Set(["object_get", "skill_read"]);

export const MAX_TOOL_ITERATIONS = 50;
/** Output budget of one agent model call: room for a long document written in one tool call. */
export const TURN_MAX_TOKENS = 16000;
export const MAX_SPAWN_DEPTH = 3;
export const SPAWN_CONCURRENCY = 4;

export interface CompactionConfig {
	enabled: boolean;
	contextWindow: number;
	reserveTokens: number;
	keepRecentTokens: number;
	model: string;
}

export type ClassifiedItem =
	| { kind: "user_text"; blockId: string; text: string; author: string; context?: string }
	| { kind: "assistant_text"; blockId: string; text: string }
	/** One thinking block the model wrote before a tool call, kept verbatim (signature included) for the API. */
	| { kind: "assistant_thinking"; blockId: string; block: ThinkingContent }
	| { kind: "tool_use"; blockId: string; toolUseId: string; name: string; input: Record<string, unknown> }
	| { kind: "tool_result"; blockId: string; toolUseId: string; content: string; isError: boolean; pruned?: boolean }
	| {
			kind: "compaction";
			blockId: string;
			summary: string;
			firstKeptBlockId: string;
			tokensBefore: number;
			touchedObjects: string[];
	  };

/** A model's thinking as the Anthropic API returns it and requires back, unmodified, within a tool-use turn. */
export type ThinkingContent = { type: "thinking"; thinking: string; signature: string } | { type: "redacted_thinking"; data: string };

export type AnthropicContent =
	| { type: "text"; text: string }
	| { type: "image"; source: { type: "base64"; media_type: string; data: string } }
	| { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
	| { type: "tool_result"; tool_use_id: string; content: string | ToolResultPart[]; is_error?: boolean }
	| ThinkingContent;

/** A tool result with images (a screenshot it took): its text, then the images (attachments.ts toolResultImages). */
export type ToolResultPart = { type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: string; data: string } };

/** A tool result's words, whether it carries images or not. */
export function toolResultText(content: string | ToolResultPart[]): string {
	return typeof content === "string" ? content : content.map((p) => (p.type === "text" ? p.text : "")).join("\n");
}

export interface Turn {
	role: "user" | "assistant";
	content: string | AnthropicContent[];
}

export interface ToolDef {
	name: string;
	description: string;
	input_schema: Record<string, unknown>;
}

/** What a streamed model call reports as it arrives (agent turns publish it live). */
export interface LLMProgress {
	/** A piece of the model's (summarized) thinking. */
	thinking?: (delta: string) => void;
	/** A piece of the answer text. */
	text?: (delta: string) => void;
}

/** Live progress in a chat (core/live.odin): sent by `live_publish`, never stored. */
export type LiveKind = "thinking" | "step" | "text" | "done" | "error";
export interface LiveEvent {
	v: 1;
	run: string;
	agent: string;
	object: string;
	thread: string;
	seq: number;
	kind: LiveKind;
	/** thinking/text: a delta to append; step: a one-line summary; error: the message; done: "". */
	text: string;
	ts: number;
}

/** WebRTC signalling for the direct live line (core/signal.odin): sent by `signal_publish`, never stored. */
export type LiveSignalType = "hello" | "offer" | "answer" | "ice" | "bye";
export interface LiveSignal {
	v: 1;
	type: LiveSignalType;
	/** The sender's device id: a computer's machine id, an app install's own random id. */
	from: string;
	/** The device it is for; "" for a hello. */
	to: string;
	/** Chosen by the offerer; every later signal of that connection repeats it. */
	session: string;
	role: "viewer" | "host";
	sdp: string;
	/** One ICE candidate, browser form ("candidate:..."). */
	candidate: string;
	mid: string;
	ts: number;
}

export interface LLMResult {
	text: string;
	/** `thinking`: the thinking blocks the model wrote right before this call, which the next request must carry back. */
	toolUses: Array<{ id: string; name: string; input: Record<string, unknown>; thinking?: ThinkingContent[] }>;
	stopReason: string;
	inputTokens: number;
	outputTokens: number;
}

export function safeJsonParse(raw: string): unknown {
	try {
		return JSON.parse(raw);
	} catch {
		return undefined;
	}
}
