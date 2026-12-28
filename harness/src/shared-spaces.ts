/**
 * The spaces this identity holds a key for (GLON_DATA/channel-keys.json) and
 * the relay stream each one syncs in.
 *
 * A space with a key AND (members OR an imported owner) syncs under the
 * SPACE key instead of self-encryption: content = nip44 with the raw
 * 32-byte space key as conversation key; tags = blinded (spaceKey,
 * objectId) plus a space-stream tag blinded (spaceKey, "space:"+id), the
 * stream a joiner reads the whole space from. Writers = owner + members with a non-viewer role;
 * events from anyone else are ignored on receipt and refused by the
 * relay via the kind-30100 allowlist the owner publishes.
 */

import { renameSync, writeFileSync } from "node:fs";
import { API, apiFetch, vanishedEntries, type VanishedEntry } from "./api";
import { dataRoot, npubToHex, type Identity } from "./identity";

export interface SharedSpace {
	spaceId: string;
	keyHex: string;
	keyId: number;
	convKey: Uint8Array;
	spaceTag: string;
	/** hex pubkeys allowed to author events for this space. */
	writers: Set<string>;
	/** set on imported entries: the admin's hex pubkey. */
	owner?: string;
}

export interface KeyringEntry {
	key?: string;
	keyId?: number;
	createdAt?: number;
	/** imported spaces: the administrator's hex pubkey. */
	owner?: string;
}

/** channel-keys.json: every space key this identity holds, by space id. */
export interface Keyring {
	version?: number;
	localPubkey?: string;
	localIdentityHash?: string;
	channels?: Record<string, KeyringEntry>;
}

export async function readKeyring(): Promise<Keyring | null> {
	try {
		return (await Bun.file(`${dataRoot()}/channel-keys.json`).json()) as Keyring;
	} catch {
		return null;
	}
}

export function blindShared(keyHex: string, id: string): string {
	const h = new Bun.CryptoHasher("sha256");
	h.update(keyHex);
	h.update(id);
	return h.digest("hex").slice(0, 16);
}

/** The spaces whose key this identity holds, by id. */
export interface KeyedSpaces {
	/** Synced under their space key. */
	shared: Map<string, SharedSpace>;
	/**
	 * Keyed here but joined by nobody: they sync in the personal stream. This account's other
	 * devices, which got the key from the keyring backup, write them under the space key, so
	 * that stream is read too, and passed on.
	 */
	unshared: Map<string, SharedSpace>;
}

/**
 * The keyed spaces. `gone` (the vanish ledger) drops
 * vanished and left spaces - no subscription, publishing, allowlist or
 * invites - while their keyring entries stay.
 */
export async function loadSharedSpaces(identity: Identity, gone: ReadonlyMap<string, VanishedEntry>): Promise<KeyedSpaces> {
	const myPk = identity.pk;
	const out: KeyedSpaces = { shared: new Map(), unshared: new Map() };
	const keyring = await readKeyring();
	if (!keyring) return out;
	if (keyring.localPubkey !== myPk || keyring.localIdentityHash !== identity.identityHash) {
		keyring.localPubkey = myPk;
		keyring.localIdentityHash = identity.identityHash;
		const path = `${dataRoot()}/channel-keys.json`;
		writeFileSync(`${path}.tmp`, JSON.stringify(keyring), { mode: 0o600 });
		renameSync(`${path}.tmp`, path);
	}
	for (const [spaceId, entry] of Object.entries(keyring.channels ?? {})) {
		if (gone.has(spaceId)) continue;
		if (!entry.key || !/^[0-9a-f]{64}$/i.test(entry.key) || !Number.isSafeInteger(entry.keyId ?? 1) || (entry.keyId ?? 1) < 1) continue;
		const writers = new Set<string>([entry.owner ?? myPk]);
		let memberCount = 0;
		// A space whose object is not here yet (its key just arrived, from the keyring backup or an
		// invite) is read from its own stream: that stream is where its object, members included, lives.
		let local = false;
		try {
			const res = await apiFetch(`${API}/api/objects/${spaceId}`);
			const obj = (await res.json()) as {
				fields?: Record<string, { valuesValue?: { items?: Array<{ mapValue?: { entries?: Record<string, { stringValue?: string }> } }> } }>;
			};
			local = res.ok && obj.fields !== undefined;
			const items = obj.fields?.["members"]?.valuesValue?.items ?? [];
			for (const item of items) {
				const entries = item.mapValue?.entries ?? {};
				const npub = entries["npub"]?.stringValue ?? "";
				const role = entries["role"]?.stringValue ?? "writer";
				const hex = npubToHex(npub);
				if (hex) {
					memberCount++;
					if (role !== "viewer") writers.add(hex);
				}
			}
		} catch {
			/* store unreachable: treated as not local */
		}
		const joined = !local || memberCount > 0 || entry.owner !== undefined;
		(joined ? out.shared : out.unshared).set(spaceId, {
			spaceId,
			keyHex: entry.key,
			keyId: entry.keyId ?? 1,
			convKey: Uint8Array.from(Buffer.from(entry.key, "hex")),
			spaceTag: blindShared(entry.key, `space:${spaceId}`),
			writers,
			owner: entry.owner,
		});
	}
	return out;
}

/** objectId -> owning space id ("" when unassigned). Channels own themselves. */
export async function loadSpaceMap(): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	try {
		const objs = (await (await apiFetch(`${API}/api/objects`)).json()) as Array<{ id: string; typeKey?: string; channelId?: string }>;
		for (const o of objs) out.set(o.id, o.typeKey === "channel" ? o.id : (o.channelId ?? ""));
	} catch {
		/* daemon down; publish falls back to self path */
	}
	return out;
}

/** The local ledger by id (src/vanish.odin): vanished and left ids, and every object of such a space. */
export async function localVanished(): Promise<Map<string, VanishedEntry>> {
	try {
		return new Map((await vanishedEntries()).map((entry) => [entry.objectId, entry]));
	} catch {
		return new Map();
	}
}
