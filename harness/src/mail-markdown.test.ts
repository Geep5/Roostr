/** `roostr-mail --markdown` (harness/scripts/mail-markdown.ts): Markdown as an email Gmail shows well. */
import { expect, test } from "bun:test";
import { inlineHtml, markdownEmail } from "../scripts/mail-markdown";

/** The email's content, without the page around it. */
const body = (md: string) => markdownEmail(md).split('color:#1f2328">').slice(1).join('color:#1f2328">').split("</td></tr></table></td></tr></table>")[0];
const strip = (html: string) => html.replace(/ style="[^"]*"/g, "");

test("headings, paragraphs and rules", () => {
	expect(strip(body("# 🐓 Matcherino · Sun Dec 6\nA quiet day.\n\n## ⚠️ Needs you\n### Sub\n---\nAfter"))).toBe("<h1>🐓 Matcherino · Sun Dec 6</h1><p>A quiet day.</p><h2>⚠️ Needs you</h2><h3>Sub</h3><hr><p>After</p>");
});

test("lines one after another are one paragraph, each on its line; a blank line starts the next", () => {
	expect(strip(body("**Kim** · 9 AM\n**Subject**\n\n**Ben** · 10 AM"))).toBe("<p><strong>Kim</strong> · 9 AM<br><strong>Subject</strong></p><p><strong>Ben</strong> · 10 AM</p>");
});

test("inline marks: bold, italic, strike, code, links (nested), escaping", () => {
	expect(strip(inlineHtml("**Kim** · *9 AM* ~~old~~ `x<y` & [Open ↗](https://roostr.space/app/object/a_b)"))).toBe('<strong>Kim</strong> · <em>9 AM</em> <s>old</s> <code>x&lt;y</code> &amp; <a href="https://roostr.space/app/object/a_b">Open ↗</a>');
	expect(strip(inlineHtml("**[Publishers](https://x.com/p)** — overdue"))).toBe('<strong><a href="https://x.com/p">Publishers</a></strong> — overdue');
	expect(strip(inlineHtml("snake_case and a@b.com stay"))).toBe("snake_case and a@b.com stay");
});

test("bare links become links, but not inside a link or code", () => {
	expect(strip(inlineHtml("🔗 shared a post: https://www.instagram.com/p/AbC_1/."))).toBe('🔗 shared a post: <a href="https://www.instagram.com/p/AbC_1/">https://www.instagram.com/p/AbC_1/</a>.');
	expect(strip(inlineHtml("[https://a.com](https://a.com) `https://b.com`"))).toBe('<a href="https://a.com">https://a.com</a> <code>https://b.com</code>');
});

test("images by cid, shown 560 wide", () => {
	expect(strip(inlineHtml("![Brawl Stars - November](cid:report-1)"))).toBe('<img src="cid:report-1" alt="Brawl Stars - November" width="560">');
});

test("lists: bullets and numbers each one list, nesting by indentation", () => {
	expect(strip(body("- one\n- **two**\n  - two a\n1. first\n2. second"))).toBe("<ul><li>one</li><li><strong>two</strong><ul><li>two a</li></ul></li></ul><ol><li>first</li><li>second</li></ol>");
});

test("a run of quote lines is one soft grey card; a blank line starts another", () => {
	const html = body("**Kim (@kim)**\n> **them:** hey\n> **you:** hi back\n\n> another");
	expect(strip(html)).toBe("<p><strong>Kim (@kim)</strong></p><div><strong>them:</strong> hey<br><strong>you:</strong> hi back</div><div>another</div>");
	expect(html).toContain("background:#f6f8fa;border-left:3px solid #d0d7de");
});

test("the page: one centred column at most 600 px, system fonts, every style inline", () => {
	const html = markdownEmail("Hi", "🐓 Matcherino · Dec 6");
	expect(html).toContain("max-width:600px");
	expect(html).toContain("-apple-system,BlinkMacSystemFont");
	expect(html).toContain("<title>🐓 Matcherino · Dec 6</title>");
	expect(html).not.toContain("<style");
});
