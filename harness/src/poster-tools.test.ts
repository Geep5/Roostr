/**
 * The decisions inside `roostr-poster` (harness/scripts/poster.ts): which
 * folder holds Poster Studio on this computer, when the check refuses it,
 * and which options and headlines a render takes.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeAtLeast, parseRender, posterFolder, posterName, readHeadline, studioProblem, type RenderOptions } from "../scripts/poster";

test("the studio folder is the Capability's Project folder, else $POSTER_STUDIO_DIR, else ~/Roostr/poster-studio", async () => {
	const env = { POSTER_STUDIO_DIR: "/opt/studio" };
	expect(await posterFolder(async () => "/Volumes/Work/poster-studio", env, "/Users/a")).toEqual({ dir: "/Volumes/Work/poster-studio", from: "capability" });
	expect(await posterFolder(async () => "~/Design/studio", env, "/Users/a")).toEqual({ dir: join(process.env.HOME ?? "", "Design/studio"), from: "capability" });
	expect(await posterFolder(async () => "", env, "/Users/a")).toEqual({ dir: "/opt/studio", from: "env" });
	expect(await posterFolder(async () => "  ", {}, "/Users/a")).toEqual({ dir: "/Users/a/Roostr/poster-studio", from: "default" });
	// No store (the harness is down): the next source, not a failure.
	expect(await posterFolder(async () => Promise.reject(new Error("connection refused")), env, "/Users/a")).toEqual({ dir: "/opt/studio", from: "env" });
});

test("the check refuses a folder that is not Poster Studio, and says which folder", async () => {
	const dir = mkdtempSync(join(tmpdir(), "poster-check-"));
	try {
		expect(await studioProblem(dir)).toContain(`No Poster Studio in ${dir}`);
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "something-else" }));
		expect(await studioProblem(dir)).toContain(`holds "something-else", not Poster Studio`);
		writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "maker-faire-kochi-poster-studio" }));
		expect(await studioProblem(dir)).toMatch(/node_modules|Node/);
		const cli = Bun.spawnSync(["bun", join(import.meta.dir, "..", "scripts", "poster.ts"), "--check"], {
			env: { ...process.env, POSTER_STUDIO_DIR: join(dir, "missing"), GLON_API: "http://127.0.0.1:9", GLON_DATA: dir },
		});
		expect(cli.exitCode).toBe(1);
		const said = JSON.parse(cli.stdout.toString().trim()) as { error: string };
		expect(said.error).toContain(join(dir, "missing"));
		expect(said.error).toContain("$POSTER_STUDIO_DIR");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("Node 22 or newer passes", () => {
	expect(nodeAtLeast("v22.0.0")).toBe(true);
	expect(nodeAtLeast("v24.15.0\n")).toBe(true);
	expect(nodeAtLeast("v20.11.1")).toBe(false);
	expect(nodeAtLeast("")).toBe(false);
});

test("a headline is set in capitals with \\n as a new line; long or undrawable ones are refused", () => {
	expect(readHeadline("summer\\nmaker night ")).toEqual({ headline: "SUMMER\nMAKER NIGHT" });
	expect(readHeadline("A & B?\r\nYES!")).toEqual({ headline: "A & B?\nYES!" });
	expect(readHeadline("x".repeat(120))).toEqual({ headline: "X".repeat(120) });
	expect((readHeadline("x".repeat(121)) as { error: string }).error).toContain("at most 120");
	expect((readHeadline("let's go") as { error: string }).error).toContain(`"'"`);
	expect((readHeadline("café: 9pm") as { error: string }).error).toMatch(/"É" ":"/);
	expect((readHeadline("  ") as { error: string }).error).toContain("--headline is required");
});

test("render options default to an Air portrait on red paper and map onto the studio's ids", () => {
	const opts = parseRender(["--space", "s1", "--headline", "hello\\nworld", "--text", "Fri 6pm"]) as RenderOptions;
	expect(opts).toMatchObject({ space: "s1", headline: "HELLO\nWORLD", text: "Fri 6pm", treatment: "air", palette: "maker-red", format: "poster", layout: "window", curve: "flow", svg: false, video: false });
	const all = parseRender(["--out", "/tmp/p", "--headline", "x", "--treatment", "Packed", "--color", "white", "--format", "story", "--image", "/tmp/a.png", "--layout", "cutout", "--svg", "--video", "--curve", "elastic"]) as RenderOptions;
	expect(all).toMatchObject({ space: "", out: "/tmp/p", treatment: "packed", palette: "maker", format: "story", image: "/tmp/a.png", layout: "cutout", svg: true, video: true, curve: "elastic" });
});

test("bad options are refused with what is allowed", () => {
	const error = (argv: string[]) => (parseRender(argv) as { error: string }).error;
	const base = ["--space", "s1", "--headline", "HI"];
	expect(error([...base, "--treatment", "bold"])).toBe('--treatment is one of air, flex, packed (not "bold").');
	expect(error([...base, "--format", "a4"])).toContain("portrait, story, square, banner, newsletter");
	expect(error([...base, "--colour", "blue"])).toContain("red, white");
	expect(error([...base, "--curve", "bouncy"])).toContain("flow, smooth, steady, punchy, elastic");
	expect(error([...base, "--layout", "cutout"])).toContain("give --image");
	expect(error([...base, "--size", "big"])).toContain("Unknown option --size");
	expect(error(["--space", "s1", "--headline", "x".repeat(121)])).toContain("at most 120");
	expect(error(["--headline", "HI"])).toContain("--space <space id> is required");
	expect(error([...base, "--treatment"])).toBe("--treatment needs a value.");
});

test("a poster's File is named after its headline", () => {
	expect(posterName("SUMMER\nMAKER NIGHT")).toBe("SUMMER MAKER NIGHT");
	expect(posterName("X", "Launch poster")).toBe("Launch poster");
});

test("the footer logo can be replaced with another image or left out, never both", () => {
	const base = ["--space", "s1", "--headline", "HI"];
	expect(parseRender(base)).toMatchObject({ logo: "", showLogo: true });
	expect(parseRender([...base, "--logo", "/tmp/brand.svg"])).toMatchObject({ logo: "/tmp/brand.svg", showLogo: true });
	expect(parseRender([...base, "--no-logo"])).toMatchObject({ logo: "", showLogo: false });
	expect((parseRender([...base, "--logo", "/tmp/brand.svg", "--no-logo"]) as { error: string }).error).toContain("give one of them");
});

// Renders through a real Poster Studio checkout: set POSTER_STUDIO_DIR to run it.
const studio = process.env.POSTER_STUDIO_DIR ?? "";
test.skipIf(!studio)("a render keeps the studio's logo, swaps in --logo's image, or drops it with --no-logo", () => {
	const work = mkdtempSync(join(tmpdir(), "poster-logo-"));
	try {
		const brand = join(work, "brand.svg");
		writeFileSync(brand, '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="10"><rect width="40" height="10" fill="#123456"/></svg>');
		const svgFor = (extra: Record<string, unknown>, name: string) => {
			const dir = join(work, name);
			mkdirSync(dir);
			const job = join(dir, "job.json");
			writeFileSync(job, JSON.stringify({ studio, headline: "HI", text: "Fri 6pm", treatment: "air", palette: "maker-red", format: "square", curve: "flow", image: "", layout: "window", logo: "", showLogo: true, video: false, fps: 30, work: dir, ...extra }));
			const res = Bun.spawnSync(["node", join(import.meta.dir, "../scripts/poster-render.mjs"), job]);
			expect(res.exitCode).toBe(0);
			return readFileSync(join(dir, "poster.svg"), "utf8");
		};
		const images = (svg: string) => [...svg.matchAll(/<image [^>]*href="([^"]{0,40})/g)].map((m) => m[1]);
		expect(images(svgFor({}, "studio"))).toHaveLength(1);
		expect(images(svgFor({ logo: brand }, "swapped"))).toEqual([expect.stringMatching(/^data:image\/svg\+xml;base64,PHN2Zy/)]);
		expect(images(svgFor({ showLogo: false }, "none"))).toEqual([]);
	} finally {
		rmSync(work, { recursive: true, force: true });
	}
});
