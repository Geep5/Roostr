#!/usr/bin/env bun
/**
 * Screenshot a Roostr object the way the person sees it, for agents whose
 * reports should show it (the daily digest email). Run as `roostr-shot`
 * (harness/bin, linked into ~/.local/bin by the harness):
 *
 *   roostr-shot <object id> [--out <path.png|.jpg>] [--width 900] [--height 700]
 *     [--theme light|dark] [--scale 2] [--quality 80]
 *
 * The local web app (http://127.0.0.1:5190, the service installed with
 * --web) opens the object in a throwaway headless Chrome, paired with this
 * computer's store as a UI session kept in GLON_DATA/shot-session.json
 * (0600, paired again when the store refuses it). The picture is the object
 * page's pane alone - no sidebar, no chat - at `scale` device pixels per CSS
 * pixel, light by default (it reads well in an email; the default window
 * gives a pane ~1100 px wide); a .jpg/.jpeg --out is JPEG at --quality. Prints
 * {"path","width","height"} (pixels) or {"error"} with exit 1.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";
import { evaluate, sleep, waitFor, withHeadlessChrome, type CdpSocket } from "../src/browser";

const API = "http://127.0.0.1:7333";
const WEB_ORIGIN = "http://127.0.0.1:5190";
const SESSION_KEY = "roostr-local-pairing";
/** The web app's device-local UI state (roostr-core ui_state.rs): theme, and which panes are open. */
const UI_STATE_KEY = "roostr-gpui.ui-state";
const READY_TIMEOUT_MS = 45_000;
/** The page is drawn when two screenshots this far apart are the same (images and fonts have landed). */
const SETTLE_STEP_MS = 600;
const SETTLE_MAX_MS = 10_000;

export interface ShotArgs {
	id: string;
	out: string;
	width: number;
	height: number;
	theme: "dark" | "light";
	scale: number;
	quality: number;
	format: "png" | "jpeg";
}

const USAGE = "Usage: roostr-shot <object id> [--out <path.png|.jpg>] [--width 900] [--height 700] [--theme light|dark] [--scale 2] [--quality 80]";

/** The command line, checked. */
export function parseShotArgs(argv: string[]): ShotArgs | { error: string } {
	const got: Record<string, string> = {};
	const ids: string[] = [];
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i];
		if (["--out", "--width", "--height", "--theme", "--scale", "--quality"].includes(a)) {
			const value = argv[i + 1];
			if (value === undefined || value.startsWith("--")) return { error: `${a} needs a value.` };
			got[a.slice(2)] = value;
			i++;
		} else if (a.startsWith("--")) return { error: `Unknown option ${a}. ${USAGE}` };
		else ids.push(a);
	}
	if (ids.length !== 1) return { error: `Give exactly one object id (got ${ids.length}). ${USAGE}` };
	const id = ids[0];
	if (!/^[A-Za-z0-9_-]+$/.test(id)) return { error: `"${id}" is not an object id.` };
	const number = (key: string, fallback: number, min: number, max: number): number | { error: string } => {
		if (got[key] === undefined) return fallback;
		const n = Number(got[key]);
		return Number.isFinite(n) && n >= min && n <= max ? n : { error: `--${key} must be a number from ${min} to ${max}.` };
	};
	const width = number("width", 900, 600, 4000);
	const height = number("height", 700, 400, 4000);
	const scale = number("scale", 2, 1, 3);
	const quality = number("quality", 80, 1, 100);
	for (const n of [width, height, scale, quality]) if (typeof n !== "number") return n;
	const theme = got.theme ?? "light";
	if (theme !== "dark" && theme !== "light") return { error: "--theme is dark or light." };
	const out = resolve((got.out ?? join(tmpdir(), `roostr-shot-${id}.png`)).replace(/^~(?=\/|$)/, homedir()));
	const ext = extname(out).toLowerCase();
	if (![".png", ".jpg", ".jpeg"].includes(ext)) return { error: `--out must end in .png, .jpg or .jpeg (got "${out}").` };
	return { id, out, width: width as number, height: height as number, theme, scale: scale as number, quality: quality as number, format: ext === ".png" ? "png" : "jpeg" };
}

export interface Rect {
	x: number;
	y: number;
	width: number;
	height: number;
}

/**
 * Where the object page's pane is in a screenshot of the app (RGBA, device
 * pixels). The app's panels (icon rail, sidebar, object page, properties,
 * chat) sit on a uniform backdrop, the color at the right edge: a column of
 * backdrop between them is a gutter. The object page is the widest panel
 * that is not the last one (the chat), or the only wide one. Runs in the
 * page too (stringified), so it uses nothing from outside itself.
 */
export function findPane(data: Uint8ClampedArray | Uint8Array, width: number, height: number): Rect | null {
	const at = (x: number, y: number) => (y * width + x) * 4;
	const ref = at(width - 2, Math.floor(height / 2));
	const backdrop = (x: number, y: number) => {
		const p = at(x, y);
		return Math.abs(data[p] - data[ref]) <= 3 && Math.abs(data[p + 1] - data[ref + 1]) <= 3 && Math.abs(data[p + 2] - data[ref + 2]) <= 3;
	};
	const top = Math.floor(height * 0.15);
	const bottom = Math.floor(height * 0.95);
	const rowStep = Math.max(1, Math.floor((bottom - top) / 120));
	const panels: Array<{ left: number; right: number }> = [];
	let start = -1;
	for (let x = 0; x <= width; x++) {
		let gutter = true;
		if (x < width) {
			let rows = 0;
			let matches = 0;
			for (let y = top; y < bottom; y += rowStep) {
				rows++;
				if (backdrop(x, y)) matches++;
			}
			// A pane's resize handle sits in the gutter for a few rows: most rows decide.
			gutter = matches >= rows * 0.9;
		}
		if (!gutter && start < 0) start = x;
		if (gutter && start >= 0) {
			if (x - start >= width * 0.03) panels.push({ left: start, right: x });
			start = -1;
		}
	}
	if (panels.length === 0) return null;
	const candidates = panels.length >= 3 ? panels.slice(0, -1) : panels;
	const pane = candidates.reduce((a, b) => (b.right - b.left > a.right - a.left ? b : a));
	// Up and down from mid-height to the backdrop: the tab bar above is not part of the pane.
	const mid = Math.floor(height / 2);
	let paneTop = mid;
	let paneBottom = mid;
	for (const f of [0.1, 0.5, 0.9]) {
		const x = Math.floor(pane.left + (pane.right - pane.left) * f);
		let y = mid;
		while (y > 0 && !backdrop(x, y - 1)) y--;
		paneTop = Math.min(paneTop, y);
		y = mid;
		while (y < height - 1 && !backdrop(x, y + 1)) y++;
		paneBottom = Math.max(paneBottom, y);
	}
	const rect = { x: pane.left, y: paneTop, width: pane.right - pane.left, height: paneBottom + 1 - paneTop };
	// The object page fills most of the window's height and a good part of its width; anything smaller is a misread frame.
	return rect.width >= width * 0.25 && rect.height >= height * 0.4 ? rect : null;
}

/**
 * Whether the tab's title says this object's page is shown: the app titles
 * the tab "<name> — …" once the object is drawn ("Roostr" while it boots,
 * "Loading…" over the skeleton, another name when it fell back to another
 * page). An unnamed object only has to be past the boot and the skeleton.
 * Runs in the page too (stringified), so it uses nothing from outside itself.
 */
export function titleShowsObject(title: string, name: string): boolean {
	const t = title.trim();
	if (t === "" || t === "Roostr" || t.startsWith("Loading")) return false;
	return name.trim() === "" || t.startsWith(name.trim());
}

interface Session {
	token: string;
	expiresAt: number;
	role: string;
}

function sessionPath(): string {
	return join(process.env.GLON_DATA || join(homedir(), ".glon"), "shot-session.json");
}

async function pair(): Promise<Session> {
	const headers = { Origin: WEB_ORIGIN };
	const code = (await (await fetch(`${API}/api/pair/code`, { headers })).json()) as { code?: string };
	if (!code.code) throw new Error("The store gave no pairing code.");
	const res = await fetch(`${API}/api/pair`, { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ code: code.code }) });
	const session = (await res.json()) as Session & { error?: string };
	if (!res.ok || !session.token || session.role !== "ui") throw new Error(`Pairing with the store failed: ${session.error ?? res.status}`);
	const kept: Session = { token: session.token, expiresAt: Number(session.expiresAt), role: session.role };
	writeFileSync(sessionPath(), JSON.stringify(kept), { mode: 0o600 });
	chmodSync(sessionPath(), 0o600);
	return kept;
}

/** A UI session the store accepts for this object (the kept one, else a new pairing), and the object's name. */
async function sessionFor(id: string): Promise<{ session: Session; name: string }> {
	const check = (s: Session) => fetch(`${API}/api/objects/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${s.token}`, Origin: WEB_ORIGIN } });
	let session: Session | undefined;
	if (existsSync(sessionPath())) {
		try {
			session = JSON.parse(readFileSync(sessionPath(), "utf8")) as Session;
		} catch {
			session = undefined;
		}
	}
	let res = session && session.expiresAt > Date.now() + 120_000 ? await check(session) : undefined;
	if (!session || !res || res.status === 401 || res.status === 403) {
		session = await pair();
		res = await check(session);
	}
	if (res.status === 404) throw new Error(`No object ${id} in this store.`);
	if (!res.ok) throw new Error(`The store refused object ${id}: HTTP ${res.status}`);
	const object = (await res.json()) as { fields?: { name?: { stringValue?: string } } };
	return { session, name: object.fields?.name?.stringValue ?? "" };
}

async function screenshot(cdp: CdpSocket, params: Record<string, unknown>): Promise<string> {
	return (await cdp.call<{ data: string }>("Page.captureScreenshot", params, 30_000)).data;
}

async function shoot(args: ShotArgs, session: Session, name: string): Promise<{ width: number; height: number }> {
	return withHeadlessChrome(
		READY_TIMEOUT_MS + SETTLE_MAX_MS + 30_000,
		async (cdp) => {
			await cdp.call("Emulation.setDeviceMetricsOverride", { width: args.width, height: args.height, deviceScaleFactor: args.scale, mobile: false });
			// The picture is the object page and its properties: the sidebar and the chat are put away.
			const ui = { theme: args.theme, "nav-hidden": "1", "pane-chat-open": false, "pane-props-open": true };
			await cdp.call("Page.addScriptToEvaluateOnNewDocument", { source: `try { localStorage.setItem(${JSON.stringify(SESSION_KEY)}, ${JSON.stringify(JSON.stringify(session))}); localStorage.setItem(${JSON.stringify(UI_STATE_KEY)}, ${JSON.stringify(JSON.stringify(ui))}); } catch {}` });
			const url = `${WEB_ORIGIN}/app/object/${encodeURIComponent(args.id)}`;
			// The app reports a startup failure (no WebGL, say) as a full-page <pre>.
			const shown = `(() => { const titleShowsObject = ${titleShowsObject.toString()}; if (titleShowsObject(document.title, ${JSON.stringify(name)}) && location.pathname.endsWith(${JSON.stringify(`/object/${encodeURIComponent(args.id)}`)})) return "ok"; const pre = document.querySelector("body > pre"); return pre ? "failed: " + pre.textContent : ""; })()`;
			// The app can still switch to another page (its space's home) after first showing this one: then the picture is retaken.
			for (let visit = 0; visit < 3; visit++) {
				await cdp.call("Page.navigate", { url });
				const ready = await waitFor(cdp, shown, READY_TIMEOUT_MS, "the object page to load").catch(() => "timeout");
				if (ready !== "ok") throw new Error(ready === "timeout" ? `The object page${name ? ` ("${name}")` : ""} did not show in ${READY_TIMEOUT_MS / 1000}s.` : `The web app could not start: ${String(ready).slice(8, 400)}`);
				let last = "";
				const deadline = Date.now() + SETTLE_MAX_MS;
				while (Date.now() < deadline) {
					const now = await screenshot(cdp, { format: "jpeg", quality: 30 });
					if (now === last) break;
					last = now;
					await sleep(SETTLE_STEP_MS);
				}
				// A frame caught mid-redraw finds no pane, or a sliver of one: look again.
				let pane: Rect | null = null;
				let found: unknown;
				for (let attempt = 0; attempt < 4 && !pane; attempt++) {
					if (attempt > 0) await sleep(1_000);
					const full = await screenshot(cdp, { format: "png" });
					found = await evaluate(cdp, `const img = new Image(); img.src = "data:image/png;base64,${full}"; await img.decode(); const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight; const g = c.getContext("2d"); g.drawImage(img, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data; const findPane = ${findPane.toString()}; return JSON.stringify(findPane(d, c.width, c.height));`, true);
					pane = typeof found === "string" && found.startsWith("{") ? (JSON.parse(found) as Rect) : null;
				}
				if (!pane) throw new Error(`Could not find the object page's pane in the app (${String(found).slice(0, 200)}).`);
				const clip = { x: pane.x / args.scale, y: pane.y / args.scale, width: pane.width / args.scale, height: pane.height / args.scale, scale: 1 };
				const data = await screenshot(cdp, { format: args.format, ...(args.format === "jpeg" ? { quality: args.quality } : {}), clip });
				if ((await evaluate(cdp, shown)) !== "ok") continue;
				writeFileSync(args.out, Buffer.from(data, "base64"));
				return { width: pane.width, height: pane.height };
			}
			throw new Error(`The app kept leaving the object page${name ? ` ("${name}")` : ""} for another page.`);
		},
		true,
	);
}

function fail(message: string): never {
	console.log(JSON.stringify({ error: message }));
	process.exit(1);
}

if (import.meta.main) {
	const args = parseShotArgs(process.argv.slice(2));
	if ("error" in args) fail(args.error);
	const served = await fetch(`${WEB_ORIGIN}/app`).then((r) => r.ok, () => false);
	if (!served) fail(`Roostr's web app is not served on ${WEB_ORIGIN}: start the service with --web.`);
	try {
		const { session, name } = await sessionFor(args.id);
		const size = await shoot(args, session, name);
		console.log(JSON.stringify({ path: args.out, ...size }));
	} catch (err) {
		fail(err instanceof Error ? err.message : String(err));
	}
}
