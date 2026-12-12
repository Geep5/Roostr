# Roostr Ext

Roostr in Chrome: the Roostr app in Chrome's side panel, your browser sign-ins
brought to Roostr from your own Chrome (harness/src/pass.ts has that story), and
Chrome lent to your Roostr agents that list the `browser` tool.

1. `chrome://extensions` → Developer mode → **Load unpacked** → this folder.
2. Copy the id Chrome shows on Roostr Ext's card, then from the Roostr folder:
   `./glon-odin pass install <extension-id>` (the popup shows this command, with a
   Copy button, until it's done).
3. Reload Roostr Ext.

**The toolbar icon** opens Roostr in the side panel (sidepanel.js): this computer's
own web app, http://127.0.0.1:5190/app (`cd harness && bun run service install --web
<website repo>`), signed in by itself - Roostr mints a session for it through the
extension's link (harness/src/pass-browser.ts appPairing) and the panel hands it over
in the address (`#roostr-pair=`).

**It opens on the page you're on**: that site's 🌐 Website object (one per site,
whatever page of it; harness/src/websites.ts), where the site's notes, chat and agents
live. A site with none yet: the panel asks which space to make it in - the space of
your login for that site first, else the one you picked last - or "Just open Roostr".
A page that isn't a website (a new tab, chrome://) opens Roostr as it is. The panel
stays where you are when you switch tabs; open it again to go to the new page's site.

**When a login needs you** a click on the icon opens a popup listing what still needs
signing in to, the one waiting longest first; click one to open its login page (its
site's open tab, else a new one). A login the site turned down although Chrome holds its
session says so - log out on that site first if its login page just sends you back
(attention.js). It also chimes and shows a Chrome notification (click it to sign in) -
right away, then every 10 minutes until you've signed in - and the badge counts them.
Roostr's own "Logins" query lists every login with its status. **Open Roostr** is in the
popup, always on the icon's right-click menu, and ⌥⇧R.

**When something else needs you** - an agent in control of this Chrome (Stop), or the
one-time setup above - the popup shows that too.

**Agents using this Chrome** (control.js, page.js): their tabs open in the
"🐓 Roostr" tab group, Chrome's "is being debugged" bar shows on them, and Stop is in
the popup while one works - and always on the icon's right-click menu.

Everything above needs Roostr (the daemon and harness) on the same computer as
Chrome. On a computer without it the side panel works in remote mode.

## Remote mode: your Roostr from another computer

When nothing answers at http://127.0.0.1:5190, the side panel shows Roostr from
your own computer (the one that serves your agents, say the Mac Studio) instead,
without copying anything here (remote.js, relay.js; the message contract is in
their header comments):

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
   The line under the app names the computer, says when it stops answering (no
   answer in 30 s), and has **Change computer** and **Forget key**.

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
