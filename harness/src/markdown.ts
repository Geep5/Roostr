/**
 * Markdown an agent writes → body blocks the editor renders.
 *
 * Agents write markdown whatever the prompt says, so the tool reads it
 * instead of the prompt forbidding it: one block per line (checkboxes,
 * bullets, numbered items, headings, quotes, paragraphs), indentation
 * nests a line under the one above it, and inline `**bold**`, `*italic*`,
 * `~~strike~~`, `` `code` `` and `[text](url)` become real marks. Before
 * this, sub-bullets landed flat between numbered items (so every item read
 * "1.") and `**` showed as literal asterisks.
 */

import { fetchObject, mutate, type ObjectJSON } from "./api";

/** proto TextStyle values the editor renders. */
export const STYLE = { paragraph: 0, h1: 1, h2: 2, h3: 3, quote: 4, bullet: 6, numbered: 7, checkbox: 8 } as const;
/** glon.MarkType values. */
export const MARK = { bold: 0, italic: 1, strike: 2, code: 4, link: 5 } as const;

export interface Mark {
	from: number;
	to: number;
	type: number;
	param?: string;
}

export interface MdBlock {
	text: string;
	style: number;
	checked?: boolean;
	marks: Mark[];
	children: MdBlock[];
	/** A markdown table: becomes a real table block (its first row the header). */
	table?: MdTable;
}

export interface MdTable {
	columns: number;
	/** The header row first, then the body rows; every row `columns` cells. */
	rows: Array<Array<{ text: string; marks: Mark[] }>>;
}

/** A table's separator row (`|---|:--:|---:|`). */
const TABLE_RULE = /^\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?$/;

/** A table line's cells: split on `|` (an escaped `\|` stays in the cell), outer pipes dropped. */
export function tableCells(line: string): string[] {
	let body = line.trim();
	if (body.startsWith("|")) body = body.slice(1);
	if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
	return body.split(/(?<!\\)\|/).map((cell) => cell.trim().replace(/\\\|/g, "|"));
}

/** The markdown table starting at `lines[at]` (a header row, its rule, then rows starting with `|`), with how many lines it took; null when there is none. */
function tableAt(lines: string[], at: number): { table: MdTable; used: number } | null {
	const head = lines[at]?.trim() ?? "";
	const rule = lines[at + 1]?.trim() ?? "";
	if (!head.startsWith("|") || !TABLE_RULE.test(rule) || !rule.includes("-")) return null;
	const header = tableCells(head);
	const width = Math.max(header.length, tableCells(rule).length);
	const rows = [header];
	let used = 2;
	while (at + used < lines.length && lines[at + used].trim().startsWith("|")) rows.push(tableCells(lines[at + used++]));
	const fit = (row: string[]) => Array.from({ length: width }, (_, i) => inlineMarks(row[i] ?? ""));
	return { table: { columns: width, rows: rows.map(fit) }, used };
}

/**
 * Inline markdown → plain text + marks. One pass, left to right; a span's
 * inside is parsed again, so `**[x](u)**` is a bold link. `_x_` counts only
 * between non-word characters (an @ isn't one), so snake_case, emails and
 * @_handles_ are left alone.
 */
export function inlineMarks(src: string): { text: string; marks: Mark[] } {
	const TOKEN = /\*\*(.+?)\*\*|__(.+?)__|~~(.+?)~~|`([^`]+)`|\[([^\]]+)\]\(([^)\s]+)\)|\*([^*\s][^*]*?)\*|(?<![\w@])_([^_\s][^_]*?)_(?![\w])/g;
	let text = "";
	const marks: Mark[] = [];
	let last = 0;
	for (const m of src.matchAll(TOKEN)) {
		text += src.slice(last, m.index);
		last = m.index! + m[0].length;
		const [, bold1, bold2, strike, code, linkText, url, ital1, ital2] = m;
		if (code !== undefined) {
			marks.push({ from: text.length, to: text.length + code.length, type: MARK.code });
			text += code;
			continue;
		}
		const inner = bold1 ?? bold2 ?? strike ?? linkText ?? ital1 ?? ital2 ?? "";
		const nested = inlineMarks(inner);
		const from = text.length;
		for (const n of nested.marks) marks.push({ ...n, from: n.from + from, to: n.to + from });
		text += nested.text;
		const type = bold1 !== undefined || bold2 !== undefined ? MARK.bold : strike !== undefined ? MARK.strike : linkText !== undefined ? MARK.link : MARK.italic;
		marks.push({ from, to: text.length, type, ...(type === MARK.link ? { param: url } : {}) });
	}
	text += src.slice(last);
	return { text, marks: marks.filter((k) => k.to > k.from).sort((a, b) => a.from - b.from || a.type - b.type) };
}

/** One line's block style and content, prefix removed. */
function lineBlock(body: string): Omit<MdBlock, "children" | "marks"> & { raw: string } {
	let m: RegExpMatchArray | null;
	if ((m = body.match(/^[-*+] \[([ xX])\] (.*)$/))) return { style: STYLE.checkbox, checked: m[1] !== " ", raw: m[2], text: "" };
	if ((m = body.match(/^[-*+] (.*)$/))) return { style: STYLE.bullet, raw: m[1], text: "" };
	if ((m = body.match(/^\d+[.)] (.*)$/))) return { style: STYLE.numbered, raw: m[1], text: "" };
	if ((m = body.match(/^(#{1,3}) (.*)$/))) return { style: m[1].length, raw: m[2], text: "" };
	if ((m = body.match(/^> ?(.*)$/))) return { style: STYLE.quote, raw: m[1], text: "" };
	return { style: STYLE.paragraph, raw: body, text: "" };
}

const isHeading = (style: number): boolean => style >= STYLE.h1 && style <= STYLE.h3;

/** Leading whitespace as columns (a tab is 4). */
const indentOf = (line: string): number => {
	let n = 0;
	for (const ch of line) {
		if (ch === " ") n += 1;
		else if (ch === "\t") n += 4;
		else break;
	}
	return n;
};

/**
 * Markdown lines → a block tree. A line indented deeper than the line
 * above nests under it (any depth); blank lines and `---` rules add
 * nothing. A heading never takes children - it's a section, not a parent.
 */
export function mdToTree(markdown: string): MdBlock[] {
	const roots: MdBlock[] = [];
	const stack: Array<{ indent: number; block: MdBlock }> = [];
	const lines = markdown.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\s+$/, "");
		if (!line.trim() || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) continue;
		const found = tableAt(lines, i);
		if (found) {
			// A table stands on its own at the page root, like a heading.
			stack.length = 0;
			roots.push({ text: "", style: STYLE.paragraph, marks: [], children: [], table: found.table });
			i += found.used - 1;
			continue;
		}
		const indent = indentOf(line);
		const parsed = lineBlock(line.trim());
		const { text, marks } = inlineMarks(parsed.raw);
		const block: MdBlock = { text, style: parsed.style, marks, children: [], ...(parsed.style === STYLE.checkbox ? { checked: parsed.checked } : {}) };
		if (isHeading(block.style)) {
			// A heading starts a new section: nothing nests under it or across it.
			stack.length = 0;
			roots.push(block);
			continue;
		}
		while (stack.length > 0 && stack[stack.length - 1].indent >= indent) stack.pop();
		const parent = stack[stack.length - 1]?.block;
		if (parent) parent.children.push(block);
		else roots.push(block);
		stack.push({ indent, block });
	}
	return roots;
}

/** glon.Position.Inner: a block added as the target's last child. */
const POSITION_INNER = 5;
/** glon.Position.Top: a block added just above the target. */
const POSITION_TOP = 1;

/** The page's own top-level blocks in order: not the discussion, chat or an agent's thread. */
export function bodyRoots(obj: ObjectJSON): string[] {
	const referenced = new Set(obj.blocks.flatMap((b) => b.childrenIds));
	return obj.blocks
		.filter((b) => !referenced.has(b.id) && b.id !== "__discussion__" && !["chat", "discussion"].includes(b.content.custom?.contentType ?? ""))
		.map((b) => b.id);
}

/**
 * Markdown appended to an object's body as the blocks the editor renders,
 * at the page root or inside `parentId` (as its last children). Parents are
 * written before their children. Returns how many blocks were added.
 *
 * `top`: at the page root, the new blocks go above everything already there,
 * followed by one empty line - newest first, set apart from the rest.
 */
export async function appendMarkdown(objectId: string, markdown: string, parentId = "", top = false): Promise<number> {
	let added = 0;
	const first = top && !parentId ? bodyRoots(await fetchObject(objectId))[0] ?? "" : "";
	const add = async (blocks: MdBlock[], parent: string, root: boolean): Promise<void> => {
		for (const b of blocks) {
			const id = crypto.randomUUID();
			const place = parent ? { target_id: parent, position: POSITION_INNER } : root && first ? { target_id: first, position: POSITION_TOP } : {};
			if (b.table) {
				added += await addTable(objectId, id, b.table, place);
				continue;
			}
			const content = { text: { text: b.text, style: b.style, ...(b.marks.length ? { marks: b.marks } : {}), ...(b.style === STYLE.checkbox ? { checked: b.checked === true } : {}) } };
			await mutate("block_add", { object_id: objectId, block: { id, childrenIds: [], content }, ...place });
			added += 1;
			await add(b.children, id, false);
		}
	};
	await add(mdToTree(markdown), parentId, true);
	if (first && added > 0) await mutate("block_add", { object_id: objectId, block: { id: crypto.randomUUID(), childrenIds: [], content: { text: { text: "", style: 0 } } }, target_id: first, position: POSITION_TOP });
	return added;
}

/** glon layout styles a table's two lists use (core/state.odin). */
const LAYOUT_TABLE_ROWS = 4;
const LAYOUT_TABLE_COLUMNS = 5;

/**
 * A real table block, as the editor makes one: the table, its columns list (one
 * `tableColumn` per column) and its rows list (one `tableRow` per row, the first the
 * header). A cell is a text block inside its row with the id `<row id>-<column id>`:
 * the editor finds cells by that id. Returns how many blocks it added.
 */
export async function addTable(objectId: string, id: string, table: MdTable, place: Record<string, unknown>): Promise<number> {
	let added = 0;
	const block = async (content: Record<string, unknown>, parent: string, bid: string = crypto.randomUUID()): Promise<string> => {
		await mutate("block_add", { object_id: objectId, block: { id: bid, childrenIds: [], content }, ...(parent ? { target_id: parent, position: POSITION_INNER } : place) });
		added += 1;
		return bid;
	};
	const root = await block({ table: {} }, "", id);
	const colsList = await block({ layout: { style: LAYOUT_TABLE_COLUMNS } }, root);
	const cols: string[] = [];
	for (let c = 0; c < table.columns; c++) cols.push(await block({ tableColumn: {} }, colsList));
	const rows = await block({ layout: { style: LAYOUT_TABLE_ROWS } }, root);
	for (const [r, cells] of table.rows.entries()) {
		const row = await block({ tableRow: r === 0 ? { isHeader: true } : {} }, rows);
		for (const [c, cell] of cells.entries()) {
			const text = { text: cell.text, style: STYLE.paragraph, ...(cell.marks.length ? { marks: cell.marks } : {}) };
			await block({ text }, row, `${row}-${cols[c]}`);
		}
	}
	return added;
}
