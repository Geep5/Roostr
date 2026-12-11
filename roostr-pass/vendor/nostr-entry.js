// What Roostr Ext uses of nostr-tools (harness/node_modules, the harness's own
// version): event signing and NIP-44. Bundled into vendor/nostr.js - see the
// README for the command that regenerates it.
export { finalizeEvent, getPublicKey, verifyEvent } from "../../harness/node_modules/nostr-tools/lib/esm/pure.js";
export * as nip19 from "../../harness/node_modules/nostr-tools/lib/esm/nip19.js";
export * as nip44 from "../../harness/node_modules/nostr-tools/lib/esm/nip44.js";
