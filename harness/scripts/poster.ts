#!/usr/bin/env bun
/**
 * Poster Studio for Roostr agents: Maker-Faire-style typographic posters
 * (https://github.com/niyamax/maker-faire-kochi-poster-studio) rendered
 * to PNG, SVG and a looping MP4, stored as File objects in a space. Run as
 * `roostr-poster` (harness/bin, linked into ~/.local/bin by the harness):
 *
 *   roostr-poster render --space <id> --headline "TEXT" [--text "supporting"]
 *     [--treatment air|flex|packed] [--colour red|white]
 *     [--format portrait|story|square|banner|newsletter]
 *     [--image <path> [--layout window|cutout]] [--logo <png|jpg|svg> | --no-logo] [--svg]
 *     [--video [--curve flow|smooth|steady|punchy|elastic]] [--name N] [--out <path>]
 *   roostr-poster --check
 *   roostr-poster --where
 *
 * The studio lives in a folder that differs per computer: the Project folder
 * (`repo_path`) of this computer's "poster-studio" Capability, else
 * $POSTER_STUDIO_DIR, else ~/Roostr/poster-studio. The poster itself is the
 * studio's own code, run under Node by poster-render.mjs; this side parses
 * options, rasterizes with rsvg-convert, stitches video with ffmpeg and
 * stores the results.
 *
 * Prints one JSON line: {"files": [...stored Files...], ...} or {"error"}
 * with exit 1. `--check` is the "poster-studio" capability's gate
 * (skillmgr.ts).
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { availableParallelism, homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { queryAll, str } from "../src/api";
import { machineId } from "../src/roster";
import { expandHome } from "../src/workspace";

export const CAPABILITY_KEY = "poster-studio";
export const PACKAGE_NAME = "maker-faire-kochi-poster-studio";
export const MIN_NODE = 22;
/** The studio's limit (src/content-limits.js). */
export const HEADLINE_MAX = 120;
const HARNESS = "http://127.0.0.1:7334";
/** The harness's upload limit (authserver maxRequestBodySize). */
const MAX_BYTES = 1024 * 1024 * 1024;
const FPS = 30;
const RENDERER = join(import.meta.dir, "poster-render.mjs");

/** Option values as people say them → the studio's ids. */
export const TREATMENTS = ["air", "flex", "packed"] as const;
export const COLOURS: Readonly<Record<string, string>> = { red: "maker-red", white: "maker" };
export const FORMATS: Readonly<Record<string, string>> = { portrait: "poster", story: "story", square: "square", banner: "banner", newsletter: "newsletter" };
export const LAYOUTS = ["window", "cutout"] as const;
export const CURVES = ["flow", "smooth", "steady", "punchy", "elastic"] as const;

export interface RenderOptions {
	space: string;
	headline: string;
	text: string;
	treatment: string;
	/** The studio's palette id. */
	palette: string;
	/** The studio's format id. */
	format: string;
	image: string;
	layout: string;
	/** An image to put where the studio's Maker Faire Kochi logo goes; "" keeps the studio's. */
	logo: string;
	/** False drops the footer logo altogether. */
	showLogo: boolean;
	svg: boolean;
	video: boolean;
	curve: string;
	name: string;
	out: string;
}

/** Where the folder came from, said in errors so a person knows what to change. */
export type FolderSource = "capability" | "env" | "default";

/**
 * The studio folder: this computer's Capability's Project folder, else
 * $POSTER_STUDIO_DIR, else ~/Roostr/poster-studio. `capabilityFolder` is the
 * store lookup (a stub in tests).
 */
export async function posterFolder(capabilityFolder: () => Promise<string> = storedFolder, env: Record<string, string | undefined> = process.env, home = homedir()): Promise<{ dir: string; from: FolderSource }> {
	const stored = (await capabilityFolder().catch(() => "")).trim();
	if (stored) return { dir: resolve(expandHome(stored)), from: "capability" };
	const fromEnv = env.POSTER_STUDIO_DIR?.trim();
	if (fromEnv) return { dir: resolve(expandHome(fromEnv)), from: "env" };
	return { dir: join(home, "Roostr", "poster-studio"), from: "default" };
}

/** The `repo_path` of the poster-studio Capability served by this computer; "" when there is none (or no store). */
async function storedFolder(): Promise<string> {
	const me = await machineId();
	const rows = await queryAll({ type: "capability", filters: [{ key: "key", condition: "equal", value: CAPABILITY_KEY }] });
	const mine = rows
		.filter((r) => str(r.fields, "key") === CAPABILITY_KEY && (r.fields["served_by"]?.linkValue?.targetId || str(r.fields, "served_by")) === me)
		.sort((a, b) => a.createdAt - b.createdAt);
	return mine.map((r) => str(r.fields, "repo_path").trim()).find(Boolean) ?? "";
}

const describe = (f: { dir: string; from: FolderSource }): string =>
	`${f.dir} (${f.from === "capability" ? "this computer's Poster Studio Capability's Project folder" : f.from === "env" ? "$POSTER_STUDIO_DIR" : "the default; set the Capability's Project folder to use another"})`;

/** Whether `version` (v24.15.0) is Node `min` or newer. */
export function nodeAtLeast(version: string, min = MIN_NODE): boolean {
	const major = Number(version.trim().replace(/^v/, "").split(".")[0]);
	return Number.isFinite(major) && major >= min;
}

/** The headline as the studio takes it (upper case, `\n` = new line), or why it can't be. */
export function readHeadline(raw: string): { headline: string } | { error: string } {
	const headline = raw.replace(/\\n/g, "\n").replace(/\r\n?/g, "\n").toUpperCase().split("\n").map((l) => l.trimEnd()).join("\n").trim();
	if (!headline) return { error: "--headline is required: the poster's big text, 2-4 short lines (\\n or a new line between lines)." };
	if (headline.length > HEADLINE_MAX) return { error: `The headline is ${headline.length} characters; Poster Studio takes at most ${HEADLINE_MAX}. Shorten it.` };
	const bad = [...new Set(headline.replace(/[A-Z0-9 &!?\n.-]/g, ""))];
	if (bad.length) return { error: `The headline can only use the letters A-Z, digits, spaces and & ! ? . - (not ${bad.map((c) => JSON.stringify(c)).join(" ")}). Spell those out or drop them.` };
	return { headline };
}

const VALUED = ["space", "headline", "text", "treatment", "colour", "color", "format", "image", "layout", "logo", "curve", "name", "out"];
const SWITCHES = ["svg", "video", "no-logo"];

/** `render`'s arguments (after the word `render`), checked. */
export function parseRender(argv: string[]): RenderOptions | { error: string } {
	const got: Record<string, string> = {};
	const on = new Set<string>();
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!a.startsWith("--")) return { error: `Unexpected "${a}": every option is --name value (quote text with spaces).` };
		const key = a.slice(2);
		if (SWITCHES.includes(key)) on.add(key);
		else if (VALUED.includes(key)) {
			const value = argv[i + 1];
			if (value === undefined || (value.startsWith("--") && key !== "text" && key !== "headline")) return { error: `--${key} needs a value.` };
			got[key === "color" ? "colour" : key] = value;
			i++;
		} else return { error: `Unknown option --${key}. Options: ${[...VALUED.filter((v) => v !== "color"), ...SWITCHES].map((v) => `--${v}`).join(" ")}.` };
	}
	const pick = (key: string, allowed: readonly string[], fallback: string): string | { error: string } => {
		const v = (got[key] ?? fallback).trim().toLowerCase();
		return allowed.includes(v) ? v : { error: `--${key} is one of ${allowed.join(", ")} (not "${got[key]}").` };
	};
	const treatment = pick("treatment", TREATMENTS, "air");
	const colour = pick("colour", Object.keys(COLOURS), "red");
	const format = pick("format", Object.keys(FORMATS), "portrait");
	const layout = pick("layout", LAYOUTS, "window");
	const curve = pick("curve", CURVES, "flow");
	for (const v of [treatment, colour, format, layout, curve]) if (typeof v !== "string") return v;
	const head = readHeadline(got.headline ?? "");
	if ("error" in head) return head;
	if (got.layout && !got.image) return { error: "--layout is how an --image sits on the poster; give --image <path> too." };
	if (got.logo && on.has("no-logo")) return { error: "--logo puts your image where the logo goes and --no-logo leaves it out: give one of them." };
	if (!got.space && !got.out) return { error: "--space <space id> is required (the space the Files belong to); or --out <path> to only write files here." };
	return {
		space: got.space ?? "",
		headline: head.headline,
		text: (got.text ?? "").replace(/\\n/g, "\n").replace(/\r\n?/g, "\n").trim(),
		treatment: treatment as string,
		palette: COLOURS[colour as string],
		format: FORMATS[format as string],
		image: got.image ? resolve(expandHome(got.image)) : "",
		layout: layout as string,
		logo: got.logo ? resolve(expandHome(got.logo)) : "",
		showLogo: !on.has("no-logo"),
		svg: on.has("svg"),
		video: on.has("video"),
		curve: curve as string,
		name: (got.name ?? "").trim(),
		out: got.out ? resolve(expandHome(got.out)) : "",
	};
}

function fail(message: string): never {
	console.log(JSON.stringify({ error: message }));
	process.exit(1);
}

async function run(cmd: string[], cwd?: string): Promise<{ code: number; out: string; err: string }> {
	try {
		const proc = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
		const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
		return { code, out, err };
	} catch {
		return { code: 127, out: "", err: `${cmd[0]}: not found` };
	}
}

/** Run the studio's renderer on `job`; its JSON answer, or a failure in words. */
async function renderSvgs(job: Record<string, unknown>, work: string): Promise<{ width: number; height: number; seconds: number; frames: number } | { error: string }> {
	const file = join(work, "job.json");
	writeFileSync(file, JSON.stringify({ ...job, work }));
	const res = await run(["node", RENDERER, file]);
	const line = res.out.trim().split("\n").pop() ?? "";
	try {
		return JSON.parse(line);
	} catch {
		return { error: `Poster Studio's renderer failed: ${(res.err || res.out).trim().split("\n").slice(-4).join(" | ").slice(0, 400) || `exit ${res.code}`}` };
	}
}

const rasterize = (svg: string, png: string, cwd: string, extra: string[] = []) => run(["rsvg-convert", ...extra, svg, "-o", png], cwd);

/**
 * Why the studio at `dir` can't render, or "" when it can: the right
 * package, Node 22+, its node_modules, rsvg-convert and ffmpeg, and a tiny
 * poster drawn end to end.
 */
export async function studioProblem(dir: string): Promise<string> {
	const pkg = join(dir, "package.json");
	if (!existsSync(pkg)) return `No Poster Studio in ${dir}: no package.json there.`;
	let name = "";
	try {
		name = (JSON.parse(readFileSync(pkg, "utf8")) as { name?: string }).name ?? "";
	} catch {
		return `${pkg} is not valid JSON.`;
	}
	if (name !== PACKAGE_NAME) return `${dir} holds "${name || "an unnamed package"}", not Poster Studio (${PACKAGE_NAME}).`;
	const node = await run(["node", "--version"]);
	if (node.code !== 0) return "Node is not installed: run `brew install node` (Poster Studio needs Node 22 or newer).";
	if (!nodeAtLeast(node.out)) return `Node ${node.out.trim()} is older than ${MIN_NODE}: run \`brew upgrade node\`.`;
	if (!existsSync(join(dir, "node_modules"))) return `Poster Studio in ${dir} has no node_modules: run \`npm ci\` there.`;
	if ((await run(["rsvg-convert", "--version"])).code !== 0) return "rsvg-convert is not installed: run `brew install librsvg` (posters are rasterized with it).";
	if ((await run(["ffmpeg", "-version"])).code !== 0) return "ffmpeg is not installed: run `brew install ffmpeg` (videos and images go through it).";
	const work = mkdtempSync(join(tmpdir(), "roostr-poster-check-"));
	try {
		const svg = await renderSvgs({ studio: dir, headline: "OK", text: "", treatment: "air", palette: "maker-red", format: "square", curve: "flow", image: "", layout: "window", video: false, fps: FPS }, work);
		if ("error" in svg) return svg.error;
		const png = join(work, "poster.png");
		const raster = await rasterize(join(work, "poster.svg"), png, work, ["-w", "64"]);
		if (raster.code !== 0 || !existsSync(png)) return `rsvg-convert could not draw a test poster: ${raster.err.trim().slice(0, 300)}`;
		return "";
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

async function check(): Promise<never> {
	const folder = await posterFolder();
	const problem = await studioProblem(folder.dir);
	if (problem) fail(`${problem} [folder: ${describe(folder)}]`);
	console.log(JSON.stringify({ ok: true, folder: folder.dir, from: folder.from }));
	process.exit(0);
}

async function store(path: string, name: string, mime: string, space: string): Promise<string> {
	const bytes = statSync(path).size;
	if (bytes > MAX_BYTES) fail(`${name} is ${(bytes / 1024 ** 3).toFixed(1)} GB, over Roostr's 1 GB file limit.`);
	const token = (await readFile(join(process.env.GLON_DATA || join(homedir(), ".glon"), "api-token"), "utf8")).trim();
	const res = await fetch(`${HARNESS}/files?name=${encodeURIComponent(name)}&mime=${encodeURIComponent(mime)}&space=${encodeURIComponent(space)}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${token}` },
		body: Bun.file(path),
	});
	const body = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
	if (!res.ok || !body.id) fail(`Storing ${name} in Roostr failed: ${body.error ?? res.status}`);
	return body.id;
}

/** A File name from the headline: "SUMMER MAKER NIGHT.png". */
export function posterName(headline: string, given = ""): string {
	return (given || headline.replace(/\s+/g, " ").trim()).slice(0, 80).replace(/[\\/:*?"<>|]/g, "").trim() || "Poster";
}

async function stitch(work: string, frames: number, out: string): Promise<void> {
	const svgs = readdirSync(work).filter((f) => /^f\d{5}\.svg$/.test(f)).sort();
	if (svgs.length !== frames) fail(`The renderer wrote ${svgs.length} of ${frames} frames.`);
	let next = 0;
	const worker = async () => {
		while (next < svgs.length) {
			const svg = svgs[next++];
			const res = await rasterize(svg, svg.replace(/\.svg$/, ".png"), work);
			if (res.code !== 0) fail(`rsvg-convert failed on frame ${svg}: ${res.err.trim().slice(0, 300)}`);
		}
	};
	await Promise.all(Array.from({ length: Math.max(2, availableParallelism() - 1) }, worker));
	const res = await run(["ffmpeg", "-y", "-loglevel", "error", "-framerate", String(FPS), "-i", join(work, "f%05d.png"), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "18", "-movflags", "+faststart", out]);
	if (res.code !== 0) fail(`ffmpeg could not stitch the video: ${res.err.trim().slice(-400)}`);
}

async function render(opts: RenderOptions): Promise<void> {
	const folder = await posterFolder();
	const problem = await studioProblem(folder.dir);
	if (problem) fail(`Poster Studio is not ready: ${problem} [folder: ${describe(folder)}]`);
	const work = mkdtempSync(join(tmpdir(), "roostr-poster-"));
	try {
		const made = await renderSvgs({ studio: folder.dir, headline: opts.headline, text: opts.text, treatment: opts.treatment, palette: opts.palette, format: opts.format, curve: opts.curve, image: opts.image, layout: opts.layout, logo: opts.logo, showLogo: opts.showLogo, video: opts.video, fps: FPS }, work);
		if ("error" in made) fail(made.error);
		const svg = join(work, "poster.svg");
		const png = join(work, "poster.png");
		const raster = await rasterize(svg, png, work);
		if (raster.code !== 0 || !existsSync(png)) fail(`rsvg-convert could not draw the poster: ${raster.err.trim().slice(0, 300)}`);
		const outputs: Array<{ path: string; ext: string; mime: string }> = [{ path: png, ext: "png", mime: "image/png" }];
		if (opts.svg) outputs.push({ path: svg, ext: "svg", mime: "image/svg+xml" });
		if (opts.video) {
			const mp4 = join(work, "poster.mp4");
			await stitch(work, made.frames, mp4);
			outputs.push({ path: mp4, ext: "mp4", mime: "video/mp4" });
		}
		const base = posterName(opts.headline, opts.name);
		const files: Array<Record<string, unknown>> = [];
		for (const o of outputs) {
			const name = `${base}.${o.ext}`;
			const file: Record<string, unknown> = { name, mime: o.mime, size: statSync(o.path).size };
			if (opts.out) {
				const kept = `${opts.out.replace(/\.(png|svg|mp4)$/i, "")}.${o.ext}`;
				mkdirSync(dirname(kept), { recursive: true });
				copyFileSync(o.path, kept);
				file.path = kept;
			}
			if (opts.space) file.id = await store(o.path, name, o.mime, opts.space);
			files.push(file);
		}
		console.log(JSON.stringify({ files, width: made.width, height: made.height, ...(opts.video ? { seconds: made.seconds, fps: FPS } : {}) }));
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	if (process.argv.includes("--check")) await check();
	if (process.argv.includes("--where")) {
		const folder = await posterFolder();
		console.log(JSON.stringify({ folder: folder.dir, from: folder.from }));
		process.exit(0);
	}
	if (process.argv[2] !== "render") fail("Usage: roostr-poster render --space <id> --headline \"TEXT\" [options] | --check | --where");
	const opts = parseRender(process.argv.slice(3));
	if ("error" in opts) fail(opts.error);
	await render(opts);
}
