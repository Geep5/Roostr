/**
 * Markdown → email-safe HTML for `roostr-mail --markdown` (mail.ts). The
 * Markdown is read the way agents' Markdown is read everywhere in Roostr
 * (src/markdown.ts: one block per line, indentation nests, `**bold**`,
 * `*italic*`, `~~strike~~`, `` `code` ``, `[text](url)`), plus what an email
 * needs on top: `---` rules, images `![alt](cid:name)` (shown 560 px wide,
 * the bytes given with --inline) and bare https links made clickable.
 * Every style is inline (Gmail drops <style>), the page is one centred
 * column at most 600 px wide in the system font, and a run of `>` lines is
 * one soft grey card - how a digest shows an email's or a DM's words.
 */
import { MARK, STYLE, inlineMarks, mdToTree, type Mark, type MdBlock } from "../src/markdown";

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif,'Apple Color Emoji','Segoe UI Emoji'";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
/** A line holding only this is a `---` rule (mdToTree itself drops rules). */
const RULE = "\u0000rule";
/** A blank line: it ends the paragraph or quote card before it (mdToTree itself drops blank lines). */
const GAP = "\u0000gap";
const URL_RE = /https?:\/\/[^\s<>()"]*[^\s<>()".,;:!?'*_~]/g;

const STYLES = {
	h1: "margin:0 0 6px;font-size:22px;line-height:28px;font-weight:700;color:#1f2328",
	h2: "margin:26px 0 8px;font-size:17px;line-height:24px;font-weight:700;color:#1f2328",
	h3: "margin:18px 0 6px;font-size:15px;line-height:22px;font-weight:700;color:#1f2328",
	p: "margin:0 0 12px;font-size:15px;line-height:22px;color:#1f2328",
	list: "margin:0 0 10px;padding-left:22px;font-size:15px;line-height:22px;color:#1f2328",
	li: "margin:0 0 4px",
	quote: "margin:2px 0 8px;padding:8px 12px;background:#f6f8fa;border-left:3px solid #d0d7de;border-radius:6px;font-size:14px;line-height:20px;color:#424a53",
	code: `font-family:${MONO};font-size:13px;background:#eff1f3;border-radius:4px;padding:1px 4px`,
	a: "color:#0969da;text-decoration:none",
	img: "display:block;border:0;max-width:100%;height:auto;border-radius:6px;margin:6px 0",
	hr: "border:0;border-top:1px solid #e5e7eb;margin:20px 0",
};

function escapeHtml(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Plain text, escaped, its bare https links made links. */
function plainHtml(s: string, linkify: boolean): string {
	if (!linkify) return escapeHtml(s);
	let out = "";
	let last = 0;
	for (const m of s.matchAll(URL_RE)) {
		out += escapeHtml(s.slice(last, m.index));
		out += `<a href="${escapeHtml(m[0])}" style="${STYLES.a}">${escapeHtml(m[0])}</a>`;
		last = m.index! + m[0].length;
	}
	return out + escapeHtml(s.slice(last));
}

/** `text[start, end)` with the marks inside it as HTML: marks nest as the parser made them. */
function spanHtml(text: string, marks: Mark[], start: number, end: number, linkify: boolean): string {
	const inside = marks.filter((m) => m.from >= start && m.to <= end).sort((a, b) => a.from - b.from || b.to - b.from - (a.to - a.from) || a.type - b.type);
	let html = "";
	let pos = start;
	for (let i = 0; i < inside.length; ) {
		const m = inside[i];
		const nested = inside.filter((n, j) => j > i && n.from >= m.from && n.to <= m.to);
		const inner = (keepLinks: boolean) => spanHtml(text, nested, m.from, m.to, keepLinks);
		// `![alt](src)`: the parser reads it as "!" and a link; the "!" makes it an image.
		const image = m.type === MARK.link && m.from - 1 >= pos && text[m.from - 1] === "!";
		html += plainHtml(text.slice(pos, image ? m.from - 1 : m.from), linkify);
		if (image) html += `<img src="${escapeHtml(m.param ?? "")}" alt="${escapeHtml(text.slice(m.from, m.to))}" width="560" style="${STYLES.img}">`;
		else if (m.type === MARK.link) html += `<a href="${escapeHtml(m.param ?? "")}" style="${STYLES.a}">${inner(false)}</a>`;
		else if (m.type === MARK.code) html += `<code style="${STYLES.code}">${escapeHtml(text.slice(m.from, m.to))}</code>`;
		else if (m.type === MARK.bold) html += `<strong>${inner(linkify)}</strong>`;
		else if (m.type === MARK.strike) html += `<s>${inner(linkify)}</s>`;
		else html += `<em>${inner(linkify)}</em>`;
		pos = m.to;
		const next = inside.findIndex((n, j) => j > i && n.from >= m.to);
		if (next < 0) break;
		i = next;
	}
	return html + plainHtml(text.slice(pos, end), linkify);
}

/** One line's inline Markdown as HTML. */
export function inlineHtml(markdown: string): string {
	const { text, marks } = inlineMarks(markdown);
	return spanHtml(text, marks, 0, text.length, true);
}

function blockHtml(block: MdBlock): string {
	return spanHtml(block.text, block.marks, 0, block.text.length, true);
}

const isList = (style: number) => style === STYLE.bullet || style === STYLE.checkbox || style === STYLE.numbered;

/** Blocks as HTML: a run of list items is one list, a run of quote lines one card. */
function blocksHtml(blocks: MdBlock[]): string {
	let html = "";
	for (let i = 0; i < blocks.length; ) {
		const b = blocks[i];
		let j = i + 1;
		if (isList(b.style)) {
			const ordered = b.style === STYLE.numbered;
			while (j < blocks.length && isList(blocks[j].style) && (blocks[j].style === STYLE.numbered) === ordered) j++;
			const items = blocks.slice(i, j).map((item) => {
				const box = item.style === STYLE.checkbox ? (item.checked ? "☑ " : "☐ ") : "";
				return `<li style="${STYLES.li}">${box}${blockHtml(item)}${blocksHtml(item.children)}</li>`;
			});
			html += ordered ? `<ol style="${STYLES.list}">${items.join("")}</ol>` : `<ul style="${STYLES.list}">${items.join("")}</ul>`;
		} else if (b.style === STYLE.quote) {
			while (j < blocks.length && blocks[j].style === STYLE.quote && blocks[j - 1].children.length === 0) j++;
			html += `<div style="${STYLES.quote}">${blocks
				.slice(i, j)
				.map((q) => blockHtml(q) + blocksHtml(q.children))
				.join("<br>")}</div>`;
		} else if (b.style === STYLE.h1 || b.style === STYLE.h2 || b.style === STYLE.h3) {
			const tag = `h${b.style}`;
			html += `<${tag} style="${STYLES[tag as "h1" | "h2" | "h3"]}">${blockHtml(b)}</${tag}>`;
		} else if (b.text === RULE) {
			html += `<hr style="${STYLES.hr}">`;
		} else if (b.text === GAP) {
			// A blank line only ends the paragraph or card before it; anything indented after it still shows.
			html += blocksHtml(b.children);
		} else {
			// Lines one after another are one paragraph, each on its own line.
			while (j < blocks.length && blocks[j].style === STYLE.paragraph && ![RULE, GAP].includes(blocks[j].text) && blocks[j - 1].children.length === 0) j++;
			html += `<p style="${STYLES.p}">${blocks.slice(i, j).map(blockHtml).join("<br>")}</p>`;
			const last = blocks[j - 1];
			if (last.children.length > 0) html += `<div style="padding-left:18px">${blocksHtml(last.children)}</div>`;
		}
		i = j;
	}
	return html;
}

/** The whole email: the Markdown's blocks in one centred white column on a light grey page. */
export function markdownEmail(markdown: string, title = ""): string {
	const marked = markdown.replace(/^\s*([-*_])(\s*\1){2,}\s*$/gm, RULE).replace(/^[ \t]*$/gm, GAP);
	const tree = mdToTree(marked);
	const body = blocksHtml(tree);
	return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title></head><body style="margin:0;padding:0;background:#f4f5f7"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7"><tr><td align="center" style="padding:16px 8px"><table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background:#ffffff;border-radius:10px"><tr><td style="padding:24px 26px;font-family:${FONT};color:#1f2328">${body}</td></tr></table></td></tr></table></body></html>`;
}
