#!/usr/bin/env bun
/**
 * Send an email with inline images from a Google account Roostr holds, for
 * agents whose reports should read well (the daily digest). Run as
 * `roostr-mail` (harness/bin, linked into ~/.local/bin by the harness):
 *
 *   roostr-mail --as <account> --to <a@x,b@y> [--cc <emails>] --subject <s>
 *     (--markdown <file.md> | --html <file.html>) [--text <file.txt>]
 *     [--inline <cid>=<image path>]...
 *
 * --markdown is written as an email-safe HTML page (mail-markdown.ts) and
 * sent with the Markdown itself as the plain-text part; --html is sent as
 * written, its text part made from it. Either shows an image by its cid
 * (`![alt](cid:x)`, `<img src="cid:x">`); each rides along as a part of
 * the message (multipart/related), which Gmail displays in place - it
 * strips `data:` images, and nothing is uploaded anywhere. --text replaces
 * the plain-text part. The message goes to exactly the --to/--cc
 * addresses, sent by `gws-as <account>` (Gmail's raw upload). Prints
 * {"id"} or {"error"} with exit 1.
 */
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { markdownEmail } from "./mail-markdown";

/** Gmail takes 25 MB a message; stay well under it. */
export const MAX_MESSAGE_BYTES = 20 * 1024 * 1024;
/** Gmail cuts the HTML body off ("[Message clipped]") past about 102 KB. */
export const MAX_HTML_BYTES = 100 * 1024;

const IMAGE_TYPES: Readonly<Record<string, string>> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const EMAIL = /^[^\s@<>,"]+@[^\s@<>,"]+\.[^\s@<>,"]+$/;
const CID = /^[A-Za-z0-9._-]+$/;
const USAGE = "Usage: roostr-mail --as <account> --to <emails> [--cc <emails>] --subject <s> (--markdown <file.md> | --html <file.html>) [--text <file.txt>] [--inline <cid>=<image path>]...";

export interface MailArgs {
	as: string;
	to: string[];
	cc: string[];
	subject: string;
	/** The message's words: HTML sent as written, or Markdown made into HTML. */
	body: { format: "html" | "markdown"; path: string };
	text?: string;
	inline: Array<{ cid: string; path: string }>;
}

function expand(path: string): string {
	return resolve(path.replace(/^~(?=\/|$)/, homedir()));
}

function emails(flag: string, value: string): string[] | { error: string } {
	const list = value.split(",").map((e) => e.trim()).filter(Boolean);
	const bad = list.find((e) => !EMAIL.test(e));
	if (bad !== undefined) return { error: `${flag}: "${bad}" is not an email address.` };
	return list;
}

/** The command line, checked. */
export function parseMailArgs(argv: string[]): MailArgs | { error: string } {
	const got: Record<string, string> = {};
	const inline: MailArgs["inline"] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (!["--as", "--to", "--cc", "--subject", "--html", "--markdown", "--text", "--inline"].includes(a)) return { error: `Unexpected ${a}. ${USAGE}` };
		const value = argv[i + 1];
		if (value === undefined || value.startsWith("--")) return { error: `${a} needs a value.` };
		i++;
		if (a === "--inline") {
			const eq = value.indexOf("=");
			const cid = value.slice(0, eq);
			if (eq <= 0 || !value.slice(eq + 1)) return { error: `--inline takes <cid>=<image path> (got "${value}").` };
			if (!CID.test(cid)) return { error: `--inline: cid "${cid}" may only use letters, digits, ".", "_" and "-".` };
			if (inline.some((x) => x.cid === cid)) return { error: `--inline: cid "${cid}" is given twice.` };
			inline.push({ cid, path: expand(value.slice(eq + 1)) });
		} else if (got[a.slice(2)] !== undefined) return { error: `${a} is given twice.` };
		else got[a.slice(2)] = value;
	}
	for (const need of ["as", "to", "subject"]) if (!got[need]) return { error: `--${need} is required. ${USAGE}` };
	if ((got.html === undefined) === (got.markdown === undefined)) return { error: `Give the message as exactly one of --markdown <file.md> or --html <file.html>. ${USAGE}` };
	if (!EMAIL.test(got.as)) return { error: `--as: "${got.as}" is not an email address.` };
	const to = emails("--to", got.to);
	if ("error" in to) return to;
	const cc = got.cc ? emails("--cc", got.cc) : [];
	if ("error" in cc) return cc;
	if (to.length === 0) return { error: "--to needs at least one address." };
	if (/[\r\n]/.test(got.subject)) return { error: "--subject must be one line." };
	const body = got.markdown !== undefined ? { format: "markdown" as const, path: expand(got.markdown) } : { format: "html" as const, path: expand(got.html) };
	return { as: got.as, to, cc, subject: got.subject, body, text: got.text ? expand(got.text) : undefined, inline };
}

export interface MailContent {
	from: string;
	to: string[];
	cc: string[];
	subject: string;
	html: string;
	text: string;
	images: Array<{ cid: string; name: string; mime: string; bytes: Uint8Array }>;
}

/** Base64 in 76-character lines, as MIME wants. */
export function base64Lines(bytes: Uint8Array): string {
	const flat = Buffer.from(bytes).toString("base64");
	const lines: string[] = [];
	for (let i = 0; i < flat.length; i += 76) lines.push(flat.slice(i, i + 76));
	return lines.join("\r\n");
}

/** A header value, RFC 2047-encoded when it is not plain ASCII. */
export function headerText(value: string): string {
	if (/^[\x20-\x7e]*$/.test(value)) return value;
	return `=?UTF-8?B?${Buffer.from(value, "utf8").toString("base64")}?=`;
}

/** Readable text from HTML, for the plain-text part when none is given. */
export function htmlToText(html: string): string {
	return html
		.replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, "")
		.replace(/<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, label: string) => {
			const text = label.replace(/<[^>]+>/g, "").trim();
			return text && text !== href ? `${text} (${href})` : href;
		})
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|tr|h[1-6]|li|table)>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/[ \t]+/g, " ")
		.replace(/ *\n */g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** The cids an HTML body shows. */
export function referencedCids(html: string): string[] {
	return [...new Set([...html.matchAll(/cid:([A-Za-z0-9._-]+)/g)].map((m) => m[1]))];
}

/**
 * The whole message: multipart/alternative of the text and a
 * multipart/related of the HTML with its images, each image by Content-ID.
 * Every image must be shown by the HTML and every cid it shows given.
 */
export function buildMime(mail: MailContent, boundarySeed = crypto.randomUUID().replaceAll("-", "")): string {
	const shown = referencedCids(mail.html);
	const missing = shown.filter((cid) => !mail.images.some((i) => i.cid === cid));
	if (missing.length > 0) throw new Error(`The HTML shows cid:${missing.join(", cid:")} but no --inline image has that cid.`);
	const unused = mail.images.filter((i) => !shown.includes(i.cid)).map((i) => i.cid);
	if (unused.length > 0) throw new Error(`--inline ${unused.join(", ")} is never shown by the HTML (it needs <img src="cid:${unused[0]}">).`);
	const alt = `alt-${boundarySeed}`;
	const rel = `rel-${boundarySeed}`;
	const utf8 = (s: string) => base64Lines(new TextEncoder().encode(s));
	const lines = [`From: ${mail.from}`, `To: ${mail.to.join(", ")}`, ...(mail.cc.length ? [`Cc: ${mail.cc.join(", ")}`] : []), `Subject: ${headerText(mail.subject)}`, `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`, "MIME-Version: 1.0", `Content-Type: multipart/alternative; boundary="${alt}"`, ""];
	lines.push(`--${alt}`, "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", utf8(mail.text), "");
	lines.push(`--${alt}`, `Content-Type: multipart/related; boundary="${rel}"; type="text/html"`, "");
	lines.push(`--${rel}`, "Content-Type: text/html; charset=UTF-8", "Content-Transfer-Encoding: base64", "", utf8(mail.html), "");
	for (const image of mail.images) {
		const name = image.name.replace(/["\r\n\\]/g, "_");
		lines.push(`--${rel}`, `Content-Type: ${image.mime}; name="${name}"`, "Content-Transfer-Encoding: base64", `Content-ID: <${image.cid}>`, `Content-Disposition: inline; filename="${name}"`, "", base64Lines(image.bytes), "");
	}
	lines.push(`--${rel}--`, "", `--${alt}--`, "");
	return lines.join("\r\n");
}

/** Read what the arguments name and build the message, refusing anything Gmail would mangle or refuse. */
export function composeMail(args: MailArgs): string {
	const read = (path: string, what: string): Buffer => {
		try {
			if (!statSync(path).isFile()) throw new Error();
			return readFileSync(path);
		} catch {
			throw new Error(`No ${what} file at ${path}.`);
		}
	};
	const source = read(args.body.path, `--${args.body.format}`).toString("utf8");
	const html = args.body.format === "markdown" ? markdownEmail(source, args.subject) : source;
	if (Buffer.byteLength(html) > MAX_HTML_BYTES) throw new Error(`The HTML is ${(Buffer.byteLength(html) / 1024).toFixed(0)} KB; Gmail clips HTML past ~102 KB. Keep it under ${MAX_HTML_BYTES / 1024} KB (images go by cid and don't count).`);
	const text = args.text ? read(args.text, "--text").toString("utf8") : args.body.format === "markdown" ? source : htmlToText(html);
	const images = args.inline.map(({ cid, path }) => {
		const mime = IMAGE_TYPES[extname(path).toLowerCase()];
		if (!mime) throw new Error(`--inline ${cid}: ${path} is not a .png, .jpg, .gif or .webp image.`);
		return { cid, name: `${cid}${extname(path).toLowerCase()}`, mime, bytes: read(path, `--inline ${cid} image`) };
	});
	const raw = buildMime({ from: args.as, to: args.to, cc: args.cc, subject: args.subject, html, text, images });
	if (raw.length > MAX_MESSAGE_BYTES) throw new Error(`The message is ${(raw.length / 1024 ** 2).toFixed(1)} MB, over the ${MAX_MESSAGE_BYTES / 1024 ** 2} MB limit (Gmail takes 25 MB). Use fewer or smaller images (JPEG, ~1100 px wide).`);
	return raw;
}

function fail(message: string): never {
	console.log(JSON.stringify({ error: message }));
	process.exit(1);
}

if (import.meta.main) {
	const args = parseMailArgs(process.argv.slice(2));
	if ("error" in args) fail(args.error);
	let raw: string;
	try {
		raw = composeMail(args);
	} catch (err) {
		fail(err instanceof Error ? err.message : String(err));
	}
	// gws uploads only from its working directory: the message goes in a private temp one.
	const dir = mkdtempSync(join(tmpdir(), "roostr-mail-"));
	try {
		writeFileSync(join(dir, "message.eml"), raw, { mode: 0o600 });
		const proc = Bun.spawnSync(["gws-as", args.as, "gmail", "users", "messages", "send", "--params", '{"userId":"me"}', "--upload", "message.eml", "--upload-content-type", "message/rfc822"], { cwd: dir, stdout: "pipe", stderr: "pipe" });
		const out = proc.stdout.toString();
		const start = out.indexOf("{");
		let reply: { id?: string; error?: { message?: string } } = {};
		try {
			reply = start >= 0 ? JSON.parse(out.slice(start)) : {};
		} catch {
			/* not JSON */
		}
		if (proc.exitCode !== 0 || !reply.id) fail(`Gmail did not send it: ${reply.error?.message ?? (proc.stderr.toString().trim() || out.trim() || `gws-as exited ${proc.exitCode}`)}`);
		console.log(JSON.stringify({ id: reply.id }));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}
