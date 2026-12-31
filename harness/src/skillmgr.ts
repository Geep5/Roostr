/**
 * Installable skills — a curated catalog of device-local capabilities
 * (CLIs the agents can shell out to). Toggling one on in Settings runs a
 * one-shot installer subagent (the harness's own spawn machinery, holdfast
 * lineage) gated by a deterministic check command.
 *
 * State lives only in vault objects: this machine's `capability` object per
 * key (status/error). The harness never derives it from local files; an
 * install/enable/disable action writes it, and whatever the objects say is
 * what this machine can do. The agent-facing skill body is the key's
 * shared `skill` object.
 *
 * Auth handoff: when a skill installs fine but needs a human to finish
 * OAuth (gws), the capability goes `needs_auth` and the installer posts to
 * this machine's own discussion - the state is a fact about this device,
 * and the Machine panel is where a human already looks for it.
 */

import { createDefault, fetchObject, mutate, setField, str, sv, type QueryRow, type ValueJSON } from "./api";
import { copyBody, copyFields, spacelessSource } from "./skill-spaces";
import { machines, publishMachine } from "./machine";
import { machineId } from "./roster";
import { humanRef, postTo } from "./conv";
import { activeCapabilityKeys, myCapabilities, publishHoldup, sweepHoldupBadges, upsertCapability, type CapabilityStatus } from "./capabilities";
import { SKILL_TYPE, objectText } from "./skills";

export interface CatalogEntry {
	key: string;
	/** The human name ("Headless Chrome"): the key's Skill object is created with it, and every display of the key reads that object's name. */
	name: string;
	description: string;
	/** One-shot OMP prompt that performs the install. */
	installPrompt: string;
	/** Uninstall prompt for the rare toggle-off-and-remove path. */
	uninstallPrompt: string;
	/** Deterministic gate: exit 0 = installed. */
	checkCmd: string;
	/** Optional second gate: exit 0 = authenticated. Failing => needs-auth. */
	authCheckCmd?: string;
	/** Human instruction shown in Settings + posted to the Setup chat. */
	authHint?: string;
	/** Agent-facing skill body: the Skill object's page until someone edits it. */
	skillBody: string;
	/** Earlier catalog bodies: a Skill page still holding one verbatim (never edited) is upgraded to `skillBody`. */
	legacySkillBodies?: string[];
	/** The spaces its Skill is seeded in (an extension's `spaces`); unset = every space you own. */
	spaces?: string[];
}

/** The built-in catalog; private extensions (extensions.ts) append their own entries at load. */
export const CATALOG: CatalogEntry[] = [
	{
		key: "browserless",
		name: "Headless Chrome",
		description: "Render pages, screenshots, and PDFs in headless Chrome, and run JavaScript in a page with a kept profile - which is how an agent signs in to a site itself.",
		// Two traps, both learned the hard way. The npm package named
		// `browserless` is a Puppeteer *library* with no `bin`, so installing
		// it can never satisfy `command -v browserless`. And a throwaway
		// --user-data-dir makes Chrome finish the page but never exit: the DOM
		// lands on stdout complete, then the command hangs until something
		// kills it. `--headless=new` already runs in its own `Chrome-headless`
		// profile, separate from the human's, so the render modes pass no
		// profile flag. The --eval mode is different: it drives Chrome over
		// the DevTools protocol and always ends with Browser.close, which both
		// exits Chrome and flushes the profile - so a kept --profile holds a
		// sign-in from one run to the next.
		installPrompt:
			"Put a `browserless` command on PATH on this Mac that drives the locally installed Chrome in headless mode. " +
			"Do NOT `npm install -g browserless` — that package is a library with no executable, so the check would keep failing. " +
			"Write a small shell script named `browserless` into a directory that is already on PATH AND writable by you without sudo " +
			"(check with `test -w`; on a Homebrew Mac that is usually $(brew --prefix)/bin, otherwise ~/.local/bin — create it and say so if you use it), then chmod +x it. " +
			"NEVER use sudo or any command that can prompt for a password: nothing can type it, so the install would hang until it times out. " +
			"It must find a Chrome binary, trying in order: " +
			"'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', " +
			"'/Applications/Chromium.app/Contents/MacOS/Chromium', " +
			"'/Applications/Brave Browser.app/Contents/MacOS/Brave Browser', " +
			"then `command -v chromium chrome google-chrome-stable`; exit 1 with a clear message if none exist. " +
			"Use EXACTLY these Chrome flags and no others: --headless=new --disable-gpu --virtual-time-budget=15000. " +
			"Do NOT pass --user-data-dir and do not create any temp directory: --headless=new already uses its own profile, and a fresh " +
			"temp profile makes Chrome dump the page and then never exit, so the command hangs until it is killed. " +
			"Send Chrome's stderr to /dev/null so its GPU and updater noise never reaches the caller; leave stdout clean. " +
			"Behaviour: `browserless <url>` prints the rendered DOM (--dump-dom); " +
			"`browserless --screenshot <file> <url>` writes a PNG (--screenshot=FILE --window-size=1280,900); " +
			"`browserless --pdf <file> <url>` writes a PDF (--print-to-pdf=FILE); `browserless --help` prints this usage. " +
			"Also add an eval mode, `browserless [--profile <name>] [--wait <ms>] --eval '<js>' <url>`, which opens the page, runs the JavaScript in it and prints the result. " +
			"It needs the Chrome DevTools Protocol over a WebSocket, which a shell script cannot speak: write this mode as a JavaScript file run by `bun` or by `node` 22+ (whichever is on PATH; both have a global WebSocket and fetch), " +
			"with no npm packages, installed next to the script and called from it. Exactly: " +
			"with --profile NAME the Chrome user data dir is ~/.browserless/profiles/NAME (create it; keep it between runs so sign-ins persist); without --profile it is a fresh temp dir removed afterwards. " +
			"Delete a stale DevToolsActivePort file in that dir, launch Chrome with --headless=new --disable-gpu --no-first-run --no-default-browser-check --window-size=1280,900 --remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --user-data-dir=<dir> about:blank (stderr to /dev/null), " +
			"read the port from <dir>/DevToolsActivePort, and attach to the page target from http://127.0.0.1:<port>/json/list. " +
			"Before navigating, call Network.setUserAgentOverride with Browser.getVersion's userAgent with 'HeadlessChrome' replaced by 'Chrome' (sites refuse the headless one). " +
			"Navigate to <url>, wait for Page.loadEventFired (at most 30 s), then 2 s more for the page's scripts. " +
			"Run the JS as the body of an async function (Runtime.evaluate with awaitPromise and returnByValue) so it can `await` and `return`; print a returned string as-is and anything else as JSON; " +
			"if it throws, print the exception to stderr and exit 1. With --wait MS, keep the page open MS milliseconds after printing the result before closing, so a navigation the JS started (a form submit) finishes and its cookies land in the profile. " +
			"ALWAYS end by sending Browser.close over the still-open DevTools WebSocket and waiting for Chrome to exit (kill it after 10 s), on success and on error alike - never close the WebSocket or kill Chrome first: without Browser.close the profile loses its new cookies and storage. " +
			"Only one run may use a profile at a time, and a second run must WAIT, never fail: before launching Chrome, claim <dir>/.browserless.lock by creating it exclusively (flag wx) with this process id; while another live process holds it, retry every 500 ms for up to 120 s (then exit 1 saying another browserless run holds that profile); a lock whose process is gone is stale - remove it and claim it; remove the lock when the run ends, however it ends. Give up the whole run after 120 s of its own work. " +
			"Do not start any long-running service. " +
			"Verify all of these yourself before finishing, and fix the script if any of them is slow or hangs: " +
			"`time browserless https://example.com | head -3` (must finish in a few seconds), " +
			"`browserless https://example.com | wc -c` (must be non-empty), `browserless --help`, " +
			"`browserless --eval 'return document.title' https://example.com` (prints Example Domain), " +
			"`browserless --profile bltest --eval 'document.cookie = \"k=kept; max-age=3600\"; localStorage.setItem(\"k\", \"kept\"); return \"set\"' https://example.com` then `browserless --profile bltest --eval 'return document.cookie + \" \" + localStorage.getItem(\"k\")' https://example.com` (prints k=kept kept - then delete ~/.browserless/profiles/bltest), " +
			"`browserless --eval 'throw new Error(\"boom\")' https://example.com` (exits 1 and leaves no Chrome running), " +
			"two runs on one profile at once - `browserless --profile bltest --wait 6000 --eval 'return 1' https://example.com & sleep 0.5; browserless --profile bltest --eval 'return 2' https://example.com; wait` - must print both 1 and 2 (the second waits for the first), " +
			"and with a stale lock - `echo 999999 > ~/.browserless/profiles/bltest/.browserless.lock` then `browserless --profile bltest --eval 'return 3' https://example.com` - must print 3 (then delete ~/.browserless/profiles/bltest). " +
			"Finish only when `command -v browserless` succeeds.",
		uninstallPrompt:
			"Remove the `browserless` command from this Mac: find it with `command -v browserless` and delete that file and the eval-mode JavaScript file installed next to it " +
			"(small scripts this machine wrote, not a package). Leave ~/.browserless/profiles alone: it holds sign-ins. Finish when `command -v browserless` fails.",
		checkCmd: "command -v browserless",
		skillBody:
			"Web pages through this machine's headless Chrome.\n" +
			"Every agent has the `web_fetch` tool — that renders a page logged out, brokered by the harness; just call it with a URL.\n" +
			"Agents with shell access can run the `browserless` command directly:\n" +
			"`browserless <url>` prints the rendered DOM; `browserless --screenshot out.png <url>` and `browserless --pdf out.pdf <url>` capture the page. These run logged out.\n" +
			"`browserless [--profile <name>] [--wait <ms>] --eval '<js>' <url>` opens the page, runs the JavaScript in it (an async function body: `await` and `return` work) and prints what it returns (a string as-is, anything else as JSON). --wait keeps the page open that long afterwards.\n" +
			"Signing in yourself: use one --profile per site and account (e.g. `--profile example-com-alice`). The profile keeps cookies and storage between runs, so sign in once and later runs are already signed in. Check first whether the page is signed in; only fill the login form when it is not.\n" +
			"Filling a form from --eval: set an input with the native setter so the site's framework sees it - `const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, 'text'); input.dispatchEvent(new Event('input', { bubbles: true }));`. A submit usually navigates away, which ends your JS mid-await: schedule the click (`setTimeout(() => button.click(), 0)`), return right away, and run with `--wait 8000` so the sign-in lands in the profile. Then check with a second call.\n" +
			"Reading a signed-in site's own API: `fetch` from --eval runs as the signed-in page, with its cookies and origin.\n" +
			"Runs on one profile queue by themselves: a second run waits (up to 2 minutes) for the first to finish, so never retry or sleep around a busy profile yourself. Never print a password in chat or on an object; a site's own login (a skill or your system prompt) says where it lives.\n" +
			"For a login a person signed in through Connect, use credential_fetch and credential_action with the Credential in your Credentials property instead.\n" +
			"Prefer plain curl for static pages: this launches a browser per call.",
		legacySkillBodies: [
			"Web pages through this machine's headless Chrome.\n" +
				"Every agent has the `web_fetch` tool — that renders a page logged out, brokered by the harness; just call it with a URL.\n" +
				"Agents with shell access can run the `browserless` command directly:\n" +
				"`browserless <url>` prints the rendered DOM; `browserless --screenshot out.png <url>` and `browserless --pdf out.pdf <url>` capture the page. These run logged out.\n" +
				"`browserless [--profile <name>] [--wait <ms>] --eval '<js>' <url>` opens the page, runs the JavaScript in it (an async function body: `await` and `return` work) and prints what it returns (a string as-is, anything else as JSON). --wait keeps the page open that long afterwards.\n" +
				"Signing in yourself: use one --profile per site and account (e.g. `--profile example-com-alice`). The profile keeps cookies and storage between runs, so sign in once and later runs are already signed in. Check first whether the page is signed in; only fill the login form when it is not.\n" +
				"Filling a form from --eval: set an input with the native setter so the site's framework sees it - `const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set; set.call(input, 'text'); input.dispatchEvent(new Event('input', { bubbles: true }));`. A submit usually navigates away, which ends your JS mid-await: schedule the click (`setTimeout(() => button.click(), 0)`), return right away, and run with `--wait 8000` so the sign-in lands in the profile. Then check with a second call.\n" +
				"Reading a signed-in site's own API: `fetch` from --eval runs as the signed-in page, with its cookies and origin.\n" +
				"One run at a time per profile. Never print a password in chat or on an object; a site's own login (a skill or your system prompt) says where it lives.\n" +
				"For a login a person signed in through Connect, use credential_fetch and credential_action with the Credential in your Credentials property instead.\n" +
				"Prefer plain curl for static pages: this launches a browser per call.",
			"Web pages through this machine's headless Chrome.\n" +
				"Every agent has the `web_fetch` tool — that IS this capability, brokered by the harness; just call it with a URL.\n" +
				"Agents with shell access can also run the `browserless` command directly for screenshots/PDFs.\n" +
				"Use it when a page needs JavaScript to render (SPAs, dashboards) and plain curl returns an empty shell.\n" +
				"`browserless <url>` prints the rendered DOM; `browserless --screenshot out.png <url>` and `browserless --pdf out.pdf <url>` capture the page.\n" +
				"It runs in Chrome's own headless profile, never signed in as the human — expect logged-out pages.\n" +
				"For a task that needs an account, do NOT use browserless. Read logged-in pages with credential_fetch and act with credential_action, both through a Credential the agent lists in its Credentials property.\n" +
				"Prefer plain curl for static pages: this launches a browser per call.",
		],
	},
	{
		key: "google",
		name: "Google Workspace",
		description: "Google Workspace from the shell via the gws CLI — Gmail, Calendar, Drive under the signed-in account.",
		installPrompt:
			"Install the `gws` Google Workspace CLI on this Mac (Homebrew or npm, whichever the project documents). " +
			"Do NOT attempt the OAuth login — a human completes that separately. " +
			"Finish only when `command -v gws` succeeds.",
		uninstallPrompt:
			"Uninstall the `gws` Google Workspace CLI from this Mac (reverse however it was installed — brew or npm). " +
			"Finish when `command -v gws` fails.",
		checkCmd: "command -v gws",
		// No machine-wide sign-in to check: each account's sign-in is a Google
		// Credential (google-credentials.ts), used per call by gws-as.
		skillBody:
			"Google Workspace access through the `gws` CLI. Google accounts are Credentials (service google-account) listed in your Credentials property - `gws-as <that account> ...` uses its sign-in on whatever computer you run on. Never call bare `gws` when the object names an account or has a `google_account` property; call `gws-as <account> ...` so the mailbox/calendar/drive identity is explicit. If no account is named, first check the object and its discussion; if still ambiguous, say which account you need before reading private data.\n" +
			"Check auth FIRST: `gws-as <account> auth status` — `auth_method` must not be `none`.\n" +
			"An absent or under-scoped token makes Gmail list calls answer `exit 0` with `{\"resultSizeEstimate\": 0}`, which is indistinguishable from an empty mailbox. Never conclude \"no such mail\" from a zero result you did not auth-check.\n" +
			"Shape: `gws <service> <resource> [sub-resource] <method> --params '<JSON>'`. Path parameters go INSIDE --params (`userId` for Gmail), not as flags — there is no `--user-id`, and omitting it fails with \"Required path parameter userId is missing\".\n" +
			"Gmail has helpers; prefer them over raw methods. There is no `gws gmail search`.\n" +
			"Search: `gws gmail +triage --query \"from:someone@example.com\" --max 10 --format table` — prints date, from, id, subject. Any Gmail query works (`from:`, `subject:`, `newer_than:7d`); default query is `is:unread`.\n" +
			"Read one: `gws gmail +read --id <id>` for the plain-text body, `--headers` to include From/To/Subject/Date. Raw `users messages get` returns base64 — use `+read` instead.\n" +
			"Raw search when you need message ids only: `gws gmail users messages list --params '{\"userId\":\"me\",\"q\":\"from:someone@example.com\"}'`.\n" +
			"Write helpers: `+reply`, `+reply-all`, `+forward`, `+send` (they handle threading). Calendar and Drive follow the same shape: `gws calendar events list --params '{\"calendarId\":\"primary\"}'`, `gws drive files list --params '{\"pageSize\":10}'`.\n" +
			"Read before you write: list/search first, and never send mail or modify events unless the task explicitly asks.",
	},
	{
		key: "claude-design",
		name: "Claude Design",
		description: "Make designs (social posts, posters, landing pages, UI mockups) with Claude Design: publishes a canvas on claude.ai and keeps a PNG of each artboard on the object.",
		// The harness itself links `roostr-design` (harness/bin) into
		// ~/.local/bin at start; the install only brings Claude Code and Chrome.
		installPrompt:
			"Make Claude Code and Google Chrome ready on this Mac for Claude Design. " +
			"If `command -v claude` fails, install Claude Code with its official installer: `curl -fsSL https://claude.ai/install.sh | bash`; otherwise run `claude update`. " +
			"If Google Chrome is not in /Applications, install it with `brew install --cask google-chrome` when Homebrew is present; if that is not possible, stop and say a person must install Google Chrome. " +
			"NEVER use sudo or anything that can prompt for a password. Do NOT sign Claude Code in or run /login: a person does that. " +
			"Finish only when `roostr-design --check` exits 0; if `roostr-design` is not found, say the harness needs a restart to put it on PATH.",
		uninstallPrompt:
			"Claude Design needs nothing removed: Claude Code and Chrome are the person's own apps. Remove only the `roostr-design` link from ~/.local/bin if it is there, and finish.",
		checkCmd: "roostr-design --check",
		authCheckCmd: "roostr-design --auth-check",
		authHint: "On this computer run `claude`, sign in with /login (a claude.ai Pro, Max, Team or Enterprise account), then run /design consent; then Re-check in Settings → Skills.",
		skillBody:
			"Use this when someone asks for a design: a social post, poster, flyer, landing page, UI mockup or screen flow, one-pager, ad, thumbnail. Claude Design (Claude Code's /design) drafts it as artboards on a canvas published on claude.ai; Roostr keeps a PNG of each artboard as a File.\n" +
			"Make one with shell_exec (about a minute, up to 20; one at a time per computer, a second run waits):\n" +
			"roostr-design --space <this space's id> <<'BRIEF'\n<the brief>\nBRIEF\n" +
			"Always pass the brief in that quoted <<'BRIEF' block, never as a \"...\" argument: the shell would eat \"$1\" from \"$1.3M\". Write it like a designer's brief: what it is and its size (\"a 1080x1080 Instagram post\", \"a 1080x1350 poster\", \"a landing page hero at 1440 wide\"), the exact text to show, the audience, and the look (style, colors, mood). Use the real facts from the object - names, dates, numbers - never placeholders unless asked for a template.\n" +
			"It prints one JSON line: `url` (the design on claude.ai - private to the computer's claude.ai account until shared there; people edit it in a desktop browser and can export PNG or PDF), `files` (one File object per artboard, `id` and `name`, already stored in the space), or `error` (what went wrong, in words).\n" +
			"Then: put each File on the object with object_add_link, and reply with the claude.ai link and what you made. To change a design, run it again with a brief that says what to change, and replace the old File link on the object with the new one.\n" +
			"When it fails, say so plainly and put it on the object's Error (object_flag_error): \"not signed in\" means a person must run `claude` on this computer, then /login and /design consent; a usage limit means the Claude plan's limit is reached until it resets. Never retry in a loop.",
	},
	{
		key: "video-clips",
		name: "Video Clips",
		description: "Download YouTube, Twitch and other online video clips (or a part of a long video) as MP4 Files on the object, with yt-dlp and ffmpeg.",
		// The harness links `roostr-clip` (harness/bin) into ~/.local/bin at
		// start; the install only brings yt-dlp and ffmpeg.
		installPrompt:
			"Make yt-dlp and ffmpeg ready on this Mac. With Homebrew: if `command -v yt-dlp` fails run `brew install yt-dlp`, otherwise `brew upgrade yt-dlp` (it must be 2026.08.19 or newer - older versions get HTTP 403 from YouTube); if `command -v ffmpeg` fails run `brew install ffmpeg`. " +
			"If Homebrew is missing, stop and say a person must install it (https://brew.sh). NEVER use sudo or anything that can prompt for a password. " +
			"Finish only when `roostr-clip --check` exits 0; if `roostr-clip` is not found, say the harness needs a restart to put it on PATH.",
		uninstallPrompt: "Video Clips needs nothing removed: yt-dlp and ffmpeg may be used by other programs. Remove only the `roostr-clip` link from ~/.local/bin if it is there, and finish.",
		checkCmd: "roostr-clip --check",
		skillBody:
			"Use this when someone wants an online video or a part of one: a YouTube video or Short, a Twitch clip or VOD, or any link yt-dlp supports (X, Instagram, TikTok, Vimeo...).\n" +
			"Download with shell_exec (seconds for a clip; a long video takes longer):\n" +
			"roostr-clip --space <this space's id> '<link>'\n" +
			"For part of a long video add --start and --end (75, 1:15 or 1:02:03): roostr-clip --space <id> '<link>' --start 2:10 --end 2:40. Prefer a part over a whole long video - Files over 1 GB are refused.\n" +
			"It prints one JSON line: the stored File (`id`, `name`, `duration` in seconds, `size`, `width`, `height`, `audio`), or `error` in words. The video is one MP4 (H.264/AAC up to 1080p), already checked with ffprobe and stored in the space.\n" +
			"Then put the File on the object with object_add_link and reply with what you got (title, length). Several links: one command per link.\n" +
			"A video you made or edited elsewhere (a Palmier export, a file on this computer) is stored the same way: roostr-clip --space <id> --store '<path>' [--name '<name>'].\n" +
			"When it fails, say so plainly and put it on the object's Error (object_flag_error); an HTTP 403 means yt-dlp on this computer is out of date (a person runs `brew upgrade yt-dlp`). Never retry in a loop.",
	},
	{
		key: "palmier",
		name: "Palmier",
		description: "Edit videos with Palmier Pro, the Mac video editor, headless: import clips, cut, caption, reframe, color, generate and export - then keep the result as a File.",
		installPrompt:
			"Palmier Pro is the person's own app (a paid subscription): do NOT download or install it. If /Applications/PalmierPro.app is missing, stop and say a person must install Palmier Pro from https://www.palmier.io/download (macOS 26 or newer) and sign in. " +
			"Otherwise finish only when `roostr-palmier --check` exits 0 (it starts Palmier hidden when it isn't running); if `roostr-palmier` is not found, say the harness needs a restart to put it on PATH.",
		uninstallPrompt: "Palmier needs nothing removed: Palmier Pro is the person's own app. Remove only the `roostr-palmier` link from ~/.local/bin if it is there, and finish.",
		checkCmd: "roostr-palmier --check",
		authCheckCmd: "roostr-palmier --auth-check",
		authHint: "Open Palmier Pro on this computer and sign in (Settings → Account); then Re-check in Settings → Skills.",
		skillBody:
			"Use this to edit video: cut clips together, trim, remove silences or filler words, add captions or titles, reframe for vertical, color, speed ramps, generate media, and export. Palmier Pro runs headless on this computer: projects open without a window, so a person's own editing isn't disturbed.\n" +
			"Call its tools with shell_exec through `roostr-palmier`:\n" +
			"roostr-palmier tools                 every tool, one line each\n" +
			"roostr-palmier tools <name>          one tool's description and inputs - read it before the first call of a tool\n" +
			"roostr-palmier call <name> <<'JSON'\n{...the tool's inputs...}\nJSON\n" +
			"Always pass inputs in that quoted <<'JSON' block. It prints the tool's result (usually JSON), or `error`.\n" +
			"A typical edit: manage_project (action list, or create a new project - one per piece of work, named after the object), import_media (source.path for a downloaded file, or source.url), get_media for ids, then add_clips / insert_clips onto its timeline, get_timeline to read it back, edits (remove_silence, add_captions, apply_layout, set_clip_properties...), inspect_timeline to look at frames and check the result, then export_project and manage_exports until it is done.\n" +
			"Check what you did: Palmier's tools report success even when an edit landed somewhere else, so read the timeline back (get_timeline) or render a frame (inspect_timeline) after edits that matter. manage_snapshots saves a point to go back to before big changes.\n" +
			"Keep the export in Roostr: roostr-clip --space <this space's id> --store '<exported file path>' --name '<name>' (needs the Video Clips Skill), then object_add_link the File and reply with what you made and the Palmier project's name, so a person can open it there (manage_project action show opens its window).\n" +
			"Generation (generate_video, generate_image, generate_audio, upscale_media) spends the person's Palmier credits: use it only when asked, and say what it cost (get_usage).\n" +
			"When something fails, say so plainly and put it on the object's Error (object_flag_error). Never retry in a loop.",
	},
	{
		key: "rive",
		name: "Rive",
		description: "Make Rive graphics, animations and interactive scenes (title cards, intros, games, UI) with the Rive CLI in a project folder, and render them to images and video Files.",
		// The harness links `roostr-rive` (harness/bin) into ~/.local/bin at
		// start; the install only brings the Rive CLI and ffmpeg.
		installPrompt:
			"Make the Rive CLI and ffmpeg ready on this Mac. If the Rive CLI is missing (neither `command -v rive` nor ~/.rive/bin/rive), install it with `curl -fsSL https://releases.rive.app/cli/install.sh | sh`. " +
			"If it is already installed, do NOT run `rive update` or `rive switch`: a newer CLI can break existing projects, so a person updates it deliberately. " +
			"If `command -v ffmpeg` fails, run `brew install ffmpeg` (if Homebrew is missing, stop and say a person must install it from https://brew.sh). NEVER use sudo or anything that can prompt for a password. " +
			"Finish only when `roostr-rive --check` exits 0; if `roostr-rive` is not found, say the harness needs a restart to put it on PATH.",
		uninstallPrompt: "Rive needs nothing removed: the Rive CLI and ffmpeg are the person's own tools. Remove only the `roostr-rive` link from ~/.local/bin if it is there, and finish.",
		checkCmd: "roostr-rive --check",
		skillBody:
			"Use this for anything made with Rive: title cards, intros and outros, animated graphics, interactive scenes, games, UI. The work lives in a Rive CLI project (a folder with rive.yaml, RML scenes, Luau scripts) - usually your Project folder or a folder inside it.\n" +
			"Making and editing: the Rive CLI teaches itself. Read the project's AGENTS.md first and follow it - it holds that project's own rules. Look things up with `rive docs` and `rive schema <Type>`; after every edit run `rive <dir> --verify` and `rive inspect <dir> --json`, and read what got built. Start new work with `rive create <name>` (or `rive samples`). The CLI may be at ~/.rive/bin/rive if `rive` is not on PATH. Never run `rive update` or `rive switch`: a person updates the CLI, because a new one can break existing projects.\n" +
			"Show the person what you made - images and video as Files on the object, with shell_exec:\n" +
			"roostr-rive shot <dir> --space <this space's id> [--at 2s] [--size 1920x1080] [--data path=value]   one frame as a PNG\n" +
			"roostr-rive render <dir> --space <id> --seconds 3.6 [--fps 30|60] [--size 1920x1080] [--data path=value]... [--alpha] [--out <path>]   a video: H.264 MP4, or with --alpha a ProRes 4444 MOV with transparency (the scene's background must be bound to a view model color `bg`)\n" +
			"--data sets view model properties for that render (names, scores, players - the same scene, new content); --out also keeps a copy, e.g. in the project's build/. It prints the stored File (`id`, `name`...) or `error`. Look at a shot before rendering a whole video; renders take about a second per frame.\n" +
			"Then put the File on the object with object_add_link and reply with what you made. If the project has its own render scripts (render_video.py and the like) and the person asks for those, use them instead and store the result with `roostr-clip --store` (Video Clips Skill).\n" +
			"When something fails, say so plainly and put it on the object's Error (object_flag_error). Never retry in a loop.",
	},
	{
		key: "poster-studio",
		name: "Poster Studio",
		description: "Make Maker-Faire-style typographic posters - bold inflated lettering, supporting text, an optional photo - as PNG, SVG and looping MP4 Files, with the open-source Poster Studio.",
		// The harness links `roostr-poster` (harness/bin) into ~/.local/bin at
		// start; the install brings the studio itself into the Capability's
		// Project folder, Node, librsvg and ffmpeg.
		installPrompt:
			"Make Poster Studio (https://github.com/niyamax/maker-faire-kochi-poster-studio, MIT) ready on this Mac. Its folder is this computer's Poster Studio Capability's Project folder, else ~/Roostr/poster-studio: run `roostr-poster --where` and use the `folder` it prints (a person sets the Capability's Project folder to put it elsewhere). " +
			"If that folder does not exist or is empty, `git clone https://github.com/niyamax/maker-faire-kochi-poster-studio.git <folder>` (make its parent folders first). If it already holds a clone of that repository, keep it as it is - no pull, reset or branch change. If it holds anything else, stop and say so: never delete, move or overwrite a person's files. " +
			"With Homebrew: if `node --version` fails or is below 22 run `brew install node` (or `brew upgrade node`); if `command -v rsvg-convert` fails run `brew install librsvg`; if `command -v ffmpeg` fails run `brew install ffmpeg`. If Homebrew is missing, stop and say a person must install it (https://brew.sh). NEVER use sudo or anything that can prompt for a password. " +
			"Then in the folder run `npm ci` and `npm run build`. " +
			"Finish only when `roostr-poster --check` exits 0 (it names the folder it checked and what is missing); if `roostr-poster` is not found, say the harness needs a restart to put it on PATH.",
		uninstallPrompt: "Poster Studio's folder is the person's own: leave it, and Node, librsvg and ffmpeg (other programs use them). Remove only the `roostr-poster` link from ~/.local/bin if it is there, and finish.",
		checkCmd: "roostr-poster --check",
		// The first Skill text (before --logo/--no-logo), so unedited Skill pages pick up the new one.
		legacySkillBodies: ["Use this for a poster or announcement that is mostly big type: an event or meetup poster, a social post or story, a banner, a newsletter header, \"we're hiring\" or \"tickets on sale\" - bold, playful Maker Faire lettering filling the frame, a line or two of supporting text, and the Maker Faire Kochi logo in the footer. For layouts with lots of text, pictures or another brand's look, use another tool.\nMake one with shell_exec (a few seconds; a video about a minute):\nroostr-poster render --space <this space's id> --headline 'SUMMER\\nMAKER\\nNIGHT' --text 'Fri 12 June, 6pm\\nThe Workshop, Kochi'\nOptions, defaults first:\n--treatment air|flex|packed   air = inflated letters sharing space; flex = open strokes, elastic proportions; packed = dense and playful\n--colour red|white            red paper with white letters, or white paper with red letters\n--format portrait|story|square|banner|newsletter   1080x1350 (4:5 feed post), 1080x1920 (story/reel), 1080x1080, 1920x1080, 1536x1024\n--image <path> [--layout window|cutout]   a PNG, JPG or WebP: window = a photo panel below the headline; cutout = an object on a transparent background (a PNG cut-out) that the letters react to\n--svg                         also keep the SVG\n--video [--curve flow|smooth|steady|punchy|elastic]   also a looping MP4 of the lettering in motion (flow loops in 12 s, the others in 20 s)\n--name '<File name>'          default: the headline; --out <path> also keeps copies on this computer\nWriting the headline: it is the poster - 2 to 4 short lines, a few words each, the most important word on its own line. `\\n` (or a real new line) starts a line, like Enter in the studio. At most 120 characters; it is set in capitals and only A-Z, 0-9, spaces and & ! ? . - can be drawn, so spell out other characters (no apostrophes, commas, colons or accents). Put dates, times, places and links in --text instead: at most 2 lines of 80 characters, any ordinary punctuation.\nIt prints one JSON line: `files` (each stored File's `id`, `name`, `mime`; one PNG, plus SVG/MP4 when asked), `width`, `height` - or `error` in words. Use the real facts from the object, never placeholders.\nThen put each File on the object with object_add_link and reply with what you made. To change a poster, render again and replace the old File link on the object with the new one.\nWhen it fails, say so plainly and put it on the object's Error (object_flag_error); a headline or option error says what to change - fix it once, never retry in a loop."],
		skillBody:
			"Use this for a poster or announcement that is mostly big type: an event or meetup poster, a social post or story, a banner, a newsletter header, a monthly highlight, \"we're hiring\" or \"tickets on sale\" - bold, playful lettering filling the frame, a line or two of supporting text, and a logo in the footer (Maker Faire Kochi's unless you give --logo or --no-logo). For layouts with lots of text or pictures, use another tool.\n" +
			"Make one with shell_exec (a few seconds; a video about a minute):\n" +
			"roostr-poster render --space <this space's id> --headline 'SUMMER\\nMAKER\\nNIGHT' --text 'Fri 12 June, 6pm\\nThe Workshop, Kochi'\n" +
			"Options, defaults first:\n" +
			"--treatment air|flex|packed   air = inflated letters sharing space; flex = open strokes, elastic proportions; packed = dense and playful\n" +
			"--colour red|white            red paper with white letters, or white paper with red letters\n" +
			"--format portrait|story|square|banner|newsletter   1080x1350 (4:5 feed post), 1080x1920 (story/reel), 1080x1080, 1920x1080, 1536x1024\n" +
			"--image <path> [--layout window|cutout]   a PNG, JPG or WebP: window = a photo panel below the headline; cutout = an object on a transparent background (a PNG cut-out) that the letters react to\n" +
			"--logo <png|jpg|svg>          your logo in the footer instead of Maker Faire Kochi's (it keeps its proportions); --no-logo leaves the footer logo out. Use one of these for anything that isn't Maker Faire Kochi's own\n" +
			"--svg                         also keep the SVG\n" +
			"--video [--curve flow|smooth|steady|punchy|elastic]   also a looping MP4 of the lettering in motion (flow loops in 12 s, the others in 20 s)\n" +
			"--name '<File name>'          default: the headline; --out <path> also keeps copies on this computer\n" +
			"Writing the headline: it is the poster - 2 to 4 short lines, a few words each, the most important word on its own line. `\\n` (or a real new line) starts a line, like Enter in the studio. At most 120 characters; it is set in capitals and only A-Z, 0-9, spaces and & ! ? . - can be drawn, so spell out other characters (no apostrophes, commas, colons or accents). Put dates, times, places and links in --text instead: at most 2 lines of 80 characters, any ordinary punctuation.\n" +
			"It prints one JSON line: `files` (each stored File's `id`, `name`, `mime`; one PNG, plus SVG/MP4 when asked), `width`, `height` - or `error` in words. Use the real facts from the object, never placeholders.\n" +
			"Then put each File on the object with object_add_link and reply with what you made. To change a poster, render again and replace the old File link on the object with the new one.\n" +
			"When it fails, say so plainly and put it on the object's Error (object_flag_error); a headline or option error says what to change - fix it once, never retry in a loop.",
	},
];

// -- Object-backed state ------------------------------------------

export type SkillPhase = "off" | "installing" | "needs-auth" | "on" | "failed" | "uninstalling";

/** Capability statuses that mean the software is present on this machine. */
const PRESENT: Partial<Record<string, true>> = { active: true, disabled: true, needs_auth: true };

/** An agent needed a machine capability and could not proceed. */
export interface Holdup {
	capability: string;
	agentId: string;
	agentName: string;
	objectId: string;
	objectName: string;
	error: string;
}

/** This machine's status for a catalog key, read from its capability object. */
async function localStatus(key: string): Promise<{ status: CapabilityStatus | ""; error: string }> {
	const row = (await myCapabilities()).get(key);
	return { status: row?.status ?? "", error: row?.error ?? "" };
}

/**
 * Write a skill's state on this machine's capability object. A heal clears
 * its error and retracts the badges its holdups filed.
 */
async function recordSkill(entry: CatalogEntry, status: CapabilityStatus, error = ""): Promise<void> {
	const previous = await localStatus(entry.key);
	await upsertCapability({ key: entry.key, name: entry.name, description: entry.description }, { status, error });
	if (status === "active" && previous.error) await sweepHoldupBadges(entry.key);
	await publishMachine();
}

/**
 * This machine's active capability keys: the capability objects that name
 * it as `served_by` with status `active`. Anything short of that is not
 * offered - not to agents, not to the resolver.
 */
export async function capabilities(): Promise<string[]> {
	return activeCapabilityKeys();
}

// ── Holdups: blocked capability calls ─────
//
// A holdup is the capability's `error` text - visible and sortable. It
// never changes the capability's status: a blocked call is an observation,
// and letting it rewrite status would keep the capability off for good.

export async function fileHoldup(h: Holdup): Promise<void> {
	void publishHoldup(h.capability, h.error);
}

/** Is a catalog capability ready to serve? Reason strings are shown to agents and humans. */
export async function skillReady(key: string): Promise<{ ok: boolean; reason: string }> {
	const entry = CATALOG.find((c) => c.key === key);
	if (!entry) return { ok: false, reason: `unknown capability "${key}"` };
	if ((await activeCapabilityKeys()).includes(key)) return { ok: true, reason: "" };
	const { status } = await localStatus(key);
	if (status === "disabled") return { ok: false, reason: `${entry.name} is switched off on this machine` };
	if (status === "needs_auth") return { ok: false, reason: `${entry.name} needs sign-in on this machine` };
	return { ok: false, reason: `${entry.name} is not active on this machine` };
}

// -- Live jobs ----------------------------------------------------

interface Job {
	phase: "installing" | "uninstalling";
	log: string[];
}

const jobs = new Map<string, Job>();


// -- Helpers ------------------------------------------------------

async function sh(cmd: string): Promise<{ ok: boolean; out: string }> {
	const proc = Bun.spawn(["sh", "-lc", cmd], { stdout: "pipe", stderr: "pipe" });
	const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
	const code = await proc.exited;
	return { ok: code === 0, out: (out + err).trim() };
}

/** Post a setup line to this machine's discussion (the Machine panel's thread). */
async function postSetupNotice(text: string): Promise<void> {
	try {
		const me = await machineId();
		const mine = (await machines()).find((m) => m.machineId === me);
		// serve() publishes this machine before anything can install
		// (index.ts:208), so a miss means the registration itself failed.
		if (!mine) throw new Error(`machine ${me.slice(0, 8)} is not registered`);
		await postTo(humanRef(mine.objectId), text, "Installer");
	} catch (err) {
		console.error("[skills] setup post failed:", err);
	}
}

/**
 * The catalog entry's Skill object in `space` among `rows`: the one carrying
 * its key, else a keyless one still named for it (made before skills had
 * keys, named by its catalog name or by the key that was its name then).
 */
function findSkillObject(entry: CatalogEntry, rows: QueryRow[], space: string): QueryRow | null {
	const here = rows.filter((r) => str(r.fields, "channel") === space);
	const names = [entry.name.toLowerCase(), entry.key.toLowerCase()];
	return here.find((r) => str(r.fields, "key") === entry.key) ?? here.find((r) => !str(r.fields, "key") && names.includes(str(r.fields, "name").toLowerCase())) ?? null;
}

/** The fixed id of a catalog Skill's copy in a space: two computers seeding at once make one. */
export const catalogSkillId = (key: string, space: string): string => `skill-${key}-${space}`;

const addBody = (id: string, text: string) => mutate("block_add", { object_id: id, block: { content: { text: { text, style: 0 } } } });

/** Replace a page's own blocks (everything but the discussion) with `text`. */
async function replaceBody(id: string, text: string): Promise<void> {
	const obj = await fetchObject(id);
	const referenced = new Set<string>();
	for (const b of obj.blocks) for (const c of b.childrenIds) referenced.add(c);
	for (const b of obj.blocks) {
		if (referenced.has(b.id) || b.id === "__discussion__") continue;
		await mutate("block_remove", { object_id: id, block_id: b.id });
	}
	await addBody(id, text);
}

/**
 * Converge the key's Skill object in `space` (seeded at boot, catalog-seeds.ts):
 * a missing one is created with the catalog name, description and body -
 * unless the space's default copy was deleted, which stays deleted. An
 * older one gains its `key`, a name still equal to its key becomes the
 * catalog name, and an empty page - or one still holding an earlier catalog
 * body verbatim, never edited - gets the catalog body; everything else is
 * the user's to edit. `rows` are the vault's skill objects. Returns whether
 * it wrote.
 */
export async function upsertSkillObject(entry: CatalogEntry, rows: QueryRow[], space: string): Promise<boolean> {
	const hit = findSkillObject(entry, rows, space);
	if (!hit) {
		const id = catalogSkillId(entry.key, space);
		if (rows.some((r) => r.id === id)) return false;
		// A spaceless one from before Skills had spaces: the copy starts as it is, edits included.
		const source = spacelessSource(rows, (r) => str(r.fields, "key") === entry.key);
		const fields: Record<string, ValueJSON> = source ? { ...copyFields(source, space), key: sv(entry.key) } : { channel: sv(space), key: sv(entry.key), description: sv(entry.description) };
		if (!(await createDefault(entry.name, SKILL_TYPE, fields, id))) return false;
		if (source) await copyBody(source.id, id);
		else await addBody(id, entry.skillBody);
		return true;
	}
	let wrote = false;
	const fix = async (key: string, value: string) => {
		await setField(hit.id, key, sv(value));
		wrote = true;
	};
	if (str(hit.fields, "key") !== entry.key) await fix("key", entry.key);
	if (str(hit.fields, "name") === entry.key && entry.name !== entry.key) await fix("name", entry.name);
	const page = objectText(await fetchObject(hit.id)).trim();
	if (page === "") {
		await addBody(hit.id, entry.skillBody);
		wrote = true;
	} else if (entry.legacySkillBodies?.some((body) => body.trim() === page)) {
		await replaceBody(hit.id, entry.skillBody);
		wrote = true;
	}
	return wrote;
}


/** Execution state from the live job, else this machine's capability object - no gates run. */
export async function skillOperationState(key: string): Promise<{ phase: SkillPhase; installed: boolean }> {
	if (!CATALOG.some((entry) => entry.key === key)) throw new Error("Unknown skill.");
	const { status } = await localStatus(key);
	const settled: SkillPhase = status === "active" ? "on" : status === "needs_auth" ? "needs-auth" : status === "broken" ? "failed" : "off";
	return { phase: jobs.get(key)?.phase ?? settled, installed: PRESENT[status] === true };
}


// -- Gates --------------------------------------------------------

/**
 * Run the install/auth gates for an already-installed skill and settle
 * state accordingly. Returns the resulting phase.
 */
export async function recheckSkill(key: string): Promise<SkillPhase> {
	const entry = CATALOG.find((c) => c.key === key);
	if (!entry) throw new Error(`unknown skill: ${key}`);
	const check = await sh(entry.checkCmd);
	if (!check.ok) {
		await recordSkill(entry, "broken", `check "${entry.checkCmd}" failed:\n${check.out}`);
		return "failed";
	}
	if (entry.authCheckCmd) {
		const auth = await sh(entry.authCheckCmd);
		if (!auth.ok) {
			await recordSkill(entry, "needs_auth", `${entry.authHint ?? "authentication required"}\n${auth.out}`);
			return "needs-auth";
		}
	}
	await recordSkill(entry, "active");
	return "on";
}

// -- Enable / disable / uninstall ---------------------------------

const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
/** How often to ask the machine whether the (un)install already landed. */
const SETTLE_POLL_MS = 4_000;

function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}

function expire(ms: number, message: string): Promise<never> {
	const { promise, reject } = Promise.withResolvers<never>();
	setTimeout(() => reject(new Error(message)), ms);
	return promise;
}

/** Which agent the installer runs as a subagent of: any served agent. */
async function installerParentId(): Promise<string> {
	const { readRoster } = await import("./roster");
	const roster = await readRoster();
	if (roster.length > 0) return roster[0];
	throw new Error("no served agent — enable one so installs can run as its subagent");
}

/**
 * Run the (un)install as a one-shot installer subagent of the harness itself.
 *
 * `settled` is the machine's own answer to "is this done" — the same check
 * the prompt names as the finish line. It is polled alongside the agent,
 * because the agent returning is NOT the definition of done: it keeps
 * narrating after the observable work lands, and one blocked shell call
 * costs five minutes, so a finished install could report "installing" for
 * as long as fifteen. Whichever settles first wins; either way onExit
 * rechecks and writes the real state.
 */
function runInstaller(
	key: string,
	phase: "installing" | "uninstalling",
	prompt: string,
	onExit: () => Promise<void>,
	settled?: () => Promise<boolean>,
): void {
	const job: Job = { phase, log: [] };
	jobs.set(key, job);
	void (async () => {
		try {
			const parentId = await installerParentId();
			const { spawnSubagent } = await import("./spawn");
			const races: Promise<string>[] = [
				spawnSubagent(prompt, "installer", { agentId: parentId, channelId: "", depth: 0, touched: new Set() }),
				expire(INSTALL_TIMEOUT_MS, "install timed out"),
			];
			if (settled) {
				races.push(
					(async () => {
						for (;;) {
							await sleep(SETTLE_POLL_MS);
							if (!jobs.has(key)) return "";
							if (await settled()) return `\n[installer] ${key} passed its check; the agent's remaining narration is not waited on.\n`;
						}
					})(),
				);
			}
			job.log.push(await Promise.race(races));
		} catch (err) {
			job.log.push(`\n[installer error] ${err instanceof Error ? err.message : String(err)}`);
		} finally {
			try {
				await onExit();
			} finally {
				jobs.delete(key);
			}
		}
	})();
}

export async function enableSkill(key: string): Promise<SkillPhase> {
	const entry = CATALOG.find((c) => c.key === key);
	if (!entry) throw new Error(`unknown skill: ${key}`);
	if (jobs.has(key)) return jobs.get(key)!.phase;

	// Already present (per its capability object, or on the machine anyway)? Just gate.
	const { status } = await localStatus(key);
	if (PRESENT[status] || (await sh(entry.checkCmd)).ok) {
		return recheckSkill(key);
	}

	runInstaller(
		key,
		"installing",
		entry.installPrompt,
		async () => {
			const phase = await recheckSkill(key);
			if (phase === "needs-auth") {
				await postSetupNotice(
					`\u2699\uFE0F **${entry.name}** installed, but needs you to finish sign-in: ${entry.authHint ?? "authenticate, then hit Re-check in Settings."}`,
				);
			} else if (phase === "failed") {
				await postSetupNotice(`\u26A0\uFE0F **${entry.name}** install failed — see the log in Settings \u2192 Skills.`);
				await recordSkill(entry, "broken", `install did not pass "${entry.checkCmd}"\n${jobLogTail(key)}`);
			}
		},
		async () => (await sh(entry.checkCmd)).ok,
	);
	return "installing";
}

function jobLogTail(key: string): string {
	const job = jobs.get(key);
	if (!job) return "";
	return job.log.join("").slice(-4000);
}

export async function disableSkill(key: string): Promise<void> {
	const entry = CATALOG.find((c) => c.key === key);
	if (!entry) throw new Error(`unknown skill: ${key}`);
	const { status } = await localStatus(key);
	if (PRESENT[status]) await recordSkill(entry, "disabled");
	// Skill object stays in the store but stops being listed (device filter).
}

export async function uninstallSkill(key: string): Promise<SkillPhase> {
	const entry = CATALOG.find((c) => c.key === key);
	if (!entry) throw new Error(`unknown skill: ${key}`);
	if (jobs.has(key)) return jobs.get(key)!.phase;
	await disableSkill(key);
	runInstaller(
		key,
		"uninstalling",
		entry.uninstallPrompt,
		async () => {
			const gone = !(await sh(entry.checkCmd)).ok;
			await recordSkill(entry, gone ? "missing" : "disabled", gone ? "" : `uninstall left "${entry.checkCmd}" passing\n${jobLogTail(key)}`);
		},
		// Symmetric finish line: gone from PATH is what removal means.
		async () => !(await sh(entry.checkCmd)).ok,
	);
	return "uninstalling";
}
