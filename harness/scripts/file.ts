#!/usr/bin/env bun
/**
 * Store any file on this computer as a Roostr File object, for agents whose
 * work makes files (a report PDF, a chart, a spreadsheet) that the person
 * should see on an object. Run as `roostr-file` (harness/bin, linked into
 * ~/.local/bin by the harness):
 *
 *   roostr-file --space <space id> <path> [--name "File name.pdf"] [--mime type/subtype]
 *
 * Prints one JSON line {"id","name","mime","size"} - put it on an object with
 * object_add_link - or {"error": "..."} with exit 1. An image's line also has
 * "see", which shows the agent the picture in the command's result.
 */
import { toolImage } from "../src/attachments";
import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";

const HARNESS = "http://127.0.0.1:7334";
const MAX_BYTES = 1024 * 1024 * 1024;

export interface FileArgs {
	space: string;
	path: string;
	name: string;
	mime: string;
}

/** The command line, checked; the name defaults to the file's own and the type to what its extension says. */
export function parseFileArgs(argv: string[], mimeOf: (path: string) => string = (p) => Bun.file(p).type): FileArgs | { error: string } {
	const got: Record<string, string> = {};
	const paths: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (a === "--space" || a === "--name" || a === "--mime") {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--")) return { error: `${a} needs a value.` };
			got[a.slice(2)] = value;
			i++;
		} else if (a.startsWith("--")) return { error: `Unknown option ${a}. Usage: roostr-file --space <space id> <path> [--name N] [--mime type/subtype]` };
		else paths.push(a);
	}
	if (!got.space) return { error: "--space <space id> is required: the space the File belongs to." };
	if (paths.length !== 1) return { error: `Give exactly one file path (got ${paths.length}).` };
	const path = resolve(paths[0].replace(/^~(?=\/|$)/, homedir()));
	const mime = (got.mime ?? mimeOf(path)).split(";")[0].trim() || "application/octet-stream";
	return { space: got.space, path, name: (got.name ?? basename(path)).trim(), mime };
}

function fail(message: string): never {
	console.log(JSON.stringify({ error: message }));
	process.exit(1);
}

if (import.meta.main) {
	const args = parseFileArgs(process.argv.slice(2));
	if ("error" in args) fail(args.error);
	let size: number;
	try {
		const st = statSync(args.path);
		if (!st.isFile()) fail(`${args.path} is not a file.`);
		size = st.size;
	} catch {
		fail(`No file at ${args.path}.`);
	}
	if (size > MAX_BYTES) fail(`${args.name} is ${(size / 1024 ** 3).toFixed(1)} GB, over Roostr's 1 GB file limit.`);
	const token = (await readFile(join(process.env.GLON_DATA || join(homedir(), ".glon"), "api-token"), "utf8")).trim();
	const res = await fetch(`${HARNESS}/files?name=${encodeURIComponent(args.name)}&mime=${encodeURIComponent(args.mime)}&space=${encodeURIComponent(args.space)}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: Bun.file(args.path),
	}).catch((e) => fail(`Roostr's harness is not answering on ${HARNESS}: ${e}`));
	const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
	if (!res.ok || !body.id) fail(`Storing ${args.name} in Roostr failed: ${body.error ?? res.status}`);
	// `see` shows the agent the image itself, in this command's result (attachments.ts).
	console.log(JSON.stringify({ id: body.id, name: args.name, mime: args.mime, size, ...(args.mime.startsWith("image/") ? { see: toolImage(body.id) } : {}) }));
}
