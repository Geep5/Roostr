/** `roostr-mail` (harness/scripts/mail.ts): what it sends, to whom, and what it refuses. */
import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_HTML_BYTES, MAX_MESSAGE_BYTES, base64Lines, buildMime, composeMail, headerText, htmlToText, parseMailArgs, type MailArgs } from "../scripts/mail";

const png = new Uint8Array(300).map((_, i) => i % 256);

function mail(html: string, images = [{ cid: "shot1", name: "shot1.png", mime: "image/png", bytes: png }]) {
	return buildMime({ from: "grant@matcherino.com", to: ["grant@matcherino.com"], cc: [], subject: "Matcherino digest - Dec 6", html, text: "Plain digest", images }, "B");
}

test("the message is text plus HTML-with-images, each image found by its Content-ID", () => {
	const raw = mail('<p>Hi</p><img src="cid:shot1" width="560">');
	expect(raw).toContain('Content-Type: multipart/alternative; boundary="alt-B"');
	expect(raw).toContain('Content-Type: multipart/related; boundary="rel-B"; type="text/html"');
	// Text first (least preferred), then the related HTML.
	expect(raw.indexOf("text/plain")).toBeLessThan(raw.indexOf("text/html"));
	expect(raw).toContain(`--alt-B\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from("Plain digest").toString("base64")}`);
	expect(raw).toContain("Content-ID: <shot1>\r\nContent-Disposition: inline; filename=\"shot1.png\"");
	expect(raw.endsWith("--rel-B--\r\n\r\n--alt-B--\r\n")).toBe(true);
	expect(raw).toContain("To: grant@matcherino.com\r\n");
	expect(raw).not.toContain("Cc:");
	// The image comes back byte for byte.
	const body = raw.split("Content-Disposition: inline; filename=\"shot1.png\"\r\n\r\n")[1].split("\r\n\r\n--rel-B--")[0];
	expect(new Uint8Array(Buffer.from(body.replaceAll("\r\n", ""), "base64"))).toEqual(png);
});

test("base64 bodies wrap at 76 characters", () => {
	const lines = base64Lines(png).split("\r\n");
	expect(lines.length).toBe(Math.ceil(400 / 76));
	expect(lines.slice(0, -1).every((l) => l.length === 76)).toBe(true);
	expect(mail('<img src="cid:shot1">').split("\r\n").every((l) => l.length <= 998)).toBe(true);
});

test("a non-ASCII subject is encoded; ASCII stays as it is", () => {
	expect(headerText("Matcherino digest - Dec 6")).toBe("Matcherino digest - Dec 6");
	expect(headerText("Digest 📰")).toBe(`=?UTF-8?B?${Buffer.from("Digest 📰").toString("base64")}?=`);
});

test("every image the HTML shows must be given, and every image given shown", () => {
	expect(() => mail('<img src="cid:shot2">')).toThrow("cid:shot2 but no --inline image");
	expect(() => mail("<p>no images</p>")).toThrow("--inline shot1 is never shown");
});

test("the text part comes from the HTML when none is given, links kept", () => {
	expect(htmlToText('<style>p{}</style><h1>Dec 6</h1><p>A &amp; B <a href="https://roostr.space/app/object/x">Open in Roostr</a></p><p>Next</p>')).toBe("Dec 6\nA & B Open in Roostr (https://roostr.space/app/object/x)\nNext");
});

function files(content: string, image?: Uint8Array, format: "html" | "markdown" = "html"): MailArgs {
	const dir = mkdtempSync(join(tmpdir(), "mail-test-"));
	writeFileSync(join(dir, "d.body"), content);
	if (image) writeFileSync(join(dir, "s.jpg"), image);
	return { as: "grant@matcherino.com", to: ["grant@matcherino.com"], cc: [], subject: "s", body: { format, path: join(dir, "d.body") }, inline: image || format === "html" ? [{ cid: "s", path: join(dir, "s.jpg") }] : [] };
}

test("it refuses a missing image, a message over the size cap, and HTML Gmail would clip", () => {
	expect(() => composeMail(files('<img src="cid:s">'))).toThrow("No --inline s image file at");
	expect(() => composeMail(files('<img src="cid:s">', new Uint8Array(MAX_MESSAGE_BYTES)))).toThrow("over the 20 MB limit");
	expect(() => composeMail(files(`<img src="cid:s">${"x".repeat(MAX_HTML_BYTES)}`, png))).toThrow("Gmail clips HTML");
	const raw = composeMail(files('<p>Hi</p><img src="cid:s">', png));
	expect(raw).toContain("Content-Type: image/jpeg");
	expect(raw).toContain(Buffer.from("Hi").toString("base64").slice(0, 2));
});

test("--markdown is sent as styled HTML with the Markdown itself as the text part", () => {
	const md = "# 🐓 Matcherino\n\n![chart](cid:s)\n\n> **them:** hi";
	const raw = composeMail(files(md, png, "markdown"));
	const part = (type: string) => Buffer.from(raw.split(`Content-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n`)[1].split("\r\n\r\n")[0].replaceAll("\r\n", ""), "base64").toString("utf8");
	expect(part("text/plain")).toBe(md);
	expect(part("text/html")).toContain('<h1 style="');
	expect(part("text/html")).toContain('<img src="cid:s" alt="chart" width="560"');
	expect(raw).toContain("Content-ID: <s>");
	// The cid checks hold for Markdown too.
	expect(() => composeMail(files("![x](cid:nope)", undefined, "markdown"))).toThrow("cid:nope but no --inline image");
});

test("arguments: required ones, recipients checked, inline images as cid=path", () => {
	const ok = parseMailArgs(["--as", "grant@matcherino.com", "--to", "grant@matcherino.com, kim@x.com", "--subject", "S", "--html", "/tmp/d.html", "--inline", "a=/tmp/a.jpg", "--inline", "b.2=/tmp/b.png"]);
	expect(ok).toEqual({ as: "grant@matcherino.com", to: ["grant@matcherino.com", "kim@x.com"], cc: [], subject: "S", body: { format: "html", path: "/tmp/d.html" }, text: undefined, inline: [{ cid: "a", path: "/tmp/a.jpg" }, { cid: "b.2", path: "/tmp/b.png" }] });
	expect(parseMailArgs(["--as", "g@m.com", "--to", "a@b.com", "--subject", "S", "--markdown", "/tmp/d.md"])).toMatchObject({ body: { format: "markdown", path: "/tmp/d.md" } });
	const error = (argv: string[]) => (parseMailArgs(argv) as { error: string }).error;
	expect(error(["--as", "g@m.com", "--to", "a@b.com", "--subject", "S"])).toContain("exactly one of --markdown");
	expect(error(["--as", "g@m.com", "--to", "a@b.com", "--subject", "S", "--html", "/a", "--markdown", "/b"])).toContain("exactly one of --markdown");
	const base = ["--as", "g@m.com", "--subject", "S", "--html", "/d.html"];
	expect(error(base)).toContain("--to is required");
	expect(error([...base, "--to", "not-an-email"])).toContain('"not-an-email" is not an email address');
	expect(error([...base, "--to", "a@b.com", "--inline", "noequals"])).toContain("<cid>=<image path>");
	expect(error([...base, "--to", "a@b.com", "--inline", "a b=/x.png"])).toContain("may only use letters");
	expect(error([...base, "--to", "a@b.com", "--inline", "a=/x.png", "--inline", "a=/y.png"])).toContain('cid "a" is given twice');
	expect(error([...base, "--to", "a@b.com", "--bcc", "x@y.com"])).toContain("Unexpected --bcc");
	expect(error([...base, "--to", "a@b.com", "--subject", "again"])).toBe("--subject is given twice.");
});
