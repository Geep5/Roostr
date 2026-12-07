/**
 * Minimal Chrome DevTools Protocol driver for credential-backed browser
 * work. A Credential's signed-in session travels as its cookies (the
 * credential's `cookie_*` properties, credentials.ts): Roostr Pass brings
 * them from the person's own Chrome (pass.ts), and every action injects them into a fresh, throwaway headless Chrome - so any
 * computer can act with the login. Agents receive only page text, never the
 * cookies.
 */
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { spawn, type ChildProcess } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const DEFAULT_TIMEOUT_MS = 60_000;
/**
 * A throwaway profile's cookie store must not touch the OS keychain: with a
 * temp HOME, macOS Chrome blocks on it and every cookie command hangs.
 * (The legacy-profile export keeps the real keychain - it must decrypt.)
 */
const THROWAWAY_STORE = ["--use-mock-keychain", "--password-store=basic"];
const PAGE_TEXT_LIMIT = 14_000;
/** Where a site sends a signed-out session instead of the page asked for. */
export const LOGIN_WALL = /login|signin|sign-in|onboarding|checkpoint|authwall/i;

interface Target {
	id: string;
	type: string;
	url: string;
	webSocketDebuggerUrl?: string;
}

interface Frame {
	params?: Record<string, unknown>;
	method?: string;
	result?: Record<string, unknown>;
	error?: { message?: string };
}

export function chromeBinary(): string | undefined {
	return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium", "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"].find((p) => Bun.file(p).size > 0);
}

/** A cookie as CDP reports and accepts it. */
export interface SessionCookie {
	name: string;
	value: string;
	domain: string;
	path: string;
	expires: number;
	httpOnly: boolean;
	secure: boolean;
	sameSite?: string;
}

export async function sleep(ms: number): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The DevTools port Chrome picked. Every launch passes
 * `--remote-debugging-port=0` and reads the port back from the profile,
 * so two Chromes never race for one fixed port (and a stale one on it is
 * never mistaken for ours).
 */
async function devtoolsPort(profile: string, timeoutMs: number): Promise<number> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		try {
			const port = Number(readFileSync(join(profile, "DevToolsActivePort"), "utf8").split("\n")[0]);
			if (port > 0) return port;
		} catch {
			/* not written yet */
		}
		await sleep(100);
	}
	throw new Error("Chrome did not open DevTools");
}

async function debuggerUrlFor(profile: string, timeoutMs: number, url: string): Promise<string> {
	const deadline = Date.now() + timeoutMs;
	const port = await devtoolsPort(profile, timeoutMs);
	let lastError = "";
	while (Date.now() < deadline) {
		try {
			const res = await fetch(`http://127.0.0.1:${port}/json/list`);
			if (res.ok) {
				const targets = (await res.json()) as Target[];
				const page = targets.find((t) => t.type === "page" && t.url === url) ?? targets.find((t) => t.type === "page");
				if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl;
			} else lastError = `HTTP ${res.status}`;
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
		}
		await sleep(150);
	}
	throw new Error(`Chrome did not expose a page target${lastError ? `: ${lastError}` : ""}`);
}

/** A raw CDP connection: one command at a time, one reply per id; events go to the `onEvent` listeners. */
export class CdpSocket {
	private ws: WebSocket;
	private nextId = 1;
	private pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void }>();
	private listeners: Array<(method: string, params: Record<string, unknown>) => void> = [];

	private constructor(ws: WebSocket) {
		this.ws = ws;
	}

	static async open(debuggerUrl: string): Promise<CdpSocket> {
		const ws = new WebSocket(debuggerUrl);
		await new Promise<void>((resolve, reject) => {
			ws.addEventListener("open", () => resolve(), { once: true });
			ws.addEventListener("error", () => reject(new Error("CDP WebSocket failed")), { once: true });
		});
		const socket = new CdpSocket(ws);
		ws.addEventListener("message", (event) => {
			const frame = JSON.parse(String(event.data)) as Frame & { id?: number };
			if (!frame.id) {
				if (frame.method) for (const listen of socket.listeners) listen(frame.method, frame.params ?? {});
				return;
			}
			const waiter = socket.pending.get(frame.id);
			if (!waiter) return;
			socket.pending.delete(frame.id);
			if (frame.error) waiter.reject(new Error(frame.error.message ?? "CDP command failed"));
			else waiter.resolve(frame.result ?? {});
		});
		return socket;
	}

	onEvent(listen: (method: string, params: Record<string, unknown>) => void): void {
		this.listeners.push(listen);
	}

	call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, timeoutMs = 5_000): Promise<T> {
		const id = this.nextId++;
		this.ws.send(JSON.stringify({ id, method, params }));
		return new Promise<T>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (!this.pending.delete(id)) return;
				reject(new Error(`${method} timed out`));
			}, timeoutMs);
			this.pending.set(id, {
				resolve: (value) => {
					clearTimeout(timer);
					(resolve as (value: Record<string, unknown>) => void)(value);
				},
				reject: (err) => {
					clearTimeout(timer);
					reject(err);
				},
			});
		});
	}

	close(): void {
		for (const waiter of this.pending.values()) waiter.reject(new Error("CDP socket closed"));
		this.pending.clear();
		this.ws.close();
	}
}

export async function evaluate(cdp: CdpSocket, expression: string, asyncBody = false): Promise<unknown> {
	const source = asyncBody ? `(async () => {\n${expression}\n})()` : expression;
	const out = await cdp.call<{ result?: { value?: unknown; description?: string }; exceptionDetails?: unknown }>("Runtime.evaluate", { expression: source, returnByValue: true, awaitPromise: asyncBody }, asyncBody ? 30_000 : 5_000);
	if (out.exceptionDetails) {
		const details = out.exceptionDetails as { text?: string; exception?: { description?: string; value?: unknown } };
		return `EVAL EXCEPTION ${details.text ?? ""} ${details.exception?.description ?? JSON.stringify(details.exception ?? details)}`;
	}
	if (out.result && "value" in out.result) return out.result.value;
	if (out.result && Object.keys(out.result).length > 0) return `EVAL RAW ${JSON.stringify(out.result)}`;
	return `EVAL EMPTY ${JSON.stringify(out)}`;
}

export async function waitFor(cdp: CdpSocket, expression: string, timeoutMs: number, label: string): Promise<unknown> {
	const deadline = Date.now() + timeoutMs;
	let last: unknown;
	while (Date.now() < deadline) {
		last = await evaluate(cdp, expression);
		if (last) return last;
		await sleep(250);
	}
	throw new Error(`timed out waiting for ${label}`);
}

function pageTextExpression(): string {
	return `(() => { const title = document.title || ""; const url = location.href; const body = document.body ? document.body.innerText : ""; return JSON.stringify({ title, url, text: body.slice(0, ${PAGE_TEXT_LIMIT}) }); })()`;
}

/** A response the page received while it loaded, kept because a tool asked for it by name. */
export interface CapturedResponse {
	/** The name it matched: a GraphQL request's `fb_api_req_friendly_name`, else the request's URL. */
	name: string;
	url: string;
	body: string;
}

const CAPTURE_WAIT_MS = 15_000;
const CAPTURE_QUIET_MS = 2_000;
const CAPTURE_BODY_LIMIT = 2_000_000;
const CAPTURE_TOTAL_LIMIT = 8_000_000;

/** What a request is called for `capture`: the GraphQL operation it runs (Meta's web apps name it in the form body), else its URL. */
export function requestName(url: string, postData: string): string {
	return postData.match(/(?:^|&)fb_api_req_friendly_name=([^&]+)/)?.[1] ?? url;
}

/**
 * Run `work` against a throwaway headless Chrome (its own temp HOME and
 * profile, deleted afterwards) through a CDP page socket with Runtime and
 * Page enabled. Chrome is killed after `timeoutMs` whatever `work` is doing.
 * `gpu` gives pages WebGL (software-rendered, SwiftShader) for apps that
 * draw on a canvas, like Roostr's own web app; otherwise the GPU is off.
 */
export async function withHeadlessChrome<T>(timeoutMs: number, work: (cdp: CdpSocket) => Promise<T>, gpu = false): Promise<T> {
	const chrome = chromeBinary();
	if (!chrome) throw new Error("no Chrome/Chromium/Brave binary found");
	const home = mkdtempSync(join(tmpdir(), "roostr-cdp-home-"));
	const profile = join(home, "profile");
	const graphics = gpu ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader"] : ["--disable-gpu"];
	const args = ["--headless=new", ...graphics, "--disable-background-networking", "--disable-component-update", "--disable-sync", "--metrics-recording-only", "--no-first-run", "--no-default-browser-check", ...THROWAWAY_STORE, "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "about:blank"];
	// stderr is not read: a pipe nobody drains can stall a chatty Chrome.
	const proc: ChildProcess = spawn(chrome, args, { stdio: "ignore", env: { ...process.env, HOME: home } });
	const exited = new Promise((resolve) => proc.once("exit", resolve));
	const timeout = setTimeout(() => {
		spawn("pkill", ["-TERM", "-P", String(proc.pid ?? "")], { stdio: "ignore" });
		proc.kill();
	}, timeoutMs);
	let cdp: CdpSocket | undefined;
	try {
		cdp = await CdpSocket.open(await debuggerUrlFor(profile, timeoutMs, "about:blank"));
		await cdp.call("Runtime.enable");
		await cdp.call("Page.enable");
		return await work(cdp);
	} finally {
		clearTimeout(timeout);
		cdp?.close();
		spawn("pkill", ["-TERM", "-P", String(proc.pid ?? "")], { stdio: "ignore" });
		proc.kill();
		// Chrome keeps writing its profile while it shuts down; delete after it exits.
		await exited;
		rmSync(home, { recursive: true, force: true });
	}
}

/**
 * Run a JavaScript snippet in a throwaway headless Chrome carrying the
 * credential's session cookies and return the page after it. `arrived` is
 * false when the site sent the page elsewhere (a login wall): the action is
 * then NOT run, and the page returned is where it ended up. `cookies` is
 * every cookie the browser held at the end - a site that refuses a login
 * usually clears its session cookie. `capture` names responses to keep while
 * the page loads (a GraphQL operation's name, or a piece of a URL): the
 * page waits for one of each (at most 15 s) and returns their bodies -
 * the data a web app fetches for itself, whatever its private query ids.
 */
export async function credentialPageAction(cookies: SessionCookie[], url: string, actionJs: string, timeoutMs = DEFAULT_TIMEOUT_MS, capture: string[] = []): Promise<{ title: string; url: string; text: string; actionResult: string; arrived: boolean; cookies: SessionCookie[]; captured: CapturedResponse[] }> {
	return withHeadlessChrome(timeoutMs, async (cdp) => {
		await cdp.call("Network.enable");
		const captured: CapturedResponse[] = [];
		const kept = new Map<string, { name: string; url: string }>();
		let capturedBytes = 0;
		let lastCapture = 0;
		if (capture.length > 0) {
			const socket = cdp;
			socket.onEvent((method, params) => {
				if (method === "Network.requestWillBeSent") {
					const request = params.request as { url?: string; postData?: string } | undefined;
					const name = requestName(request?.url ?? "", request?.postData ?? "");
					if (capture.some((c) => name === c || (request?.url ?? "").includes(c))) kept.set(String(params.requestId), { name, url: request?.url ?? "" });
				} else if (method === "Network.loadingFinished" && kept.has(String(params.requestId))) {
					const hit = kept.get(String(params.requestId))!;
					socket.call<{ body: string; base64Encoded: boolean }>("Network.getResponseBody", { requestId: params.requestId }).then((got) => {
						if (got.base64Encoded || got.body.length > CAPTURE_BODY_LIMIT || capturedBytes + got.body.length > CAPTURE_TOTAL_LIMIT) return;
						capturedBytes += got.body.length;
						captured.push({ ...hit, body: got.body });
						lastCapture = Date.now();
					}, () => {});
				}
			});
		}
		// Sites refuse a "HeadlessChrome" user agent outright (x.com: 403); present as the Chrome it is.
		const { userAgent } = await cdp.call<{ userAgent: string }>("Browser.getVersion");
		await cdp.call("Network.setUserAgentOverride", { userAgent: userAgent.replace("HeadlessChrome", "Chrome") });
		await cdp.call("Network.setCookies", { cookies: cookies.map((c) => ({ ...c, expires: c.expires > 0 ? c.expires : undefined })) });
		await cdp.call("Page.navigate", { url });
		const wanted = new URL(url);
		const wantedHosts = new Set([wanted.host]);
		if (wanted.host === "twitter.com") wantedHosts.add("x.com");
		if (wanted.host === "x.com") wantedHosts.add("twitter.com");
		const arrived = await waitFor(cdp, `(() => { const ready = document.readyState === "interactive" || document.readyState === "complete"; const host = new URL(location.href).host; const requested = ${JSON.stringify([...wantedHosts])}.includes(host) && location.pathname === ${JSON.stringify(wanted.pathname)}; return ready && requested && !!document.body && document.body.innerText.length > 0; })()`, Math.min(20_000, timeoutMs), "requested rendered page").then(() => true, () => false);
		let actionResult = "";
		if (arrived && actionJs.trim()) {
			const value = await evaluate(cdp, actionJs, true);
			actionResult = typeof value === "string" ? value : JSON.stringify(value ?? null);
		}
		await sleep(1_000);
		if (arrived && capture.length > 0) {
			// One of each asked-for response, then a quiet moment for the rest of its kind (a page loads several).
			const deadline = Date.now() + CAPTURE_WAIT_MS;
			while (Date.now() < deadline && !capture.every((c) => captured.some((r) => r.name === c || r.url.includes(c)))) await sleep(250);
			while (Date.now() < deadline && Date.now() - lastCapture < CAPTURE_QUIET_MS) await sleep(250);
		}
		const state = JSON.parse(String(await evaluate(cdp, pageTextExpression()))) as { title: string; url: string; text: string };
		if (!state.text) state.text = `NO TEXT title=${state.title} url=${state.url} requested=${url}`;
		const after = (await cdp.call<{ cookies: SessionCookie[] }>("Network.getAllCookies")).cookies;
		return { ...state, actionResult, arrived, cookies: after, captured };
	});
}

/** Every cookie a saved Chrome profile holds, decrypted by a headless Chrome on it. Returns after that Chrome has exited, so the caller may delete the profile. */
export async function profileCookies(profile: string, timeoutMs = 20_000): Promise<SessionCookie[]> {
	const chrome = chromeBinary();
	if (!chrome) throw new Error("no Chrome/Chromium/Brave binary found");
	rmSync(join(profile, "DevToolsActivePort"), { force: true });
	const proc = spawn(chrome, ["--headless=new", "--disable-gpu", "--no-first-run", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", `--user-data-dir=${profile}`, "about:blank"], { stdio: "ignore" });
	const exited = new Promise((resolve) => proc.once("exit", resolve));
	let cdp: CdpSocket | undefined;
	try {
		cdp = await CdpSocket.open(await debuggerUrlFor(profile, timeoutMs, "about:blank"));
		return (await cdp.call<{ cookies: SessionCookie[] }>("Network.getAllCookies")).cookies;
	} finally {
		cdp?.close();
		proc.kill();
		await exited;
	}
}

/**
 * Open `url` in the person's own default browser - their profile, signed-in
 * accounts and passkeys - with nothing attached. For a sign-in that ends on
 * a page whose address carries the result, follow it with visitedUrlsLike.
 */
export function openInDefaultBrowser(url: string): void {
	const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
	spawn(opener, [url], { stdio: "ignore", detached: true }).unref();
}

/** The person's Chromium-family History files (Chrome, Brave, Edge, Arc, Chromium; every profile). */
function chromiumHistoryFiles(): string[] {
	const home = homedir();
	const roots = process.platform === "darwin"
		? ["Google/Chrome", "Google/Chrome Beta", "BraveSoftware/Brave-Browser", "Microsoft Edge", "Arc/User Data", "Chromium"].map((d) => join(home, "Library", "Application Support", d))
		: [".config/google-chrome", ".config/BraveSoftware/Brave-Browser", ".config/microsoft-edge", ".config/chromium"].map((d) => join(home, d));
	const files: string[] = [];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		// macOS can refuse a browser's folder (privacy protection): that browser is just not looked at.
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const entry of entries) {
			const history = join(root, entry, "History");
			if ((entry === "Default" || entry.startsWith("Profile ")) && existsSync(history)) files.push(history);
		}
	}
	return files;
}

/**
 * Addresses starting with one of `prefixes` that the person's Chromium-family
 * browsers visited (Chrome writes History every few seconds). Only rows
 * matching a prefix are read - nothing else of their history is looked at.
 */
export function visitedUrlsLike(prefixes: string[]): string[] {
	const out: string[] = [];
	for (const db of chromiumHistoryFiles()) {
		// The browser holds the db open; read a snapshot.
		const snap = join(tmpdir(), `roostr-history-${crypto.randomUUID()}`);
		try {
			copyFileSync(db, snap);
			const sqlite = new Database(snap, { readonly: true });
			for (const prefix of prefixes) {
				const rows = sqlite.query("SELECT url FROM urls WHERE substr(url, 1, ?) = ? ORDER BY last_visit_time DESC LIMIT 20").all(prefix.length, prefix) as Array<{ url: string }>;
				for (const r of rows) out.push(r.url);
			}
			sqlite.close();
		} catch {
			// A browser mid-write or a locked file: the next poll reads it.
		} finally {
			rmSync(snap, { force: true });
		}
	}
	return out;
}
