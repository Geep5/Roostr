/** `roostr-shot` (harness/scripts/shot.ts): its arguments, when the page is ready, and which pane it keeps. */
import { expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findPane, parseShotArgs, titleShowsObject } from "../scripts/shot";

test("arguments: one id, email-friendly defaults, JPEG by the --out extension", () => {
	expect(parseShotArgs(["abc-1"])).toEqual({ id: "abc-1", out: join(tmpdir(), "roostr-shot-abc-1.png"), width: 900, height: 700, theme: "light", scale: 2, quality: 80, format: "png" });
	expect(parseShotArgs(["abc", "--out", "/tmp/x.jpg", "--theme", "dark", "--quality", "70"])).toMatchObject({ out: "/tmp/x.jpg", format: "jpeg", theme: "dark", quality: 70 });
	const error = (argv: string[]) => (parseShotArgs(argv) as { error: string }).error;
	expect(error([])).toContain("exactly one object id (got 0)");
	expect(error(["a", "--out", "/tmp/x.gif"])).toContain("must end in .png, .jpg or .jpeg");
	expect(error(["a", "--theme", "blue"])).toBe("--theme is dark or light.");
	expect(error(["a", "--width", "10"])).toContain("--width must be a number from 600");
	expect(error(["a/../b"])).toContain("is not an object id");
});

test("the page is ready once the tab is titled with this object, not the boot screen, skeleton or another page", () => {
	expect(titleShowsObject("Roostr", "Brawl Stars Overview")).toBe(false);
	expect(titleShowsObject("Loading… — glon", "Brawl Stars Overview")).toBe(false);
	expect(titleShowsObject("", "")).toBe(false);
	expect(titleShowsObject("Matcherino — glon", "Publishers")).toBe(false);
	expect(titleShowsObject("Brawl Stars Overview — glon", "Brawl Stars Overview")).toBe(true);
	expect(titleShowsObject("Untitled — glon", "")).toBe(true);
});

/** A fake app screenshot: backdrop everywhere, the given panels drawn as content-ish blocks. */
function screen(width: number, height: number, panels: Array<[number, number]>, tabBar = 20, handle?: number): Uint8ClampedArray {
	const data = new Uint8ClampedArray(width * height * 4);
	const set = (x: number, y: number, v: number) => data.set([v, v, v, 255], (y * width + x) * 4);
	for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) set(x, y, 20);
	for (let y = 0; y < tabBar; y++) for (let x = 0; x < width; x++) set(x, y, 40);
	for (const [l, r] of panels) for (let y = tabBar + 5; y < height - 4; y++) for (let x = l; x < r; x++) set(x, y, (x + y) % 7 === 0 ? 200 : 30);
	// A resize handle in a gutter, a few rows tall.
	if (handle !== undefined) for (let y = height / 2 - 3; y < height / 2 + 3; y++) set(handle, y, 90);
	return data;
}

test("the object pane is the widest panel before the last, cropped below the tab bar", () => {
	// rail, sidebar, object page, properties, chat
	const data = screen(400, 200, [[2, 12], [15, 60], [64, 230], [234, 300], [304, 396]], 20, 232);
	expect(findPane(data, 400, 200)).toEqual({ x: 64, y: 25, width: 166, height: 171 });
	// Only the object page beside a narrow rail: still found.
	expect(findPane(screen(400, 200, [[2, 20], [30, 380]]), 400, 200)).toMatchObject({ x: 30, width: 350 });
	expect(findPane(screen(400, 200, []), 400, 200)).toBeNull();
	// A frame caught mid-redraw (a sliver of a pane) is not taken for the page.
	expect(findPane(screen(400, 200, [[2, 20], [30, 80]]), 400, 200)).toBeNull();
});
