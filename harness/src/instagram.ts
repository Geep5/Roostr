/**
 * Instagram: an Instagram credential is a browser sign-in (the `sessionid`
 * cookie, brought by Roostr Pass or a Connect), and the harness signs each
 * request to Instagram's web API (www.instagram.com/api/v1/...) with that
 * session, the way instagram.com itself does in the browser (the
 * `credentials.api("instagram", ...)` a tool calls, tool-harness.ts). The
 * cookies never reach the tool or the model; anything echoing them is
 * blanked by the harness. It is Instagram's own web API, not a published
 * one: it can change without notice, so tools keep their calls few.
 */
import type { SessionCookie } from "./browser";
import { credentialSession, recipeOf, serviceCookies, sessionSignedIn } from "./credentials";
import type { CredentialApi } from "./extensions";

export const INSTAGRAM_SERVICE = "instagram";
export const INSTAGRAM_WEB = "https://www.instagram.com";
/** The id instagram.com's own web app sends as X-IG-App-ID. */
const WEB_APP_ID = "936619743392459";
const USER_AGENT = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36";
const TIMEOUT_MS = 30_000;
const SIGNED_OUT = "Instagram signed this login out - Roostr Pass brings a fresh one from Chrome";

/** The request headers a signed-in instagram.com page sends: its cookies, its CSRF token, the web app's id. */
export function instagramHeaders(cookies: SessionCookie[]): Record<string, string> {
	const csrf = cookies.find((c) => c.name === "csrftoken")?.value ?? "";
	return {
		Cookie: cookies.map((c) => `${c.name}=${c.value}`).join("; "),
		"X-CSRFToken": csrf,
		"X-IG-App-ID": WEB_APP_ID,
		"X-Requested-With": "XMLHttpRequest",
		"User-Agent": USER_AGENT,
		Referer: `${INSTAGRAM_WEB}/direct/inbox/`,
		Accept: "application/json",
	};
}

export const instagramApi: CredentialApi = {
	token: async (fields) => {
		const recipe = recipeOf(fields);
		const cookies = serviceCookies(credentialSession(fields), recipe);
		if (!sessionSignedIn(cookies, recipe)) throw new Error(`the Instagram credential has no live sign-in - ${SIGNED_OUT.split(" - ")[1]}`);
		return JSON.stringify(instagramHeaders(cookies));
	},
	call: async (token, path, method, body) => {
		if (!path.startsWith("/api/v1/")) throw new Error(`path must be on Instagram's web API (/api/v1/...), not "${path}"`);
		const res = await fetch(`${INSTAGRAM_WEB}${path}`, {
			method,
			headers: { ...(JSON.parse(token) as Record<string, string>), ...(body === undefined ? {} : { "Content-Type": "application/x-www-form-urlencoded" }) },
			body: body === undefined || method === "GET" ? undefined : new URLSearchParams(body as Record<string, string>).toString(),
			redirect: "manual",
			signal: AbortSignal.timeout(TIMEOUT_MS),
		});
		const text = await res.text();
		const login = (res.headers.get("location") ?? "").includes("/accounts/login") || /"(login_required|checkpoint_required)"/.test(text);
		if (login || res.status === 401) throw new Error(`${SIGNED_OUT} (${res.status})`);
		if (res.status === 429) throw new Error("Instagram asked to slow down (429): try again later, with fewer calls");
		if (!res.ok) throw new Error(`Instagram answered ${res.status} for ${method} ${path}: ${text.slice(0, 300)}`);
		try {
			return JSON.parse(text) as unknown;
		} catch {
			throw new Error(`Instagram answered ${method} ${path} with a page, not JSON - the session may need a fresh sign-in`);
		}
	},
};
