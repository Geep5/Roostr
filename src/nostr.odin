package glon

// Nostr identity + relay settings (<data>/nostr.json, 0600).
//
// The private key is generated on first access and NEVER leaves this
// file except through the explicit export endpoint (nsec/hex for the
// settings UI). Relays are the user's write/read set for sync.

import "core:os"
import "core:sync"
import "core:crypto"
import "core:encoding/json"
import "core:encoding/hex"
import "core:crypto/sha2"
import "core:fmt"
import "core:path/filepath"
import "core:net"
import "core:strings"
import "../core"

g_nostr_mu: sync.Mutex

nostr_settings_path :: proc() -> string {
	p, _ := filepath.join({g_store.data_root, "nostr.json"}, context.temp_allocator)
	return p
}

Nostr_Settings :: struct {
	privkey_hex: string,
	relays:      [dynamic]string,
}

nostr_read :: proc(allocator := context.temp_allocator) -> Nostr_Settings {
	s: Nostr_Settings
	s.relays = make([dynamic]string, allocator)
	data, rerr := os.read_entire_file(nostr_settings_path(), allocator)
	if rerr == nil {
		parsed, perr := json.parse(data, allocator = allocator)
		if perr == nil {
			s.privkey_hex = core.json_str(parsed, "privkey")
			if rv, ok := core.json_field(parsed, "relays"); ok {
				if arr, aok := rv.(json.Array); aok {
					for r in arr {
						if str, sok := r.(json.String); sok do append(&s.relays, string(str))
					}
				}
			}
		}
	}
	return s
}

nostr_write :: proc(s: Nostr_Settings) {
	root := core.jobj()
	root["version"] = json.Integer(1)
	root["privkey"] = json.String(s.privkey_hex)
	relays := make([dynamic]json.Value, context.temp_allocator)
	for r in s.relays do append(&relays, json.String(r))
	root["relays"] = json.Array(relays)
	// Private key inside — owner-only, like wallet.json.
	_ = os.write_entire_file(nostr_settings_path(), core.marshal(json.Object(root)), perm = {.Read_User, .Write_User})
}
/** Battle-tested public relays seeded on fresh installs (Settings can edit). */
DEFAULT_RELAYS :: []string{"wss://roostr-relay.fly.dev"}

/** Settings with a key, generating one on first access. */
nostr_ensure :: proc(allocator := context.temp_allocator) -> Nostr_Settings {
	sync.lock(&g_nostr_mu)
	defer sync.unlock(&g_nostr_mu)
	s := nostr_read(allocator)
	if len(s.privkey_hex) != 64 {
		raw: [32]byte
		crypto.rand_bytes(raw[:])
		s.privkey_hex = strings.clone(string(hex.encode(raw[:], context.temp_allocator)), allocator)
		// Fresh identity = fresh install: seed the default relay so sync
		// works out of the box. An existing (even empty) list is the
		// user's choice - Settings offers public relays as toggles now,
		// so no migration may strip them back out.
		if len(s.relays) == 0 {
			for r in DEFAULT_RELAYS do append(&s.relays, r)
		}
		nostr_write(s)
	}
	return s
}

// ── Bech32 (NIP-19 nsec) ─────────────────────────────────────────────

bech32_encode :: core.bech32_encode
bech32_decode :: core.bech32_decode

// Called before replacing the private identity, while g_nostr_mu is held.
// Freeze locally owned entries to their old owner before clearing the cached
// local identity, so a newly loaded signer cannot inherit ownership by accident.
shared_forget_local_identity :: proc(preserve_owner := true) -> bool {
	sync.lock(&g_keys_mu)
	defer sync.unlock(&g_keys_mu)
	keyring := channel_keys_read()
	root, ok := keyring.(json.Object)
	if !ok do return true
	owner := core.json_str(keyring, "localPubkey")
	identity := nostr_read() // caller holds g_nostr_mu
	raw, valid_identity := hex.decode(transmute([]byte)identity.privkey_hex, context.temp_allocator)
	valid_owner := valid_identity && len(raw) == 32 && core.is_hex_pubkey(owner)
	if valid_owner {
		digest := core.sha256(raw)
		valid_owner = core.json_str(keyring, "localIdentityHash") == string(hex.encode(digest[:], context.temp_allocator))
	}
	if channels, present := core.json_field(keyring, "channels"); present && preserve_owner {
		if entries, valid := channels.(json.Object); valid {
			for _, entry in entries {
				if obj, valid := entry.(json.Object); valid && core.json_str(entry, "owner") == "" {
					// Without a binding, changing identities would silently grant
					// the next signer ownership of existing local spaces.
					if !valid_owner do return false
					obj["owner"] = json.String(owner)
				}
			}
		}
	}
	delete_key(&root, "localPubkey")
	delete_key(&root, "localIdentityHash")
	return os.write_entire_file(channel_keys_path(), core.marshal(json.Object(root)), perm = {.Read_User, .Write_User}) == nil
}

/** What in the data folder belongs to one identity: its objects (and the files they were converted from), sync state and keys. */
IDENTITY_FILES :: []string {
	"records", "journal", "hlc", "devices.json", "record-cursors.json", "record-vanished.json",
	"changes", "bases", "checkpoints", "folded", "archive", "sync-state.json",
	"nostr.json", "channel-keys.json", "space-keys-sync.json", "join-requests.json",
}

/**
 * Park everything of the current identity in <data>/<prefix>-<ms>/ and empty
 * the store: the next identity starts from nothing, so none of the old one's
 * objects can go out under its key. Returns the folder.
 */
identity_archive :: proc(prefix: string) -> string {
	sync.lock(&g_store.mu)
	defer sync.unlock(&g_store.mu)
	arch := fmt.tprintf("%s/%s-%d", g_store.data_root, prefix, unix_ms())
	os.make_directory(arch)
	for n in IDENTITY_FILES do os.rename(fmt.tprintf("%s/%s", g_store.data_root, n), fmt.tprintf("%s/%s", arch, n)) // absent files are a no-op
	records_reset()
	for id in g_store.vanish_pending do delete(id)
	clear(&g_store.vanish_pending)
	g_store.valid = false
	return arch
}

/** mutate action: nostr_key_import {key: "nsec1…" | 64-hex}. Replaces the identity;
   on an actual key change the old one's vault is archived first (identity_archive),
   and sync loads the new one's from the relays. */
mutate_key_import :: proc(sock: net.TCP_Socket, parsed: json.Value) {
	raw := strings.trim_space(core.json_str(parsed, "key"))
	priv_hex := ""
	if strings.has_prefix(raw, "nsec1") {
		hrp, data, ok := bech32_decode(raw)
		if !ok || hrp != "nsec" || len(data) != 32 {
			respond_error(sock, "invalid nsec")
			return
		}
		priv_hex = string(hex.encode(data, context.temp_allocator))
	} else if len(raw) == 64 {
		if _, ok := hex.decode(transmute([]byte)raw, context.temp_allocator); !ok {
			respond_error(sock, "invalid hex key")
			return
		}
		priv_hex = strings.to_lower(raw, context.temp_allocator)
	} else {
		respond_error(sock, "key must be nsec1… or 64 hex chars")
		return
	}
	sync.lock(&g_nostr_mu)
	defer sync.unlock(&g_nostr_mu)
	s := nostr_read()
	if s.privkey_hex != priv_hex {
		if !shared_forget_local_identity() {
			respond_error(sock, "could not invalidate previous identity authority", "500 Internal Server Error")
			return
		}
		identity_archive("import")
		s = nostr_read() // archived along with the vault; re-read the fresh file
	}
	s.privkey_hex = priv_hex
	nostr_write(s)
	o := core.jobj()
	o["ok"] = json.Boolean(true)
	respond_json(sock, json.Object(o))
}

/**
 * mutate action: identity_logout — park the identity and its vault in
 * <data>/logout-<ms>/ (identity_archive). The next access generates a fresh
 * key over an empty vault; the relays still hold the old identity's
 * encrypted objects.
 */
mutate_identity_logout :: proc(sock: net.TCP_Socket) {
	sync.lock(&g_nostr_mu)
	defer sync.unlock(&g_nostr_mu)
	if !shared_forget_local_identity(false) {
		respond_error(sock, "could not invalidate previous identity authority", "500 Internal Server Error")
		return
	}
	arch := identity_archive("logout")
	o := core.jobj()
	o["ok"] = json.Boolean(true)
	o["archived"] = json.String(arch)
	respond_json(sock, json.Object(o))
}

// ── HTTP handlers ────────────────────────────────────────────────────

handle_settings :: proc(sock: net.TCP_Socket) {
	s := nostr_ensure()
	o := core.jobj()
	o["hasKey"] = json.Boolean(len(s.privkey_hex) == 64)
	// The native runtime does not derive secp256k1 public keys. Only expose
	// the trusted service's cached public identity when bound to this key.
	sync.lock(&g_keys_mu)
	keyring := channel_keys_read()
	sync.unlock(&g_keys_mu)
	public_key := core.json_str(keyring, "localPubkey")
	bound := false
	if raw, ok := hex.decode(transmute([]byte)s.privkey_hex, context.temp_allocator); ok && len(raw) == 32 && core.is_hex_pubkey(public_key) {
		ctx: sha2.Context_256
		sha2.init_256(&ctx)
		sha2.update(&ctx, raw)
		digest: [32]byte
		sha2.final(&ctx, digest[:])
		bound = core.json_str(keyring, "localIdentityHash") == string(hex.encode(digest[:], context.temp_allocator))
	}
	o["identityPending"] = json.Boolean(!bound)
	if bound {
		public_bytes, _ := hex.decode(transmute([]byte)public_key, context.temp_allocator)
		o["publicKey"] = json.String(public_key)
		o["npub"] = json.String(bech32_encode("npub", public_bytes, context.temp_allocator))
	}
	relays := make([dynamic]json.Value, context.temp_allocator)
	for r in s.relays do append(&relays, json.String(r))
	o["relays"] = json.Array(relays)
	o["authorId"] = json.String(author_id())
	// Settings marks this daemon's record "(this device)" (core/device.odin).
	o["deviceId"] = json.String(device_id())
	// Damaged records must be visible, not just logged.
	o["quarantinedRecords"] = json.Integer(i64(g_store.quarantined))
	respond_json(sock, json.Object(o))
}

/**
 * Stable non-reversible author id for chat messages: first 16 hex chars of
 * sha256(privkey). Every device sharing the key posts as the same author.
 */
author_id :: proc(allocator := context.temp_allocator) -> string {
	s := nostr_ensure()
	ctx: sha2.Context_256
	sha2.init_256(&ctx)
	sha2.update(&ctx, transmute([]byte)s.privkey_hex)
	digest: [32]byte
	sha2.final(&ctx, digest[:])
	return strings.clone(string(hex.encode(digest[:8], context.temp_allocator)), allocator)
}
/** mutate action: nostr_key_export → {nsec, hex}. */
mutate_key_export :: proc(sock: net.TCP_Socket) {
	s := nostr_ensure()
	raw, ok := hex.decode(transmute([]byte)s.privkey_hex, context.temp_allocator)
	if !ok || len(raw) != 32 {
		respond_error(sock, "key unavailable", "500 Internal Server Error")
		return
	}
	o := core.jobj()
	o["ok"] = json.Boolean(true)
	o["nsec"] = json.String(bech32_encode("nsec", raw))
	o["hex"] = json.String(s.privkey_hex)
	respond_json(sock, json.Object(o))
}

/** mutate action: nostr_relays_set {relays: string[]}. */
mutate_relays_set :: proc(sock: net.TCP_Socket, parsed: json.Value) {
	relays_json, ok := core.json_field(parsed, "relays")
	arr, aok := relays_json.(json.Array)
	if !ok || !aok {
		respond_error(sock, "relays array required")
		return
	}
	sync.lock(&g_nostr_mu)
	defer sync.unlock(&g_nostr_mu)
	s := nostr_read()
	clear(&s.relays)
	for r in arr {
		str, sok := r.(json.String)
		if !sok do continue
		v := strings.trim_space(string(str))
		if strings.has_prefix(v, "wss://") || strings.has_prefix(v, "ws://") {
			append(&s.relays, v)
		}
	}
	nostr_write(s)
	o := core.jobj()
	o["ok"] = json.Boolean(true)
	relays := make([dynamic]json.Value, context.temp_allocator)
	for r in s.relays do append(&relays, json.String(r))
	o["relays"] = json.Array(relays)
	respond_json(sock, json.Object(o))
}

