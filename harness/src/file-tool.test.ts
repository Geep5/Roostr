/** `roostr-file` (harness/scripts/file.ts): which file it stores, as what, where. */
import { expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseFileArgs } from "../scripts/file";

const mime = (p: string) => (p.endsWith(".pdf") ? "application/pdf" : "application/octet-stream");

test("a file is stored under its own name and the type its extension says, unless named", () => {
	expect(parseFileArgs(["--space", "s1", "~/r/Report.pdf"], mime)).toEqual({ space: "s1", path: join(homedir(), "r/Report.pdf"), name: "Report.pdf", mime: "application/pdf" });
	expect(parseFileArgs(["/tmp/x.pdf", "--space", "s1", "--name", "Brawl Stars - November 2026.pdf", "--mime", "image/png"], mime)).toMatchObject({ name: "Brawl Stars - November 2026.pdf", mime: "image/png" });
});

test("it needs a space and exactly one file", () => {
	const error = (argv: string[]) => (parseFileArgs(argv, mime) as { error: string }).error;
	expect(error(["/tmp/x.pdf"])).toContain("--space <space id> is required");
	expect(error(["--space", "s1"])).toContain("exactly one file path (got 0)");
	expect(error(["--space", "s1", "/a", "/b"])).toContain("got 2");
	expect(error(["--space", "s1", "/a", "--size", "9"])).toContain("Unknown option --size");
	expect(error(["--space", "--name", "x", "/a"])).toBe("--space needs a value.");
});
