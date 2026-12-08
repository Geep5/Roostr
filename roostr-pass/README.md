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

**When a login needs you** a click on the icon takes you straight to its login page
(its open tab, else a new one) - several waiting: first in, first out, so sign in and
click again for the next (attention.js). It also chimes and shows a Chrome
notification (click it to sign in) - right away, then every 10 minutes until you've
signed in - and the badge counts them. Roostr's own "Logins" query lists every login
with its status. **Open Roostr** is always on the icon's right-click menu, and ⌥⇧R.

**When something else needs you** - an agent in control of this Chrome (Stop), or the
one-time setup above - the icon opens a popup with just that, and Open Roostr.

**Agents using this Chrome** (control.js, page.js): their tabs open in the
"🐓 Roostr" tab group, Chrome's "is being debugged" bar shows on them, and Stop is in
the popup while one works - and always on the icon's right-click menu.

Roostr (the daemon and harness) must run on the same computer as Chrome.
