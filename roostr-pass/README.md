# Roostr Ext

Roostr in Chrome: every browser login Roostr handles at a glance (harness/src/pass.ts
has that story: your sign-ins brought to Roostr from your own Chrome), a chat with your
Roostr agents about the site you're on, the Roostr app in Chrome's side panel, and Chrome
lent to your Roostr agents that list the `browser` tool.

1. `chrome://extensions` → Developer mode → **Load unpacked** → this folder.
2. Open the side panel (the popup's **Open Roostr**, or **Paste your key** while the
   popup asks for it) and paste your account's private key once: logins and the
   panel then come from your host computer (remote mode, below).
3. On a computer that runs Roostr itself, for agents using this Chrome (and for
   **Use Roostr on this computer** in the popup): copy the id Chrome shows on Roostr
   Ext's card, then from the Roostr folder `./glon-odin pass install <extension-id>`,
   and reload Roostr Ext.

**The toolbar icon** always opens the popup (popup.js): a board of every browser login
Roostr Ext handles - **Connected ✅**, **Checking ⏳** (just sent, or waiting for the
computer serving it to try it), or a **Sign in** / **Switch** button - the ones that need
you first, the one waiting longest first, then the rest by name (attention.js). Sign in
(or a click on the row) opens that login page: its site's open tab, else a new one. A
login the site turned down although Chrome holds its session says so - log out on that
site first if its login page just sends you back. When one starts needing you a chime
sounds and a Chrome notification says which (click it to sign in) - right away, then
every 10 minutes until you've signed in - and the badge counts them. Roostr's own
"Logins" query lists every login with its status too.

**Where the logins come from** is the side panel's choice (pass.js `passMode`): your
host computer over your relay by default (pass-remote.js: the computer the side panel
picked, else the first to answer), whose Roostr answers as the native host would
(harness/src/pass.ts `passRequest`, a `panel` request "pass": the watch list, and the
cookies of a sign-in made in this Chrome); the popup's summary says "via <computer>".
So the popup works on a computer without Roostr. Without the key yet it says so, with
**Paste your key** (the side panel's key form); a host computer that doesn't answer is
named, with **Try again**. Once you chose **Use Roostr on this computer** (the panel's
line, or the popup when your host computer can't be reached and this computer's Roostr
answers), the logins come from this computer's Roostr through the native host instead
(`./glon-odin pass install`, the command shown while it's missing), with **Use my host
computer** to go back. The badge, chime and notifications follow the same source.

**Open Roostr** - the popup's header, the icon's right-click menu, or ⌥⇧R - opens the
side panel on the page's site (sidepanel.js): it asks which space - the space you picked
last for that site first, then the space of your login for it, then the one you picked
last for any site, then the rest; always asked, so you can switch - then opens that
space's 🌐 Website object for the site (one per site per space, whatever page of it;
found, or made there: harness/src/websites.ts) in the app's chat page
(`/app/chat/<id>`), alone: just its messages and composer - the panel asks for it with
`roostr-embed=1` in the address, and the app leaves out its tab strip, back button and
title. A message that tags nobody goes to the space agent (or the Website's own agent,
when it has one: harness/src/surfaces.ts websiteAgentFor); every agent of the space can
be @-tagged. One slim header over the chat: 🌐 the site, a chip naming the space (its
menu switches the chat to another space in place), ↗ **Open in Roostr** - the whole app
on that Website object, the one way to the whole app (💬 then goes back to the chat) -
and ⋯: the computer answering, with a green dot (red, and a red dot on ⋯, while it
isn't answering), **Change computer**, **Forget key** and the switch between this
computer's Roostr and your host computer's. A page that isn't a website (a new tab,
chrome://) just opens Roostr.

It shows Roostr from your **host computer** - the one that serves your agents, say
the Mac Studio - over your relay (remote mode, below), whether or not this computer
runs Roostr too. **The panel is the tab's** (2.11): a tab-specific side panel is
enabled where you opened Roostr and nowhere else (sidePanel.setOptions per tab),
so it hides as you switch to a tab without one and is back as you return. Open
Roostr again goes to the new page's site.

**Use Roostr on this computer** (in the panel's ⋯ menu, offered while this computer's
web app answers at http://127.0.0.1:5190/app - `cd harness && bun run service install
--web <website repo>`) switches the panel to this computer's own Roostr, chat and the
whole app alike, until **Use my host computer** switches it back (kept as `useLocalRoostr`
in `chrome.storage.local`). There the app opens signed in by itself - Roostr mints a
session for it through the extension's link (harness/src/pass-browser.ts appPairing)
and the panel hands it over in the address (`#roostr-pair=`) - and the panel asks this
computer's Roostr for the site's spaces and Website object over the same link
("website", "website_open"). Chosen while that web app is off, the panel uses the host
computer; the popup's logins come from this computer's Roostr either way.

**When something else needs you** - an agent in control of this Chrome (Stop), or the
setup above - the popup shows that too.

**Agents using this Chrome** (control.js, page.js): their tabs open in the
"🐓 Roostr" tab group, Chrome's "is being debugged" bar shows on them, and Stop is in
the popup while one works - and always on the icon's right-click menu. They need Roostr
(the daemon and harness) on the same computer as Chrome, linked through the native host
(step 3); the popup's logins and the side panel don't.

## Remote mode: your Roostr from your host computer

The side panel shows Roostr from your host computer without copying anything here
(remote.js, relay.js; the message contract is in their header comments), and never asks
this computer's Roostr for anything:

1. **Paste your account's private key** once (`nsec1…`: `./glon-odin key-export`
   on your Roostr computer, or the app's Settings → Reveal private key), and the
   relays (default `wss://roostr-relay.fly.dev`). The key is the account: whoever
   holds it reaches your computers. It stays in this Chrome's
   `chrome.storage.local` (`remoteKey`) and is never logged.
2. **Pick the computer**: the panel asks your computers over the relay who is
   there, and lists those that answer (the first one first). Roostr must run on
   it, up to date.
3. Roostr opens from https://roostr.space/app in bridge mode: every request it
   makes goes, encrypted to your own key (Nostr kind 25081, NIP-44), to that
   computer, whose own store answers it; its live changes come back the same way.
   Open Roostr asks that computer for the site's spaces and Website object
   the same way (`panel` requests, harness/src/remote.ts), then frames
   https://roostr.space/app/chat/<id>. The header's ⋯ names the computer, turns red
   when it stops answering (no answer in 30 s), and has **Change computer** and
   **Forget key**.

**Forget key** is how you take access away from this Chrome: the key and the
chosen computer are removed, and nothing reaches your computers from here until
the key is pasted again. Removing Roostr Ext does the same.

Testing bridge mode against a local web app: set `remoteApp` in the extension's
`chrome.storage.local` to `http://127.0.0.1:5190/app#roostr-bridge=1` (from the
side panel's DevTools console: `chrome.storage.local.set({ remoteApp: … })`); the
panel then uses remote mode with that address. Remove it to go back.

**vendor/nostr.js** is the part of nostr-tools the panel uses (signing, NIP-44,
nip19), bundled from the harness's own copy. After updating nostr-tools in
`harness/`, regenerate it from this folder:

```bash
bun build vendor/nostr-entry.js --format esm --minify --target browser \
  --banner "// Generated from vendor/nostr-entry.js (nostr-tools, harness/node_modules) - see README.md. Do not edit." \
  --outfile vendor/nostr.js
```
