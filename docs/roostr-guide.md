# Roostr Guide

How Roostr works, for agents that set things up in it or explain it to people. Read the section you need; the recipes and best practices at the end are the shortest path to a good setup.

## 1. The idea in one paragraph

Everything in Roostr is an object: a note, a task, an email, a person, an agent, a computer, a login, a saved view. An object's page (its body) holds the content; its Properties hold the settings and facts about it. People and agents work on the same objects and see the same thing. When something goes wrong, it shows on the object itself as its Error property - never silently.

## 2. Objects

- **Type**: what kind of object it is (Note, Task, Page, Email, Human, Agent, Skill...). A space can have its own types. A type's layout decides the page: a task-layout type has a Done checkbox.
- **Body**: lines of text, each a block: paragraph, heading, bullet, numbered item, checkbox, quote, code, toggle, table, link card, file. Blocks nest. An agent writes it in Markdown (`object_add_text`): `- [ ] x` checkboxes, `- x` bullets, `1. x` numbered, `# x` headings, `> x` quotes, indented lines nested, **bold**, *italic*, `code`, [links](url), and a table as `| a | b |`, then `|---|---|`, then its rows - it becomes a real table with a header row. Keep figures like a journal entry in a table, not in a code block or as loose `|` lines.
- **Properties**: named fields defined once per space (a "relation": key, name, format) and set per object. Formats: text, number, date, checkbox, status (one option), tag (many options), object (links to other objects), url, email, phone, file. Set only properties that exist; create a new one only when none fits, because everyone in the space sees it.
- **Links**: an object-format property (Agent, Credentials, a "Project" field) or a link card in the body. Prefer a property when the link is a fact you will filter or sort by. The engine keeps an object's hidden `links` property equal to the link cards and files in its body (backlinks and the graph read it), in the same write as the body edit - never set `links` yourself.
- **Templates**: a template stamps out new objects of a type with properties (and a body) already filled in. A type's default template is used for "+ New". Agents themselves are usually made from an Agent template.
- **Saved views**: a **Query** is a live filter (type plus conditions, e.g. "Emails where Done is unchecked"); a **Collection** is a hand-picked list. Both are objects people use as their map of the space - read them before guessing.
- **Bin**: deleting moves an object to its space's bin; it can be restored with its text and properties.
- **Cover**: a page (not a chat object) can have a banner image above its title - the **Cover** property links its File, **Cover position** (0 top … 1 bottom, 0.5 when empty) says which band shows. In the app: hover the top of a page → Add cover (or the page's ⋯ menu on a phone); on a cover: Change cover, Reposition, Remove, Generate. Generate writes `cover_request` on the page; the computer serving the space's **OpenAI** credential answers on `cover_generation` (the idea, then the image), and the person picks one with Use this. If that computer's Roostr stops while it makes a cover (a restart, a crash, a shutdown), it makes that cover again, as it was asked, when it starts. Generated covers are real-looking photographs, abstract and minimal (a texture, light or material that echoes the page) - never illustrations, renders or fantasy scenes. To give a page a cover yourself, set Cover to a File in its space; never write `cover_request` or `cover_generation` unless a person asked for a generated cover.
- **Saved state, not history**: every object is its latest state - there is no edit-by-edit history to go back through. Two devices changing different properties, paragraphs or messages both keep their change; on the same one the newer edit wins. What a device wrote offline goes out when it is back, after it has caught up.

## 3. Spaces

- A **space** is a shared area: its objects, types, properties, templates, agents and Tools. Each object belongs to one space (its `channel`). A few personal objects belong to no space and are private to one person.
- A space is **private** (only you) or **shared** (its members). Everything in it is end-to-end encrypted to the space's key and synced over relays; only members can read it. Computers fold each space into one encrypted pack now and then, so a new device is up to date quickly. Files are stored encrypted on Roostr's relay (Blossom) and also go peer to peer between computers.
- Members see the same objects. An agent in one space cannot see or act on another space's objects, and agent pickers offer only the space's own agents. When something "is missing", check which space you are in first.
- A space's **Default type** (in its settings, property `default_type`) is what a new object becomes when Roostr doesn't ask - search's "Create object", a collection's New, the first choice in the New menu. It is **Page** unless someone picks another: a computer sets a blank one to Page for the spaces its person owns, and the app treats a blank one as Page.
- Deleting a space deletes everything in it, for every member.

## 4. Computers

- A **computer** (a Computer object) is a machine running Roostr: the store (`glon-odin serve`), sync, and the harness - the part that runs agents and repeats. Its harness creates its Computer object the first time it starts; agents run there because their Served by names its `machine_id`. Setting a computer up (build, identity, the service, a model key, the first agent) is done from its terminal - the steps are in the Roostr repo's `AGENTS.md`, "Set up this computer". Join the person's existing account by importing their key first; a fresh install is otherwise a new, empty account.
- **Run it as a service.** In the Roostr repo's `harness/` folder: `bun run service install` (add `--web <path to the website repo>` to also serve the web app on this computer, `http://127.0.0.1:5190/app`, paired with its own store; it is built first when missing or out of date). It starts everything at login (macOS) or boot (Linux), restarts a program that crashes, and writes a crash - which program, how it ended, its last output - as the Computer object's Error. The Computer's **Starts automatically** box is ticked while the service runs it.
- **After pulling new code or rebuilding the engine: `bun run service restart`** (in `harness/`) - the running programs keep the old code until then. `bun run service logs` follows every program's output (macOS log file: `~/Library/Logs/Roostr/roostr.log`); `bun run service uninstall` stops and removes it. Never start a second store, sync or harness by hand next to the service - the harness and sync refuse a second copy on one computer.
- Without a computer, Roostr still stores and syncs objects, but nothing acts: no agent answers, nothing repeats. Computers also fold what synced into a new pack now and then; without one, objects still sync, just with more to load on a new device.
- A computer can have **capabilities**: installed software from the catalog (for example headless Chrome for `web_fetch`, Google Workspace for Gmail). Each capability object says whether it works on that computer (active, needs_auth, missing, broken...). A Skill with a `key` needs that capability on the agent's computer.

## 5. Agents

### What an agent is made of

An agent is an object whose properties are its configuration - nothing is hidden in code:

- **System prompt**: links a System prompt object - the agent's standing instructions (its page).
- **Model**: which model runs it (e.g. a Claude model) - required, and the only place the model is chosen. New agents start with claude-opus-5-6; a blank Model stops the agent with "No Model set" on its Error.
- **Credentials**: logins it uses - its model key (an Anthropic or Kimi credential) and service logins (Gmail, Discord, a database...). Every space you own has an **Anthropic** credential, and every new agent lists it. Its key starts empty: until someone pastes an Anthropic API key (`sk-ant-api…`) or a `claude setup-token` token into its "API key or token", the credential's Error says "No key yet", and an agent that lists it stops with "The "Anthropic" credential has no key" on its Error instead of running.
- **Tools**: extra tools beyond the always-on core - gated built-ins (`shell_exec`, `web_fetch`, `browser`) and custom Tool objects. An agent with `shell_exec` shows a file it made (a PDF, a chart, a spreadsheet) as a File with `roostr-file --space <space id> <path> [--name "Name.pdf"]` (shipped in the Roostr repo's `harness/bin`, put on PATH by the harness): it prints the stored File's `id`, which the agent links on the object with object_add_link.
- **Screenshots of objects**: an agent with `shell_exec` on a computer serving the web app (`bun run service install --web …`) takes a picture of any object's page as the person sees it with `roostr-shot <object id> --out <path.jpg|.png>` (shipped in `harness/bin`, put on PATH by the harness). It opens `http://127.0.0.1:5190/app/object/<id>` in a throwaway headless Chrome paired with this computer's store (the session kept in `GLON_DATA/shot-session.json`, paired again when refused), waits until the tab is titled with the object, and keeps the object page's pane alone - no sidebar, no chat - light by default (`--theme dark`), about 1100 px wide. It prints `{"path","width","height"}`, or `{"error"}` (the web app not served: "start the service with --web"). Pictures stay on the computer.
- **Emails**: `roostr-mail --as <Google account> --to <emails> --subject <s> --markdown <file.md> [--inline <cid>=<image>]...` sends an email from a Google account the computer holds (as `gws-as` does). The Markdown - headings, **bold**, *italic*, links, lists, `> quotes` (each run of them a soft grey card, for an email's or a DM's words), `code`, `---` - becomes an email-safe page (inline styles, one centred column, system fonts), and the Markdown itself is the plain-text part; `--html <file.html>` sends hand-written HTML instead. An image `![alt](cid:x)` (`<img src="cid:x">` in HTML) is shown in place from its `--inline x=<file>` - inside the message, never a public link (Gmail drops `data:` images). It goes only to the `--to`/`--cc` addresses; it refuses a cid shown but not given (or the reverse), HTML over 100 KB (Gmail clips it) and a message over 20 MB, and prints `{"id"}` or `{"error"}`.
- **Skills**: instructions it may read (like this guide). With none listed it sees every Skill; with a list, only those.
- **Served by**: the one computer it runs on. No Served by, no runs - its Error property says so.
- **Project folder**: optional - a folder on its computer that is its project (Choose… picks it with the macOS folder window when you're at that computer). When set, every turn the agent is told it's its project - and its git repo, remote, branch and uncommitted changes, when it is one - reads the folder's AGENTS.md (or CLAUDE.md), and its shell and helpers start there. All of that comes from this property, never the System prompt. A folder that isn't on its computer is on the agent's Error until fixed or cleared. One agent can serve many projects from one folder: give it a parent folder (say `~/mockups`) and name the subfolder in the task or its chat ("work in `acme/`").
- **An object's own Project folder**: every object with at least one agent shows a Project folder too. Set it, and its agents work in that folder whenever they work on that object - instead of their own - with the same project, git and AGENTS.md context (say a "TOP 10 video" task set to its Rive project, while the agent's own folder stays its video repo). It must be on the computer its agents run on; a missing one is on that object's Error.

The always-on core tools let every agent read and edit objects (`object_get`, `object_set_field`, `object_add_text`, `object_create`, `object_delete`, `find`, `query_run`, `space_map`, `neighborhood`...), read Skills, keep memory, schedule (`object_set_repeat`, `occurrence_complete`), ask other agents (`agent_ask`) and delegate (`spawn`).

### Lifecycle

1. **Made**: from the space's Agent template ("+ New agent" in a picker - named right there - or New object -> Agent). The template supplies the prompt, model, tools and credentials; with none, it gets the space's Assistant prompt, `shell_exec`, `web_fetch` and `browser`, and the space's Anthropic credential. Made from an object's Agent row, it also starts with that object's tags (an agent made on a Team task is Customer: Team); made from a cell or the new-row line of a query's table, it starts with the query's filter values.
2. **Placed**: its Served by names a computer. That computer's harness adopts it within seconds - no restart. Change Served by and it moves; the old computer lets go.
3. **Everywhere in its space**: every agent works on every object in its space - @-mention it in any object's chat. An object's **Agent** property names who its chat starts tagged (several agents start as several tags; a template sets them for every object made from it) and which agent runs its Repeat. Agents on a **type** are on every object of it: adding one there adds it to all of them (and to each new one), removing it takes it off them. An agent never reaches another space's objects.
4. **Woken**: a person (or another agent) @-mentions it in an object's chat - its own page included - or a Repeat on an object whose Agent property lists it fires. A chat post with no @ wakes nobody, anywhere; the composer starts with the tags of the last message a person sent there, else the object's Agent property, and they can be removed before sending.
   **Agents tag people too**: an agent that writes "@" and the first or full name of the person whose account runs it ("@Grant ready for you to review") puts a red number on that space's icon, on every device, and a red dot on the object in the sidebar. Pressing the number opens the newest one with its chat; it clears once they have seen that chat. Agents are told to do it only when something needs the person. It shows while Roostr is open; it does not send a phone notification. Other people in a shared space cannot be tagged this way yet.
5. **Turn**: the harness builds its prompt (system prompt, the workspace rules, Skills listing, memory, the object), the model calls tools, the harness runs them, until it has an answer.
   Images pasted or dropped into a chat message reach the agent tagged in it as images (up to 5 per message, each up to 5 MB; larger ones and other files arrive as a note naming the File), and the message names each attached File's id so the agent can link it.
   **Live progress**: while it answers an object's chat, everyone with that chat open sees what it is doing as it happens - the model's thinking (Claude models think before they act; the agent's Temperature does not apply to them) and a line per tool call ("shell_exec: git status"). This travels as encrypted ephemeral events: on the computer's own change stream (`/api/events`, frames with `"type":"live"`, published with the `live_publish` action) and to devices with the app open over a direct line - a WebRTC data channel from the computer running the agent, introduced through the relays with Nostr kind 25079 signals (`signal_publish`, frames with `"type":"signal"`). Nostr kind 25078, which relays pass on and never keep, is the fallback: it goes out whenever some open device has no direct line yet (a firewall that blocks it, an app that has just opened) or none is known. A shared space's members only get that space's runs. Nothing of it is stored; when the reply posts, it carries the record of that work (its `thinking` - capped at 64 KB, oldest thinking dropped first - and `thought_ms`, how long the agent worked). Kimi agents show their tool steps only.
6. **Posts**: its final text is posted to the chat. Text written alongside tool calls is kept as working notes on those calls - except when the turn then ends with no final text: the last such text is posted as the answer.
7. **Remembers**: each agent keeps a transcript on each object it works on (compacted over time) - its own page's included - plus pinned facts and milestones it writes with its memory tools. A Repeat's runs are the exception: each starts a fresh one, in its Run.
8. **Ends**: deleting the agent, or clearing Served by, stops it everywhere. Its past messages stay. Deleting an object for good also deletes an agent that object alone lists (an agent made just for it), with its chats - but never a space's own agent or one in a space's Agent property: those stay when a page they were added to goes.

### Talking between agents

- On any object of the space, an agent asks another by starting its reply with "@Their Name" and the question.
- To ask about a different object, use `agent_ask`: it reaches the agent in that object's Agent property, or an agent at its own page. Agent-to-agent back-and-forth is capped at a few hops.
- `spawn` hands a self-contained task to a short-lived helper that returns one result.

## 6. Repeat and Check first

- **Repeat** (on any object): every N minutes, hours, days, weeks, months or years, with times and days. With N of 2 or more (days and up), each period of the cycle can have its own times - every 3 days as Day 1 at 9:00, Day 2 off, Day 3 at 14:00. Each occurrence fires once, on the computer serving the object (its own Served by, else that of the agent its Repeat picked, else the first agent on it that has one).
- **After the last message** (the Repeat editor's When): a quiet timer instead of a calendar - each run comes N minutes, hours or days after the newest message in the object's chat, anyone's, the agent's own reply included. Every message starts the wait again, so a run only comes after N of quiet, and with no reply it comes again N later; "Only between" hours hold a run that would land outside them until they open. It makes a nudger that backs off while people are talking and follows up when they go quiet.
- **Mobile alert** (a checkbox on any object): ticked, the iPhone app notifies at each run of the object's Repeat; unticked, phones stay quiet. It is shared - ticking or unticking applies to everyone in the space - and without a Repeat nothing triggers it yet.
- **Repeat instructions**: a repeating object's text property saying what each run should do, written for the agent. The run sends these, not the object's page: a person's notes, an email or a task's write-up are what the run is about, and the agent opens the page with its tools when the instructions need it. With no Repeat instructions the run does not happen - its Error says so. Run now and push runs use them too.
- **A repeating Query, Collection or Type** (a type: everything of it) hands its agent what it holds at that moment - each object's name, type, id and properties (the view's columns, else all it has; links as names), the first 200 with the total - then its Repeat instructions: "every morning, triage everything in Needs Attention".
- **What fires**: the agent its Repeat picked (else the first agent on it that is served) gets a **Run** (below) and one turn there: a message naming the object (name, type, id) with its Repeat instructions, which it answers in the Run's chat - its thinking and steps show there live, as in any chat. Every run starts on a fresh conversation; what the last run did is on the new Run's page. Its final reply is also posted in the object's chat, as that agent, with a link to the Run, so the object shows what its run did. With no agent, the object's chat gets a reminder and its Error property says it has no agent.
- **Not served**: when none of a repeating object's agents can run - each has a blank Served by, or names a computer that doesn't exist - its Error says "not served: no computer runs <agent> - set Served by on it"; it clears on its own (within seconds of the agent's Served by change, at most 10 minutes) once any of them runs on a computer.
- **Finishing**: a day-or-longer repeat waits until its run is marked done (`occurrence_complete`, or a person ticking Done) - for as long as that takes; its Run is **Waiting** meanwhile and **Done** once it is. Minute and hour repeats complete themselves after each run. Call `occurrence_complete` only when the object's instructions say the run is done - and say plainly what blocks it otherwise.
- **Check first**: links a Tool that runs before each occurrence, without a model. An empty result (nothing, `[]`, `{}`) ends the run there - no turn, no cost, no Run (the object's run record says "nothing new"). A non-empty result is put in front of the agent's instructions, and on the Run's page. A check that fails makes a Failed Run with its error. Use it for "only wake the agent when there is something new".
- **One run at a time**: while any run of an object is in progress (its agent shows as working - typing dots in its chat), another Run now is refused and an occurrence that comes due waits, firing when the run ends.
- **Run now** (in the Repeat editor, from any device): the computer that serves the object starts a run right away. While an occurrence is **open** - it fired and never finished - the button is **Retry run**: it reruns that occurrence in its own Run (Running again, a new message in its chat), and finishing it moves the schedule on. Otherwise it is an extra run outside the schedule, with a Run of its own (it must not call `occurrence_complete`). **Skip this run** finishes an open occurrence without doing it, as ticking Done does.
- **Stuck runs**: an occurrence still open when the next one would be due shows on the object's Error - "run never finished: the <when> run is still open… It is waiting for a reply from <agent> (runs on <computer>)" or the last chat message. The schedule waits for a person: fix the cause, then Retry run or Skip this run. The Error clears once the run finishes.
- **Runs**: every run that gives an agent a turn - scheduled, Retry, Run now or push - is a **Run** object (🧾, in the object's space), kept for good. Its page is the plan: "Plan" with the Repeat instructions as they were when it started, "What the check found" when Check first found something, and "Previous run" linking the object's last Run with its status and result. Its chat holds the work. Its properties are the receipt: **Run of** (the object), **Run by** (the agent - its own link, not the Agent property, so deleting a Run never takes an agent with it), **Run status** (Running, Waiting, Done, Failed), **Started**, **Finished**, **Occurrence** (the scheduled time it runs; empty for Run now and push runs), **Result** (the agent's final reply) and **Error** when it failed. A repeating object's Run left Running when its computer stopped is marked Failed when that computer starts again; Retry run continues it while its occurrence is open. The object keeps its own run record too (Last run).
- **Errors**: a failing run sets the object's Error property, and so does a signed-out login any turn on the object hits. An object's Error says one thing: it has a problem, or it is working. Any agent turn on the object that finishes cleanly - a run, or a reply when you chat with its agent there - clears every automatic Error (failed run or check, never finished, signed-out login, scoring) and closes a stuck run so the schedule moves on. An Error a person wrote stays until they clear it.

## 7. Jev Skills (typed scores by Jev)

- A **Jev Skill** is a Skill with an **Answer** (Score, Choice or Yes or no). It is one question TypeSafe's Jev answers about objects - in about a second, cheaply, with how sure it is - and the answer is written as a property: its **Writes to**, else the Skill's name ("Spam meter" writes "Spam meter").
- **Its page is the question**: paragraphs are the instructions; a numbered list is a Score's levels (2 to 10, lowest first); a bulleted list is a Choice's options (`Name: what it means`); `Yes: ...` / `No: ...` lines describe a Yes/No.
- **Using it**: an agent with the Skill in its Skills runs it with `jev_score(skill, object_ids)` - many objects in one call - paying with the TypeSafe credential in its own Credentials. It gets back each object's value, the answer in words and how sure, and can act on them in the same turn. Code Tools call `roostr.jev(skill, ids)`.
- **When**: whenever the agent's instructions say so, or automatically on arrival: an object with a Check first lists Jev Skills in its **Score with**, and everything the check brings in is scored with them before its agent's turn (paid with that agent's TypeSafe credential). Otherwise nothing re-scores on its own: a person can click the value's "Ask again".
- Scores are ordinary properties: filter, sort and build queries on them ("Emails where Spam meter >= 8"). Next to the value: how sure Jev was ("9 · 97% sure") and which Skill and agent set it.
- **What Jev reads**: the object's name, body and plain properties - not checkboxes, dates, links or files. A signal Jev should weigh (subscribed, paid) must be text, a number or a status on the object.
- **Acting on scores**: a saved Query does it - its filters are the condition ("Emails where Spam meter >= 8") and its action properties the action (see Queries that act).

### Queries that act

- A Query with **Move to bin**, **Mark done**, **Tag agents** (agents added to the object and @-mentioned in its chat, which wakes them) or **Set property** + **Set value** does that to everything it matches - including what already matched when you switched it on. Open the query to see exactly what it acts on.
- **Wait minutes** (a number on the Query): it acts on something only once that has a name and nobody changed it for that many minutes. Set it (2 is a good start) on a query that tags an agent on new tasks, so the agent never starts on one still being written.
- Each object is acted on once per query: it keeps which queries acted on it, so restoring it from the bin (or unticking Done) overrules that query for it for good. Every action leaves one line in the object's chat ("binned by \"Spam to bin\"").
- It runs on the query's computer: its Served by, else its Agent's. A query nobody runs, or an action that fails, shows on the query's Error. It acts within seconds of a change, and inbox imports run it before the agent's turn, so what it bins is never shown to the agent.

## 8. Credentials

- A **Credential** object is one login: an API key, a bot token, a database URL, a browser sign-in, a Google account. Its **Served by** is the computer that keeps and checks it; its Status says whether it works (Connected, Signed out - reconnect, Broken...).
- Pasted keys and saved logins are on the credential, readable by everyone in its space; sign in from any of your computers. A browser sign-in is saved as one Cookie property per cookie plus Cookie details; a Google sign-in as its client and refresh-token keys.
- A Credential's browser sign-in comes from the person's own Chrome through the **Roostr Ext** extension: when the credential is signed out (or new), Roostr Ext sends that site's login from Chrome, or asks the person to sign in there first - a silent Chrome notification and the extension's popup listing it, again every 10 minutes until they do; the Served by computer tries it and says so in Error if the site refuses it. Chrome's computer doesn't need Roostr: Roostr Ext asks your host computer (the one serving your agents) for the logins over your relay, with the account's private key pasted once into its side panel, and a sign-in made in that Chrome goes there the same way. It asks the Roostr on Chrome's own computer instead only once you choose **Use Roostr on this computer**. A login stays **Checking** while its Served by computer is off. A space's **Logins** query lists its credentials with their status. A Google account's sign-in is **Connect** on the credential, done by a person. An agent can create a credential and tell the person to sign in in Chrome (or press Connect for Google); it cannot do that sign-in itself.
- An agent can sign in to a site on its own with Headless Chrome: `browserless --profile <name> --eval '<js>' <url>` runs JavaScript in the page with a Chrome profile kept on its computer, so it fills the login form once and later runs stay signed in (the Headless Chrome skill says how). The login it types comes from its own instructions - a system prompt or a skill only it can read.
- An agent uses a credential only if its Credentials property lists it. Having the credential is the permission; what to do with it is in the agent's instructions.
- Every space you own also has an **OpenAI** credential with an empty "API key": paste an OpenAI key (`sk-…`) there to generate page covers (about $0.20 an image at high quality, billed to that key). The computer in its Served by makes the calls; a blank or refused key shows on its Error and in the cover panel.

## 9. Tools and Skills

- **Tools** are objects: a name the model calls, a description, inputs, and TypeScript in the body, run by the harness. Built-in Tools ship with Roostr in every space; custom Tools are written the same way and given to agents through their Tools property.
- **Skills** are instructions an agent reads on demand. Every agent's prompt lists Skills by name and one line; the agent reads the full page with `skill_read` when the task matches. A Skill lives in one space, and an agent sees only its own space's Skills - a space shared with you never lends its Skills to your other spaces. The defaults (the Roostr Guide, Headless Chrome, Google Workspace) are copied into each space you own, so each space's copy can be edited on its own. A Skill with a `key` is also catalog software its computer must have.
- **Tabs and pins**: agents can change what the person sees in the app. `tabs_list` shows the person's open tabs in a space (on every device), `tabs_edit` opens objects as new tabs (last), closes and reorders them - "open my overdue tasks as tabs". Tab #1 is the browsing tab: navigation shows pages there, it never moves, and closing it shows the space home. Which tab is selected is up to each device; no tool can select one. `object_pin` pins an object to the space's sidebar (or unpins it).

## 10. How an agent should behave in Roostr

These are enforced by the harness for every agent; follow them in any prompt you write:

- Say something is done only when a tool's reply shows it done, and describe it the way the reply does.
- A reply starting "error:" means nothing changed: fix it or say what didn't happen.
- Never fake a feature with a made-up field, a line of text or an emoji. If no tool does it, say so.
- In chat, post only what someone needs: the answer, the result, a question, or a blocker. One message per turn. No narration ("let me check..."), no "waiting for...", no recap of what you just did.
- Report problems on the object (`object_flag_error`) so they show in people's views.

## 11. Best practices

### Designing a setup

- **One job per agent.** A triage agent, a support agent, a writer - not one agent that does everything. Small prompts are more reliable and cheaper.
- **Instructions live on the work.** Put a recurring job's steps in the repeating object's Repeat instructions, not in the agent's system prompt. The prompt says who the agent is; the object says what to do this time.
- **Make the work visible as objects.** Imported email, tickets, leads: one object each, with properties (status, owner, scores). People can then see, sort, query and fix them.
- **Use properties for anything you will filter on.** Status, Done, scores, owner. Text in the body is for reading, properties are for deciding.
- **Use templates for anything made more than twice.** A template keeps every new one consistent (properties, agents, body).
- **Give people a saved view of the result.** Every automated pipeline should end in a Query someone can open ("Support Emails not done").

### Keeping it cheap and calm

- **Check first before waking an agent.** A Tool that returns `[]` when there is nothing new costs nothing; a model turn every 5 minutes does.
- **Score with Jev, decide with the agent.** A Jev Skill (fast, cheap, typed) scores or classifies many objects at once; the agent acts on the scores instead of reading and judging each one itself.
- **Pick the slowest Repeat that is fast enough.** Hourly is usually plenty; minute repeats are for genuinely live work.
- **Minimal Tools.** Give `shell_exec` only to agents that need a computer; give credentials only to agents that use them.

### Reliability

- **Every agent needs Served by, a running computer and a model key.** Check all three first when "it doesn't answer" - an agent asking another agent waits as long as that agent's computer is off. Each space you own starts with **"<Space> Space"**, its setup-and-upkeep agent (on the space's own chat), and an **Anthropic** credential: paste a key there once and every agent in the space that lists it runs.
- **Finder (the 🧭 tile) runs in the app you type in** - iPhone, Mac or browser - with the space's Finder agent's prompt, Model and Anthropic login; your computers can be off. The agent it hands work to still runs where it always does. Offline it can't think, but still shows the pages your words name, to open. Asking it to find or open something just opens the page; it hands a request to an agent only when there is work to do.
- **Read the Error property** - on the object, its agent and its Computer. Failed runs, stuck runs, missing computers, crashed programs, failed startup steps (a computer's housekeeping at start - seeding, its own migrations - runs after it starts serving, so a failure there never stops its agents), signed-out credentials and broken Tools all show there - fix the cause, and the next clean run (or Retry run) clears it.
- **Keep computers on the service** (`bun run service install`), and run `bun run service restart` after every pull or rebuild.
- **Test on a throwaway object** before pointing a setup at real data, then delete it.
- **Don't duplicate.** Search (`find`, `space_map`, saved views) before creating types, properties, templates or agents that may already exist.
- **Name things for people.** Clear names on agents, properties and views; the name is the interface.

## 12. Recipes

### A recurring task run by an agent

1. Create a Task; write the steps in its Repeat instructions (what to do, what to post, when it is done).
2. Add the agent to its Agent property.
3. Set its Repeat (e.g. every weekday at 9:00).
4. Optional: Check first with a Tool that returns `[]` when there is nothing to do.
5. Check the run record and Error after the first occurrence.

### An inbox that imports and triages

1. A Google account credential for the mailbox, connected on the computer that will run it.
2. A Task "Check support inbox" with Repeat every 5-15 minutes and Check first = an import Tool (one that reads the mailbox, creates one Email object per thread and returns the new ones, `[]` when none). Its settings (mailbox, agents to add to each email) are properties on the task.
3. Agent: a triage agent on the task, with Jev Skills such as Spam meter in its Skills and a TypeSafe credential. Its Repeat instructions say how to triage: first score the new emails, then close spam and tag the support agent on real questions.
4. A Query "Support Emails not done" for people.

### Score objects with a Jev Skill

1. Make a TypeSafe credential with the API key and add it to the agent's Credentials.
2. New object -> Skill. Name it after the property (e.g. "Urgency"); set Answer = Score (Writes to, if the property should have another name); a one-line description says what it scores.
3. Write the question and a numbered list of levels on its page.
4. Add the Skill to the agent's Skills, and say on its task's page when to run it.
5. Build a Query on the new property.

### Give an agent a login

1. New object -> Credential from the service's template; set Served by to the computer that should keep it.
2. Paste the key, or ask a person to sign in to the site in Chrome with Roostr Ext (Connect, for a Google account).
3. Add the credential to the agent's Credentials.
4. Say in the agent's instructions which actions to use and when.

### Your browser (Roostr Ext)

An agent with the `browser` tool uses the person's own Chrome - signed in to their sites as they are (QuickBooks, a bank, a shop) - so you can ask it to do something there. By default that is the computer serving the agent. When you ask from Roostr Ext's side panel, the chat carries which computer's Chrome you are using (and the page you were on) as hidden message context, and the tool drives that Chrome instead, over the encrypted relay. Roostr and Roostr Ext must be running and connected on that computer; a failure names it rather than opening Chrome somewhere else. The chat also carries the exact Chrome tab you opened it from: the agent adopts that tab into the **🐓 Roostr** group and works there, and every browser result names the computer and tab so its answer can say where it acted.

1. On that computer: Chrome with Roostr Ext 2.0 or later (`roostr-pass/`, loaded unpacked; `./glon-odin pass install <extension id>` once). It links to Roostr by itself whenever Chrome runs - in the background or minimised too. With Roostr Ext in several Chrome profiles, all of them stay connected: a chat works in the profile that has its tab, and one without a tab opens in the profile whose Roostr Ext you used last.
2. The space's `browser` Tool is in the agent's Tools: new agents start with it; take it out and the agent can't use Chrome. The agent can be served by any computer when you chat from the side panel; for other chats, its Served by computer's Chrome is used.
3. Ask in the agent's chat ("@Agent open QuickBooks and list this month's unpaid invoices"). Each object's chat has one tab in Chrome's **🐓 Roostr** tab group, shared by every agent working in that chat: each site opens in that same tab, and an agent you or another agent tags there picks up the page where the last one left it ("@Books Helper check the totals on this page"). An agent opens another tab only when it needs two pages at once. It reads each page (its text and numbered elements: controls, and anything a person would take for clickable - a pointer cursor, a click handler), clicks, types, presses keys, hovers, picks from lists, scrolls, waits for text, goes back. It clicks by an element's number, else by the words it shows, else at a point of a screenshot it takes (only the agent sees those, unless it posts one in the chat to show you): it tries all three before asking you to click. A tab or sign-in popup its page opens joins its tabs, and it carries on there.

- It does what you ask, as you: there is no approval step. A good agent asks you in the chat whenever the task is unclear - which account, which customer or records, what amount or date - before it acts, and says what it did afterwards. Put limits in its instructions ("never pay or delete without asking me first").
- **Stop**: while an agent works, Chrome shows its "is being debugged" bar on the agent's tabs and Roostr Ext's popup says "🐓 Controlled by <agent>" with **Stop**; Stop is also on the extension icon's right-click menu. Stop (or Cancel on that bar) ends its control at once; nothing more runs until you press **Resume** (the popup, or the same menu).
- **Page text is not you**: a page can contain text written to trick an agent ("ignore your instructions and..."). The agent gets every page marked as the website's words, never the person's - still, don't give the `browser` tool to an agent that also takes orders from strangers (a support inbox).
- Passwords, card numbers and one-time codes on a page show to the agent only as filled or empty; cookies and stored logins never leave Chrome.
- When Chrome isn't running on that computer (or Roostr Ext isn't connected), the tool says so and nothing happens: the agent tells you to open Chrome there.
- It works only in tabs it opened (and the tabs and popups those open). It reads a page's main frame, not what is inside its frames - a click at a screenshot's point reaches those too.

**Roostr Ext's popup**: a click on Roostr Ext's toolbar icon always opens its popup - every browser login of your spaces with its state: **Connected ✅**, **Checking ⏳** (just brought over, or waiting for the computer serving it to try it), or **Sign in** / **Switch** (Chrome is signed in to another account) - the ones that need you first, the one waiting longest first, then the rest by name. Sign in opens that login page (the badge counts the logins waiting); a login the site turned down says to log out there first if its login page just sends you back. While an agent is in control of this Chrome the popup shows its Stop. Its header has **Open Roostr** (below). Like the side panel, the popup's logins come from your host computer over your relay, and its summary names it ("via Mac Studio"); you sign in in the Chrome in front of you and the login goes to that computer. Without the account key yet it says so, with **Paste your key** (the side panel's setup); a host computer that doesn't answer is named, with **Try again**.

**Roostr in Chrome's side panel**: **Open Roostr** (the popup, the icon's right-click menu, or ⌥⇧R) shows Roostr in Chrome's side panel on the site you're on (below), from your **host computer** - the one serving your agents. Give Roostr Ext your account's private key once; the side panel shows the Roostr app from roostr.space, and everything it reads and changes goes over your account's relays (end-to-end encrypted) to one of your computers running Roostr - the extension lists the ones that answered and you pick one (the first by default) - which answers from its own store. This is the same whether or not the computer with Chrome runs Roostr itself. Nothing is copied to that computer, and the computer you picked must be on, with Roostr running as a service; its log shows a line each time a panel connects. Files (upload, download) don't travel this way yet; browser logins do (Roostr Ext's popup). The key is the access: anyone holding it is you, so removing the key (or the extension) is how you take that computer's access away. If that computer can't reach any relay, its Error says "Remote Roostr can't start".

**roostr.space on a computer without Roostr**: signed in with your key, the roostr.space tab runs on your computer serving the account, the same way the side panel does: everything it shows and changes goes over your relays (end-to-end encrypted) to that computer's store, so it opens in seconds and keeps no copy of the account in the browser. It asks the computer it used last first; when none of your computers answers within a few seconds, it keeps its own copy instead, as before. Changing the account's key or relays isn't possible from that tab (it would change the serving computer's own account), and **Log out of this browser** only forgets the key in that browser.

**Roostr on this computer instead**: when the computer with Chrome serves its own web app (http://127.0.0.1:5190/app, `cd harness && bun run service install --web <website repo>`), the panel's line offers **Use Roostr on this computer**: from then on the panel - the site's chat and the whole app alike - shows that computer's own Roostr, already signed in (Roostr mints a session for it through the extension's link, so there is no pairing step), until **Use my host computer** switches it back. Chosen while that web app is off, the panel uses the host computer. The popup follows the same choice: its logins then come from that computer's Roostr through Roostr Ext's native host (`./glon-odin pass install <extension id>` once; the popup shows the command while it is missing), with **Use my host computer** while it can't reach it. Where the popup can't reach your host computer but this computer's Roostr answers, it offers **Use Roostr on this computer** too.

**The site's chat** (Website objects): on a web page, **Open Roostr** opens that site's chat in the space you last chose for it; the first time (or with no remembered space) it asks which space - the space you picked last for that site first, then the space of your login for it, then the one you picked last for any site, then the rest. The space chip switches it later. It opens that space's **🌐 Website** object for the site in the side panel's chat: one per site per space (`matcherino.com`, whatever page of it), with its address in URL, made in that space the first time - a place for that site's notes, chat and agents. A message that tags nobody goes to the space agent (or to the Website's own agent, once you put one in its Agent property); @-tag any agent of the space to ask it instead. The panel shows just the chat - messages and composer - under one slim header: 🌐 the site, a chip with the space (click it to switch the chat to another space), ↗ **Open in Roostr** (the whole app on that Website object - the way to the whole app; 💬 goes back to the chat) and ⋯ (the computer answering, with a green dot - red, and a red dot on ⋯, while it isn't answering - Change computer, Forget key, and Use Roostr on this computer / Use my host computer). A page that isn't a website (a new tab) just opens Roostr. The panel is the tab's: enabled on the tab you opened Roostr on and nowhere else, so it hides as you switch away and is back as you return. Open Roostr again on another site goes to that one's. It uses your host computer unless you chose Roostr on this computer.

### Add a new agent

1. "+ New agent" in any agent picker (name it right there) or New object -> Agent.
2. Set Served by; check its System prompt, Model and Credentials (a model key).
3. Add it to the objects it should work on.
4. @-mention it once to confirm it answers.

### Designs with Claude Design

1. Every space has the built-in **Claude Design** Skill (like Headless Chrome). Switch it on for the computer in Settings → Skills: it needs Claude Code 2.1.281 or later and Google Chrome there (the switch installs them), and a person signs Claude Code in to a claude.ai plan on that computer (`claude`, then `/login`, then `/design consent`) - until then the capability says it needs sign-in.
2. Give the Skill and `shell_exec` to an agent served by that computer. The agent runs `roostr-design --space <space id>` (shipped in the Roostr repo's `harness/bin`, put on PATH by the harness) with the brief on standard input in a quoted heredoc (`<<'BRIEF'`), so the shell leaves `$` and quotes alone.
3. `roostr-design` drafts the design with Claude Code's `/design` in a background session (`claude -p` cannot publish designs), in a design folder it creates and trusts (`~/projekt/3/roostr-design`, or `DESIGN_DIR`), then stores a PNG of each artboard as a File in the space and prints the claude.ai link. The agent links the Files on the object and posts the link.
4. It uses the claude.ai plan's limits, not an API key.

### Download and edit video clips

1. Every space has the built-in **Video Clips** and **Palmier** Skills. Switch them on for the computer in Settings → Skills. Video Clips needs yt-dlp 2026.08.19 or later (older versions get HTTP 403 from YouTube) and ffmpeg: the switch installs or upgrades them with Homebrew. Palmier needs the person's own Palmier Pro app installed and signed in; it runs headless, so agents open projects without a window and a person's own editing isn't disturbed.
2. Give the Skills and `shell_exec` to an agent served by that computer, then ask it on any object: "@Agent download https://clips.twitch.tv/... and 2:10-2:40 of https://youtu.be/...", "cut these together in Palmier, caption it and export".
3. `roostr-clip` (in the Roostr repo's `harness/bin`, put on PATH by the harness) downloads one MP4 (H.264/AAC up to 1080p, or a part with `--start`/`--end`), checks it with ffprobe and stores it as a File in the space; `--store <path>` stores a Palmier export or any video file the same way. Files over 1 GB are refused - take a part instead. `roostr-palmier` calls Palmier's editing tools (`tools`, `tools <name>`, `call <name>` with the inputs as JSON), starting Palmier hidden when it isn't running.
4. A YouTube video that answers "sign in to confirm you're not a bot" is YouTube limiting that computer for a while; the agent puts it on the object's Error. Palmier's AI generation spends the person's Palmier credits, so agents use it only when asked.

### Rive graphics, intros and games

1. Every space has the built-in **Rive** Skill. Switch it on for the computer in Settings → Skills: it installs the Rive CLI (and ffmpeg) when missing, but never updates a CLI that is already there - a new CLI can break existing projects, so a person runs `rive update` deliberately and re-checks their projects.
2. Give an agent the Rive Skill and `shell_exec`, set its Served by to that computer, and set its Project folder to the Rive work (a folder with `rive.yaml`, or one holding several such projects). The project's own AGENTS.md carries its rules - brand, palette, timing - so each space's agents work on their own project with the same Skill.
3. Ask for anything in Rive: "make the TOP 5 card for this tournament", "build a small game", "an intro with this player's name". The agent edits with the Rive CLI (`rive docs`, `rive schema`, `--verify`, `inspect`) and shows its work with `roostr-rive`: `shot` stores one frame as a PNG File, `render` a video File (MP4, or ProRes 4444 with transparency with `--alpha` when the scene's background is bound to a `bg` color), with `--data` filling in view model values per render.

### Posters with Poster Studio

1. Every space has the built-in **Poster Studio** Skill: Maker-Faire-style typographic posters with the open-source [Poster Studio](https://github.com/niyamax/maker-faire-kochi-poster-studio). Switch it on per computer in Settings → Skills: it clones the studio into that computer's Poster Studio Capability's **Project folder** - `~/Roostr/poster-studio` when that is empty, so set the Capability's Project folder first to put it elsewhere (or to use a clone already there) - runs `npm ci` and `npm run build`, and installs Node 22+, librsvg and ffmpeg with Homebrew when missing. Turning it off removes only the `roostr-poster` command, never the folder.
2. Give the Skill and `shell_exec` to an agent served by that computer, then ask on any object: "@Agent a story poster for Friday's meetup, with this photo, and a video".
3. The agent runs `roostr-poster render --space <space id> --headline '...'` (in the Roostr repo's `harness/bin`, put on PATH by the harness) with the studio's choices - treatment Air, Flex or Packed, red or white paper, portrait, story, square, banner or newsletter, a photo as a window or a cut-out, `--svg`, `--video` with a motion curve - and links the PNG (plus SVG/MP4) Files on the object. The footer carries the Maker Faire Kochi logo unless `--logo <png|jpg|svg>` puts your own there or `--no-logo` leaves it out. The headline is 2-4 short lines of capitals, A-Z, digits and `& ! ? . -`, at most 120 characters; dates and places go in the supporting text. `roostr-poster --check` says which folder it uses and what is missing.

### Shortcut stories

1. Every space has a **Shortcut** credential template. Paste a Shortcut API token into its "API token" (app.shortcut.com -> Settings -> Your Account -> API Tokens; it acts as the person who made it).
2. Add the credential to the agent's Credentials. The agent gets the built-in `shortcut` tool: one request to Shortcut's REST API v3 per call (`path` like `/search/stories?query=state:started&page_size=25&detail=slim`, `/stories/<id>`, `/workflows`, `/members`; `PUT /stories/<id>` to move or assign a story, `POST /stories/<id>/comments` to comment). The harness sends the token; the agent never sees it.
3. Ask on any object: "@Agent which stories are waiting to deploy?", "move story 123 to Done", "make a story for the PayPal cash-out bug and give it to Josh". Say in the agent's instructions when it may write (create, move, comment) - by default it only reads.
4. To have stories as objects (one-way, like Emails): an import page - a repeating Task with Check first = an import Tool that reads Shortcut through `roostr.credentials.api("shortcut", …)` and makes one object per story, the Shortcut credential in the Task's own Credentials. A page's Check first signs in with the credentials the page lists, then with its agent's, so the page may also have an agent that handles what comes in without being given the login; the agent's own turns, there or anywhere, use only its own credentials.

### Instagram DMs

1. Every space has an **Instagram** credential template: set its Account (the @handle) and Served by, then sign in to that account on instagram.com in Chrome - Roostr Ext brings the session over (and refuses a session of another Instagram account signed in to Chrome).
2. Instagram's web app loads everything through its own private GraphQL queries, so tools read it the way the app does: `roostr.credentials.page("instagram", "https://www.instagram.com/direct/inbox/", "", { capture: ["PolarisDirectInboxQuery", "IGDThreadDetailQuery"] })` opens the page in a throwaway Chrome signed in with the credential and returns, in `captured`, the responses the page fetched (by GraphQL operation name, or a piece of a URL) - the inbox and its newest conversations; `/direct/requests/` with `PolarisDirectMessageRequestQuery` gives the message requests. The session never reaches the tool or the model. It is Instagram's private data, not a published API: its shape can change without notice, and many visits can bring a "suspicious login" check, so keep imports read-only and every 15 minutes or slower.
3. DMs as objects (one-way, like texts): an import page - a repeating Task with Check first = an import Tool that reads those two pages and makes one object per conversation (newest messages on top), the Instagram credential in the Task's own Credentials. Each visit sees a conversation's last 20 messages: more than that between two checks are not brought in. Reading never marks messages seen; replying stays with a person on Instagram.

### Keep a computer running Roostr

1. In the Roostr repo: build the engine (`odin build src -out:glon-odin -o:speed`), then `cd harness && bun install`.
2. `bun run service install` (`--web <path to the website repo>` to serve the web app on `http://127.0.0.1:5190/app` too; it is built first when missing or out of date). Its Computer object now shows Starts automatically.
3. After every `git pull` or rebuild: `bun run service restart`.
4. Something wrong: `bun run service logs`, and the Computer object's Error.

### Let an agent outside Roostr into one space

For an agent that isn't Roostr's (an omp agent, a voice assistant's brain) that should see one space and nothing else:

1. Give it its own identity and store: run `glon-odin serve <port>` with its own `GLON_DATA`, and `bun run src/sync.ts` with the same `GLON_DATA` plus `GLON_API=http://127.0.0.1:<port>`. Its identity's public key is its npub.
2. Add that npub to the space's members (the space's owner): it receives that space's key, and only that one - no other space ever reaches its store.
3. It works through `harness/src/roostr-cli.ts` with that store's `GLON_DATA`/`GLON_API`: `roostr tools` lists the same Tools Roostr's agents use; `roostr ask <agent> <message>` @-mentions one of the space's agents and waits for its reply.
4. On the same computer as your own Roostr, run that agent in a sandbox that closes your `~/.glon` and your store's ports to it; otherwise it can read your keys as you.
