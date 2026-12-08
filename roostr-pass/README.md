# Roostr Pass

The Chrome extension that brings Roostr its browser sign-ins from your own
Chrome (harness/src/pass.ts has the whole story).

1. `chrome://extensions` → Developer mode → **Load unpacked** → this folder.
2. Copy the id Chrome shows on Roostr Pass's card, then from the Roostr folder:
   `./glon-odin pass install <extension-id>` (the popup shows this command, with a
   Copy button, until it's done).
3. Reload Roostr Pass. Its popup lists your browser logins, the ones that need you
   first: Connected, Checking…, or a Sign in / Switch button.

When a login needs you, Roostr Pass chimes - right away, then every 10 minutes
until you've signed in (the badge shows how many are waiting).

Roostr (the daemon and harness) must run on the same computer as Chrome.

It also lets this computer's Roostr agents that list the `browser` tool use this Chrome
(control.js, page.js; harness/src/pass-browser.ts): their tabs open in the "🐓 Roostr"
tab group, and the popup shows "Controlled by <agent>" with Stop while one works.

Its side panel (sidepanel.html, sidepanel.js, chat.js; harness/src/pass-chat.ts) is a chat with
this computer's own agent in the space you pick - that agent's page chat, the same in the app -
over the same link. Open it with the popup's 💬 Chat button or Chrome's side panel menu.
