# Roostr

A local-first workspace where every object has its own agent.

Notes, tasks, people, projects: each is an object in a content-addressed
protobuf Change-DAG, each object carries a mailbox, and any of them can
be served by an agent. You talk to a thing where it lives — one object,
or several gathered into a group exchange — and the answer lands in that
object's own history. Agents run on machines you pair explicitly and ask a paired human before
they install or change anything on a machine. Service logins are
Credential objects: an agent uses the ones listed on it, and sees page
text, never the secret.

The substrate is **glon**, built on Odin + Rust: a native backend
serving the Change-DAG, with the object editor / queries / channels /
discussions app (desktop, phone and browser) as a pure client. Your Nostr key is your identity, sync
rides relays. Native and browser builds run the same Odin domain engine —
the browser gets it as WebAssembly, so the web view works offline with a
durable outbox and no account at all.

**How Roostr works** - objects, agents, repeats, credentials, best practices
and recipes - is in [`docs/roostr-guide.md`](docs/roostr-guide.md). Agents
working on a Roostr machine (Claude Code, Codex, …) start at
[`AGENTS.md`](AGENTS.md).

## Run

```bash
odin build src -out:glon-odin -o:speed
cd harness && bun install

# Start the store once in record mode before anything else. Roostr's apps
# (browser, desktop, iPhone) sync records by default; a store left in legacy
# DAG mode never sees their changes, and they never see its. Record mode
# sticks once the store has converted (GLON_RECORDS=0 forces legacy).
GLON_RECORDS=1 ./glon-odin serve   # stop it (Ctrl-C) once it says "listening"

# Keep Roostr running: the store, sync and harness start at boot (Linux) or
# login (macOS) and come back when one crashes.
bun run service install            # --web ../../RoostrWebsite also serves the web app on http://127.0.0.1:5190
bun run service logs               # follow every program; also: restart, uninstall
bun run pair                       # a fresh one-use pairing code, shown in the logs

# Or by hand, in separate terminals; sync does not require an agent harness:
./glon-odin serve            # API on http://127.0.0.1:7333 (GLON_DATA=~/.glon); record mode once converted
./glon-odin list             # object summaries
./glon-odin dump <objectId>  # computed state as JSON (parity testing)
./glon-odin records-check [objectId]  # offline record conversion dry run (docs/state-objects.md)
GLON_RECORDS=1 ./glon-odin list   # record store mode (docs/state-objects.md "Record mode")
GLON_RECORDS=1 ./glon-odin journal  # record mode: the unsent patches
cd harness && bun run sync         # record sync (recordsync.ts) when the store is in record mode, else legacy (nostrsync.ts)
cd harness && bun run serve        # optional: agents and machine integrations

# The single UI source is the sibling RoostrWebsite repository (NSH, app/):
cd harness && bun run src/web.ts ../../RoostrWebsite
# Builds app/web-dist with app/scripts/build-web.sh when it is missing or
# older than its sources, then serves it. Open http://127.0.0.1:5190/app: the
# page pairs with the store here and shows its one-use pairing code.
```

The service (`harness/src/service.ts`) is a systemd user unit on Linux
(`roostr.service`, started at boot by lingering) or a LaunchAgent on macOS
(`app.roostr`). Both run one supervisor (`harness/src/supervisor.ts`) that
starts each program, restarts one that exits (1 s, doubling to a minute while
it keeps dying), and writes a crash - which program, how it ended, its last
output - as the Error on this computer's Computer object. A crash loop is one
Error with a count; clearing it starts the count over. The Computer's
**Starts automatically** box is ticked while the service runs it. The harness
and sync each refuse a second copy on the same computer.

With `--web <RoostrWebsite repo>` it also runs the web app
(`harness/src/web.ts`): the same build roostr.space serves, on
`http://127.0.0.1:5190`, with the site's routing (`/<path>` is answered by
`<path>`, `<path>.html`, `<path>/index.html`, else `200.html`). Its pages
carry `<meta name="roostr-mode" content="daemon">`, so a new tab there uses
this computer's store rather than a browser replica (a choice made in the
tab's Settings still wins). The store and harness accept any loopback origin,
and only a loopback page may read the pairing code. It builds `app/web-dist`
first whenever that is missing or older than its sources (Rust's
`wasm32-unknown-unknown` target and `cargo` on the service's `PATH`), so
`bun run service restart` after a pull serves the new code.

### Toolchain

Engine artifacts are built with **Odin `dev-2026-07`** (`odin version` →
`dev-2026-07:819fdc7a8`, Homebrew `odin` 2026-07a). Both build scripts record
the compiler in their manifests (`RoostrWebsite/static/engine-core.json`,
`RoostrIOS/Vendor/glon-core.json`); a different compiler produces different
artifact hashes, so rebuild and commit the artifacts from the pinned version
or bump this line together with them. Tagged releases carry the same
fingerprints in their notes.

## Layout

```
core/          shared Odin protobuf codec, replay, query, mutation planning,
               NIP-44 v2, relay wire helpers, the shared-space authority gate,
               and the receive-side sync session (reassembly, cursor, replay groups)
abi/           bounded byte/JSON request ABI shared by every host build
wasm/          browser entry (js_wasm32) for the abi
native/        static-library entry (core_init) for Swift/C hosts
build-wasm.mjs emits RoostrWebsite/static/engine.wasm plus source/hash manifest
build-xcframework.mjs
               emits RoostrIOS/Vendor/Glon.xcframework (iOS, simulator, macOS) plus manifest
src/           native disk store, authenticated HTTP/SSE, identity and key files
harness/       Bun services: independent Nostr sync; optional agent/tool harness
../RoostrWebsite/
               canonical UI: one Rust app (app/, on NSH) for the Mac, the iPhone and,
               as wasm, roostr.space; paired-daemon and browser-replica backends
               (no mirrored UI source in this repository)
../RoostrIOS/  Swift host: GlonCore actor over the xcframework, SwiftUI shell
```

## API

All data APIs require `Authorization: Bearer …`. Local services read the
mode-0600 `GLON_DATA/api-token`; never give that service token to a webpage.
Browser UIs served from this machine (localhost/127.0.0.1, any port) pair
using a one-use five-minute key. The daemon prints it at startup and exposes it
to loopback UIs only. The hosted app origins (`https://roostr.space`,
`https://www.roostr.space`, `https://getroostr.fly.dev`) never read it: they
pair by proof of ownership. The harness hands out a one-use challenge bound to
the tab's Origin (`GET :7334/pair/challenge`), the tab signs it with the vault
owner key it already holds (a NIP-98-shaped kind 27235 event naming the
endpoint, POST, the challenge and the origin), and `POST :7334/pair/owner` checks
the signature, the pubkey (this computer's own identity), every tag and the
challenge before asking the daemon (`POST /api/local-auth/session`,
service-only) for the session. No other origin can hold a session. Either way
the result is an Origin-bound UI session that expires in 24 hours and persists
across daemon restarts; daemon and harness answer CORS preflights from those
origins with `Access-Control-Allow-Private-Network: true`. Public
`/api/pair/status` never returns a pairing key. Authenticated fetch streaming
carries SSE authorization; tokens are not URLs. Run `bun run pair` from
`harness/` to rotate the key without restarting the daemon or disconnecting
already-paired tabs.
UI sessions cannot export the native private key. An operator can explicitly run
`./glon-odin key-export` in a private terminal for recovery; do not log/share it.

```
GET  /api/objects            object summaries
GET  /api/objects/{id}       computed object state
GET  /api/relations          relation definitions
GET  /api/channels           channels (spaces) with pins + members
POST /api/query              {filters, sorts, textQuery, setId, type, limit, offset}
POST /api/mutate             {action, ...} — create (optionally with its body),
                             blocks_append, block_add/update/move/remove,
                             block_set_attrs, set_field, delete, channel_*
GET  /api/events             SSE: {"objectId"} per committed change; {"type":"live","origin","live","relay"?}
                             per live progress event (live_publish, never stored); {"type":"signal",
                             "origin","signal","space"?} per live-line signal (signal_publish, never stored)
```

## For external machines (bots outside Roostr)

A local agent that lives *outside* Roostr (a Discord bot, a CLI, a cron job)
works the same way a Roostr agent does: it manipulates objects and, if it wants
an agent to answer, configures one through properties. This is the contract.

### The object model

Everything is an object in a content-addressed Change-DAG, space-scoped.
Types: `note`, `task`, `person`, `agent`, `skill`, `capability`, `credential`,
`machine`, `system_prompt`, `channel` (a space). Objects carry typed
**properties**; the same properties you set in the UI are the ones you set
through the API.

What a computer needs to run an agent is three types
(`docs/skills-and-integrations.md`): a **Skill** per catalog key (what the
software is, and the instructions agents read), a **Capability** per catalog
key × computer (that software's status there, written only by that computer),
and a **Credential** per signed-in identity (including Google accounts).

Read and write against the daemon (auth: `Authorization: Bearer <GLON_DATA/api-token>`):

```bash
# Query objects
curl -X POST http://127.0.0.1:7333/api/query -H "Authorization: Bearer $TOK" \
  -d '{"type":"task","filters":[{"key":"channel","condition":"equal","value":"<spaceId>"}]}'

# Read one object (full state: fields, blocks, mailbox)
curl http://127.0.0.1:7333/api/objects/<objectId> -H "Authorization: Bearer $TOK"

# Write a property
curl -X POST http://127.0.0.1:7333/api/mutate -H "Authorization: Bearer $TOK" \
  -d '{"action":"set_field","object_id":"<objectId>","key":"status","value":{"stringValue":"In progress"}}'

# Create an object
curl -X POST http://127.0.0.1:7333/api/mutate -H "Authorization: Bearer $TOK" \
  -d '{"action":"create","name":"My task","type_key":"task","fields":{"channel":{"stringValue":"<spaceId>"}}}'

# Create an object with its whole body in ONE change (one relay event): each
# block has a caller-chosen id; `parent` (an earlier block's id) nests it as
# that block's last child, no parent appends it to the root. The tree comes
# from `parent` alone, so `childrenIds` stays empty.
curl -X POST http://127.0.0.1:7333/api/mutate -H "Authorization: Bearer $TOK" \
  -d '{"action":"create","id":"import-123","name":"Notes","type_key":"page",
       "fields":{"channel":{"stringValue":"<spaceId>"}},
       "blocks":[{"id":"t","childrenIds":[],"content":{"text":{"text":"Details","style":10}}},
                 {"id":"t.1","parent":"t","childrenIds":[],"content":{"text":{"text":"inside the toggle","style":0}}}]}'

# Append blocks (and set fields) on an existing object, also as one change.
# Blocks the object already holds are skipped ({added, skipped}); an append
# that is already fully applied commits nothing.
curl -X POST http://127.0.0.1:7333/api/mutate -H "Authorization: Bearer $TOK" \
  -d '{"action":"blocks_append","object_id":"import-123","fields":{"tag":{"valuesValue":{"items":[{"stringValue":"imported"}]}}},
       "blocks":[{"id":"p","childrenIds":[],"content":{"text":{"text":"more","style":0}}}]}'

# Watch changes (SSE, one {"objectId"} per commit)
curl http://127.0.0.1:7333/api/events -H "Authorization: Bearer $TOK"
```

Importers: `create` with `blocks` and `blocks_append` each commit one Change,
so an object costs one relay event instead of one per block. A Change must fit
one relay part (`WIRE_CHUNK_CHARS` of base64, ~29 KB encoded): a larger one is
refused with `change too large: …` and the caller splits the body - `create`
with the first blocks, then `blocks_append` the rest. With a caller-chosen
`id`, a repeated `create` answers `existed` and writes nothing, and
`created_at` (unix ms, not in the future) back-dates the object's createdAt to
the source's creation time.

### Configuring an agent through properties

An agent is a blank object you configure by setting its properties — the same
properties you'd click in the UI. There is no setup wizard and no `kind` field.

- **`served_by`** (text): the computer it runs on - that computer's `machine_id`
  (`GET :7334/machine` → `id`), not a link to its Computer object.
- **`prompt`** (link → `system_prompt` object): its standing prompt. Edit or
  point at a different prompt object.
- **`model`** (select): the model it runs on - required; nothing falls back
  (a blank Model is `run failed: No Model set…` on its Error). New agents start
  with `claude-sonnet-4-5`. The options
  are fixed in the engine (`BUNDLED_RELATIONS` in `core/mutate.odin`; every
  device re-applies them when it seeds a space): `claude-opus-5-6`,
  `claude-sonnet-4-5`, `kimi-k3`.
- **`skills`** (links → `skill` objects): the skills it uses - a property of
  the agent, not of the objects it works on. A skill is instructions the agent
  reads; a catalog skill (one with a `key`, like browserless or google) is also
  software, so the agent's computer must have it working or the agent holds.
- **`credentials`** (links → `credential` objects): the logins it may act with.

To make a working agent: create the object, set `served_by` to a machine_id and
`prompt` to a `system_prompt` object. The machine it names adopts it on sight.
An agent with no `served_by` runs nowhere; the engine writes `no machine serves
this agent: …` on its `error` property until one is set.

**Genesis.** The first turn of each conversation opens with the agent reading
itself, as tool calls kept in that transcript: `object_get` on its own object
(properties + body), `object_get` on the object it is working on (when that is
another object), and `discussion_read` on the conversation. Later turns carry
those reads instead of repeating them. Genesis runs again in a conversation
once one of the agent's important properties has changed - name, model,
prompt (the link or the prompt object's text), skills, credentials,
`served_by`, `repo_path` (`harness/src/genesis.ts`); other edits, like tags or
status, do not trigger it.

Which objects an agent works on is its **guest list** placement, not a setting
on the agent: put it in an object's `agent` property, or in a type's template's
`agent` property so every object created from that template starts with it.

To address an agent: `POST /api/mutate` `chat_post` with `@<AgentName>` in the
text on the object's `__discussion__` thread - or its id in `tags` (a list of
agent ids), which wakes it the same way without the name in the words. A mention
or a tag is the wake signal; nothing answers uninvited. The reply lands in the
same thread. `context` (a string, at most 4 KB) is what the message is about but
doesn't say - the agents read it beside the text, no chat shows it.

### Verifying an agent is working

On the machine's harness (`:7334`, same bearer token):

```bash
# This machine's id and host
curl http://127.0.0.1:7334/machine -H "Authorization: Bearer $TOK"

# Every agent on the roster and which are currently served here
curl http://127.0.0.1:7334/agents -H "Authorization: Bearer $TOK"
# → { roster: [ids], serving: [ids currently answering] }

# Live turn state: idle / working / error, with the surface and detail
curl http://127.0.0.1:7334/agent/status -H "Authorization: Bearer $TOK"
# → { agents: [{ id, name, icon, state, surface, detail, ts }] }
```

An agent is working when it is in `serving`, its state is `idle` or `working`
(not `error`), and a `chat_post` with its `@Name` on a configured object gets a
reply in `__discussion__`. An `error` state carries the reason (a missing
capability, a credential that is not connected). Skill requests that need a
human are under `GET /capability-requests`; a paired human approves them
(they never run on receipt).

### Credentials

A **Credential** (`credential` object) is one login, and it describes itself
entirely through properties - its page is an ordinary page, and nothing in
code decides how it signs in. The harness seeds these as ordinary properties
in every space (`harness/src/credential-seeds.ts`): Account, **Service** (a
stable key; bespoke code such as the Discord bot poller and the Anthropic/Kimi
model calls finds its credential by it), Login page (`login_url`), Signed-in
host + Signed-in cookie (`session_host`, `session_cookie`: the cookie that
proves a real sign-in), and one property per pasted key - any field named
`key_<name>` (`key_token` "Bot token", `key_api_key` "API key"...). A property
you add named "Key: App ID" (`key_app_id`) is a key too. Status, Error and
Served by are the built-in properties; the Status popover carries Check now,
and for a Google account Connect / Disconnect.

The presets (X, LinkedIn, Discord bot, Anthropic, Kimi, OpenAI, and any a
private extension adds) are
Credential **templates** seeded once per space; like system prompts, a seed
only upgrades a template nobody edited. Setting Service on a credential that
says nothing yet about signing in copies that service's template onto it
(including its empty key properties). A new browser login is a new credential
with Login page and the signed-in cookie filled in - no code.

Because the object syncs, an agent on any computer can use a credential it
lists in its `credentials` property - and **everyone in the credential's space
can read its keys and saved logins**. A browser sign-in is saved as ordinary
properties: one `cookie_<name>` per cookie (its value; shown masked like a key,
the editor reveals it) and `cookie_meta` (JSON: the computer the sign-in was
made on, and each cookie's domain, path, expiry and flags, so it can be
re-created exactly). A Google account carries `key_client_id`,
`key_client_secret` and `key_refresh_token` - what `gws auth export` prints.
Credentials made before keys were properties still carry `key_fields` and
`secret` for computers on the previous harness; a browser login stored as one
`session` JSON property is converted to `cookie_*` by the computer serving it.

**Browser sign-ins come from Roostr Ext.** The Roostr Ext Chrome extension
(`roostr-pass/`) brings them from the person's own Chrome. Its pass asks Roostr
for the watch list: every browser-login credential (a login page and signed-in
cookie; not Google) and whether it needs a fresh login - signed out or never
filled in, with no delivered login still waiting for its check. For each that
does, Roostr Ext sends that site's cookies once if Chrome is signed in to it -
never the same cookies twice, never another account's (X's `twid`) - and
otherwise badges its icon until the person signs in, whose cookie change sends
it. The status a failing run or check leaves is the request: a run that meets a
login wall writes `check_requested`, the serving computer's check writes Signed
out, Roostr Ext answers, and a run blocked by the login retries once it is
Connected again. The first computer to deliver wins: its login waits for the
serving computer's check (`cookie_meta.at` newer than `checked_at`).

**Which Roostr a pass asks** is the side panel's choice (`roostr-pass/pass.js`
`passMode`). By default, the person's host computer over the account's relay
(`roostr-pass/pass-remote.js`), so Chrome's own computer needs no Roostr: a
remote panel request `"pass"` (kind 25081, NIP-44 to the account itself, signed
with the key pasted in the side panel; `harness/src/remote.ts` `remotePanel`)
to the computer the side panel picked, else the first that answers `who`. That
computer's sync answers it with `passRequest` (`harness/src/pass.ts`) -
`{type: "watch"}` and `{type: "cookies", id, cookies}`, checked and answered as
the native host's two routes are, and nothing else. The login is saved there
and checked by the credential's Served by computer as usual; the popup's summary
names the computer ("via Mac Studio"). Once the person chose **Use Roostr on
this computer** (`useLocalRoostr`), the pass asks this computer's Roostr instead,
through `glon-odin` in Chrome's native-host mode (`src/pass_host.odin`; register
it once with `./glon-odin pass install <extension-id>`), which forwards to the
harness's service-only `GET /pass/watch` and `POST /pass/cookies`. Chrome reads
the native host's manifest from `<profile dir>/NativeMessagingHosts`.

`served_by` names the computer that looks after a credential: it keeps
`status` (`missing` | `connecting` | `active` | `needs_auth` | `broken`),
`auth`, `error` and `checked_at` true - at boot, on every change, and every 5
minutes - and the first time it meets cookies signed in on another computer it
opens the site with them in a throwaway headless Chrome (remembered by hash in
`~/.glon/session-checks.json`). A site that sends it to a login wall or clears
the session cookie leaves the credential Signed out with "<site> didn't accept
the login from <computer>" - the values stay, and Roostr Ext is asked again.
`/credentials/check` (try the cookies on the site now; a Google
account's refresh token is exchanged with Google) runs only on the serving
computer; another computer gets a 409 naming it. Any device can ask for the
same check without a harness of its own: it writes `check_requested` (epoch
ms) on the credential, and the serving computer's refresh (it runs on every
credential change) runs the check for a request newer than `checked_at` -
once per request - and stamps `checked_at`, the answer the app waits for. The
request stays on the credential.

A Google account's Connect (`POST /credentials/connect {id}` on :7334) runs
gws's sign-in on whichever of your computers the app is paired with and saves
the login onto the credential. `/credentials/disconnect`
stops a sign-in running on that computer and removes its local gws sign-in -
the login saved on the credential stays and keeps being used until the site
refuses it; clear its Cookie / key properties to remove it. Keys need no
computer: you type them into their key properties and the computer marks it
active.

Agents use browser credentials through `credential_fetch` (read a page) and
`credential_action` (act), which inject the cookies into a throwaway headless
Chrome on whichever computer runs the agent. A page that lands on a login wall
is reported as signed out; nothing is done there.

### Page covers and the OpenAI credential

Any page with the object header (not a chat object) can have a **cover**: a
banner above its icon and title. It is two ordinary properties the harness
seeds in every space you own (`harness/src/space-defaults.ts`, not
engine-bundled, so an older engine never retires them): `cover` ("Cover", a
link to the cover's File - an ordinary upload, `harness/src/files.ts`) and
`cover_y` ("Cover position", 0 = the image's top band shows … 1 = its bottom,
0.5 when unset). Remove the cover by clearing both.

Every space you own also gets an **"OpenAI" credential** (`openai-<space id>`,
service `openai`, one key `key_api_key` "API key", left empty - Roostr never
ships a key), served by the computer that seeded it, with the usual Status /
Error / Served by. A blank key reads `No key yet - paste "API key" to use it.`;
a key OpenAI refuses (on Check, or when a cover is generated) makes it
`broken` with `OpenAI refused the key: <OpenAI's message>` until the key
changes or a Check passes.

**Generated covers** travel on the page the way Run now does
(`harness/src/covers.ts`): any device writes `cover_request`
`{at, action, prompt}` and the computer serving the space's OpenAI credential
claims it (deletes it) and writes the session on `cover_generation`
`{at, action, status, machine, credential, prompt, prompts, tries, error,
needs_key}`, which the app's cover panel renders:

1. **Art director** - the Responses API, model `gpt-6-astra`, with the
   standing instruction `ART_DIRECTOR_INSTRUCTIONS` (`harness/src/openai.ts`)
   and only what the page shows: its title, type name, visible properties as
   `name: value` and the first 3000 characters of its text (`status` `writing`).
2. **Image** - `POST /v1/images/generations`, model `gpt-image-2.5-sunburst`,
   `quality: "high"`, `size: "3072x1024"` (3:1, the widest aspect the model
   takes, the largest size below its experimental range), `n: 1`, JPEG; the
   bytes become an ordinary File in the page's space (`painting` → `done`,
   appended to `tries`).

`action` is `generate` (steps 1 and 2; with a `prompt`, the person's own text
goes straight to step 2), `reroll` (step 2 again on the current prompt) or
`new_idea` (step 1 again, told every earlier prompt of the session so it
varies, then step 2). OpenAI's own message (bad key, quota, content refusal)
is the session's `error`; a blank or refused key also sets `needs_key`. The
app sets `cover` to the try the person picks, vanishes the others and removes
`cover_generation` when the panel closes; a session closed mid-paint keeps
nothing. Requests written while the serving computer was off are taken when it
starts. `OPENAI_BASE_URL` points the calls elsewhere (the tests' fake server).

### Private extensions

What only one deployment needs stays out of this repo: the harness imports
every `harness/private/<name>/index.ts` at boot (`harness/src/extensions.ts`,
the first import of `index.ts` and `sync.ts`). `harness/private/` is
gitignored - keep it as its own private checkout. Each `index.ts`
default-exports an `Extension`: catalog skills (`catalog`), agent kinds
(`kinds`), credential presets (`credentialSeeds`), and per service a session
renewer (`sessionRenewers`), a signed API for `roostr.credentials.api`
(`credentialApis`), and the code behind its credential actions
(`credentialActions`, run through `credential_action`). Without the folder the
harness builds, tests and runs on the public seeds alone, and a computer that
lacks an extension leaves the vault objects it seeded elsewhere (skills,
templates, capabilities, agents of its kinds) untouched. `spaces` (space ids)
keeps an extension's kinds and credential presets in those spaces only: no
other space gets them, and copies there that nobody edited are removed.

## Verified

- Native/WASM codec, replay, query, mutation and wire fixtures are in `core/` and
  `query_tests/`, with Rust runners in `RoostrWebsite/gpui/crates/roostr-engine/tests/`
  (`parity.rs`, `query.rs`, `abi.rs` through the native binding; `web.rs` loads the
  site's `engine.wasm` in a browser) and Swift runners under `RoostrIOS/Tests/`.
  `core/nip44_vectors.json` is the official NIP-44 vector set;
  `core/wire_fixtures.json` was produced by the TypeScript reference so the
  engine is held to the bytes already on the relays.
- `odin test core`, `odin test query_tests`, and `odin test src` exercise domain
  and local authorization contracts. The replica's tests
  (`RoostrWebsite/gpui/crates/roostr-replica/tests/`) cover shared-space
  authority, chunk bounds, the durable publish outbox and state sync;
  `roostr-engine/tests/abi.rs` covers ABI lifetime.

## Known deviations

- Replay serializes each block id once: trees with repeated child refs (legacy
  imports, diamonds) no longer emit the block per reference — chained duplicates
  used to expand 2^N and wedge boot. The website TS engine and the shared
  `core/replay_fixtures.json` corpus must be updated together when they resync.
- Native/browser date quickOption windows use the same UTC boundaries.
- SSE observes writes through the daemon. Do not run the legacy TypeScript
  bootstrap against a production data root; it recreates obsolete code objects.

## Sync (nostr)

Relays transport encrypted changes; local `.pb` files remain canonical.
`bun run sync` in `harness/` runs synchronization independently of agent work.
State sync (`docs/state-sync.md`): each object has a **base** (its state at an
epoch, addressable kind 31078) plus **live deltas** (kind 1078 tagged with the
base); devices fetch bases first and deltas by base tag, and never walk the
history from zero once bases exist (a vault with no base keeps the full
walk). A delta written on an older base is rebased by the daemon and
republished. Computers compact - fold live deltas into the next base and
delete the folded deltas from the relays - unless
`GLON_STATE_SYNC_COMPACT=0` (read by the daemon too: it then refuses to build
bases); `GLON_STATE_SYNC_SWEEP_PREMIGRATION=dry-run|1` counts or deletes
pre-migration history (the Roostr relay was swept on 2026-10-11).
Each computer records the ids of changes that left its working set (folded,
stale, rebased) in `GLON_DATA/folded/`, so imports never bring them back; the
older `GLON_DATA/archive/` of full change bytes is folded into it and deleted
at daemon start.
Permanent deletion uses the synced `__vanished__`
ledger plus acknowledged NIP-09 cleanup, not manual file removal.

Deleting a space vanishes everything in it, not a list: every replica treats
an object whose `channel` names a ledger entry as vanished (`core.object_vanished`),
so objects another computer created, or that arrive later, go too. The daemon
purges them on load, drops imports into the space, records their ids in the
ledger (so their relay copies are chased by id) and the core refuses any
mutation that writes into the space. Only the space's owner deletes it for
everyone: the sync publishes a kind-5 carrying the space stream tag
(`["h", blind(key, "space:"+id)]`), which RoostrRelay applies to the owner's
events and to every event consenting with `["owner", <owner>]` (all shared
seals carry it), and which members' replicas take as the space's deletion. A
member deleting a space only leaves it (`space_leave`: a `left:<id>` ledger
entry, purged on that identity's devices, never chased on relays).

Shared imports carry verified outer signer, source space and key version to the
native importer. Both engines check target scope and owner-only operations;
knowing one shared-space key is not authority over another space or its members.
A writer of the space creates, changes, snapshots and deletes any object in it -
agents, skills, programs and computers included - while the protected fields
(`members`, `served_by`, `machine_id`, … - `protected_field` in
`core/authority.odin`) and creating, deleting or restoring the space itself stay
the owner's. A refused import is logged by the sync with the store's reason.
Browser edits enter a durable outbox before publication, and logout refuses
unpublished work unless it is explicitly exported.

Serving (`docs/object-serving.md`): an agent runs on its own computer (its
`served_by`) on every object, except work on a computer or capability
object, which stays on that computer. Its model, model login (an `anthropic`
or `kimi` Credential), service logins and instructions are objects, so
re-pinning it moves nothing else. An object's own resolution (`core/serving.odin`:
its pin, else its first agent's pin, else a machine with its skills) only
places the object's repeats and inbox recovery. No heartbeats or leases.

Files are stored encrypted on Blossom (served by RoostrRelay on the relay's
origin) and peer-to-peer between computers. A `file` object names its
bytes by sha256 (`file_hash`, plus `file_size`, `file_mime`, and
`available_on`: the computers holding a copy) and, once uploaded, the
ciphertext (`blob_sha256`, `blob_key`, `blob_url`; 4 MiB AES-256-GCM frames,
`harness/src/blossom.ts`). Each harness keeps bytes in
`GLON_DATA/blobs/<sha256>` and serves `POST /files` / `GET /files/<hash>` on
its loopback port (paired auth). A harness missing the bytes asks a holder over
a WebRTC data channel (`harness/src/files.ts`, werift); the relay only carries
the introduction, as owner-signed, self-encrypted ephemeral events (kind 21078).
With no holder online it fetches the File's blob from Blossom. Received bytes
are verified against the hash; when neither works the device that asked shows
why (`GET /files/<hash>` answers 503 with the reason) - nothing is written to
the File, since another device may reach the holders fine. A computer holding
a File's bytes clears an `error` left on it (older builds wrote one), at start
and every ten minutes.
`GLON_BLOSSOM_BACKFILL=1` uploads existing files once. A computer whose
Computer object has **Keep every file** (`keep_all_files`, a checkbox the
harness seeds in every space with computers) fetches every File's bytes it
lacks - when a File appears or changes, on boot, and every ten minutes - one at
a time, and lets files whose holders are all offline wait (10 minutes, doubling
to 6 hours) instead of retrying them every pass (`harness/src/keep-files.ts`).

Live progress (an agent's thinking and tool steps while it answers a chat,
`core/live.odin`) travels as encrypted ephemeral Nostr kind 25078 events,
which relays pass on and never keep - and, phase 2, over direct lines: the
harness running the agent opens a WebRTC data channel (`roostr-live`,
`harness/src/rtc.ts`, node-datachannel, STUN only) to every app device that has
the app open. The relay only introduces them, with kind 25079 signals
(`core/signal.odin`: hello / offer / answer / ice / bye, encrypted and tagged
like the 25078s: self-encrypted for this account's devices, a shared space's
key and stream tag for its members, who only get that space's runs). A viewer
says hello every minute; the harness offers, reopens failed lines with backoff
and lets a viewer go after 5 minutes of silence. Each event still goes to the
local store (`live_publish`); its relay copy is sent only while some viewer
heard from in the last 3 minutes has no open line, or when no viewer is known
(`live_publish` with `"relay":false` keeps it off the relays), so the relays
remain the fallback. Receivers drop duplicates by run and seq. `bun run sync`
carries both kinds in either mode: record sync (GLON_RECORDS=1) sends and
subscribes them on its record relay connection through the same bridge as the
legacy loop (`EphemeralBridge` in `harness/src/nostrsync.ts`).

## Harness (`harness/`)

The holdfast agent harness, ported as a Bun sidecar that is a pure HTTP
client of the Odin server. Agents are `agent` objects. Direct human discussion
and local tool/compaction history remain under `__discussion__`; messages
between objects use their individual mailboxes, not a shared conversation.

```bash
cd harness && bun install
bun run src/index.ts setup --name Gracie          # create the agent object
bun run src/index.ts serve                        # SSE daemon: replies to chats
bun run sync                                     # independent notes transport
bun run src/index.ts ask <agentId> "message"      # one-shot turn
```

Credentials (Settings → Agent in the app, served by the harness on
:7334): "Sign in with Claude" runs the Authorization-Code+PKCE flow
against your Pro/Max plan (port of glon auth.ts — claude.ai authorize,
paste-back code, token exchange + auto-refresh into `~/.glon/auth.json`,
0600). Fallbacks: pasted API key → `ANTHROPIC_API_KEY` env → Claude Code
keychain token. Model `mock` runs the full loop offline for smoke tests.

Ported from glon's holdfast with the OMP lifts: view-only tool-output
pruning before compaction, usage-calibrated token estimator, touched-object
carryover across stacked summaries, and progressive-disclosure skills
(`skill` objects listed by description, bodies read on demand) plus
per-channel `instructions` objects. Memory is `pinned_fact`/`milestone`
objects with owner scoping, keyed upserts, supersession, and an opt-in
compaction-time extraction loop (`memory_extraction_enabled`); digest
injection via `memory_digest_enabled`.

### Object mailboxes

`AgentMessage` in `glon.proto` is the canonical message envelope: stable message
and exchange IDs, sender object/agent, explicit recipients, reply reference,
text, timestamp, and optional capability operation. The envelope is stored in
each participating object's Change-DAG. An exchange ID groups the UI; it is not
a separate authoritative conversation object.

The sender commits an outbox entry first. Delivery commits the same envelope
to each recipient's inbox before acknowledging that recipient on the sender.
Duplicate delivery is idempotent; pending delivery survives restart. Delivery
and processing are separate: "delivered" means in the inbox, not that a tool
ran. The object's serving harness claims processing; interrupted work is
reported as failed and requires explicit retry rather than silently replaying
side effects.

Group messages name every recipient. Replies fan out to the original audience;
private replies start a separate exchange. Replies do not automatically request
another response, avoiding agent reply loops. Existing exchanges migrate as
historical messages and never run again merely because they were imported.

Capability requests address the capability object of the relevant machine
(one catalog skill on that machine). `skill.install`, `skill.enable`,
`skill.disable`, `skill.uninstall` and `skill.check` use this message path,
from any space. Receiving or syncing a request never starts an installation:
a paired human approves it on that machine. Logins - service logins and Google
accounts - are Credential objects instead (see Credentials).

### Recurring objects

Recurring objects: the engine owns the rule (`repeat` field: `next`,
`fired_for`, …) and the harness is the clock. `serve` arms one timer for
the earliest unfired occurrence across the spaces this machine serves,
re-arming on every `repeat` or `served_by` commit. When it fires it
commits `occurrence_fire` (refused if another writer got there first), then
makes the occurrence's Run (`run` object, `harness/src/runs.ts`: the plan on
its page, the receipt in its properties) and runs one turn of the agent on
its guest list (`agent`, else `assignee`) answering the Run's chat - also
recorded on the object with `run_record`. An object with no agent on its
guest list gets an error, not a turn; a person's object still posts a
one-line reminder on its discussion.
Agents set and clear the rule with `object_set_repeat` / `object_clear_repeat`
(the Repeat cell's own actions) and finish an occurrence with
`occurrence_complete`; a recurring object is never `done`. Missed
occurrences (sleep, downtime) fire once on the next start. To keep it
running, install the service (`bun run service install`, see Run).

Agent writes land where a human sees them: `object_set_field` accepts only a
property that exists in the space, in that property's type, and replies with
the value as the Properties pane shows it; anything else is refused with
"nothing written", never reported as done.

Agents edit an object's body the way a person does: `object_get` returns the
body as addressable lines (block id, depth, the line as read, link cards by
their target's name), and `object_edit_block`, `object_check`,
`object_set_block_style`, `object_move_block`, `object_remove_blocks` and
`object_add_link` change one line each through the engine's block actions,
replying with the line as the human now reads it. They refuse conversation
messages, non-checkbox ticks and moves into a line's own nested lines.

New properties are made on purpose, never by accident: `object_add_property`
creates one visible in the space's Properties list (the app's key rule; an
existing property, under any spelling of its name or key, is reused instead).
`object_clear_field` empties a property (not the guest list, the repeat rule or
computed dates), and `object_set_type` retypes an object to one of the space's
types - never into or out of infrastructure (agents, computers, spaces,
properties, types, templates, queries, collections).

Two guards keep this true. Every agent's prompt carries a fixed
`<workspace-contract>` (harness `runner.ts`, not the editable prompt object):
claim only what a tool's reply shows, act on or report an `error:` reply, and
never imitate a missing tool with a made-up field or text. And
`harness/src/agent-parity.test.ts` reads every engine mutation action from
`core/mutate.odin` and fails unless each one has an agent tool or a stated
reason agents don't get one - today's stated gaps are tables and line
alignment/background.
