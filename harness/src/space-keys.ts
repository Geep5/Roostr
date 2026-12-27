/**
 * Space keys between this account's devices and each space's members, as
 * record sync (recordsync.ts) carries them; the app's replica does the same in
 * roostr-replica.
 *
 *   - Keyring backup: channel-keys.json, NIP-44 to this identity, as one
 *     replaceable event (kind 30078, d = roostr-keyring), published at start
 *     and whenever the file changes. The account's other devices merge it
 *     (`mergeKeyrings`): that is how a space shared or re-keyed on one of
 *     them opens on the rest. Theirs are merged here the same way.
 *   - Allowlist (kind 30100): the writers and viewers of every space this
 *     identity administers - the relay admits their space events, and the
 *     wraps addressed to them, only once they are on it.
 *   - Invites: the space's current key gift-wrapped (NIP-59) to each member,
 *     once per keyId.
 *   - Wraps addressed to this identity: a space key is imported (a newer
 *     keyId only, and only from the space's administrator or ourselves); a
 *     join request is kept for the administrator to approve in the app.
 */

import { finalizeEvent, nip19, nip44, verifyEvent, type Event, type Filter } from "nostr-tools";
import { unwrapEvent, wrapEvent } from "nostr-tools/nip59";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { API, apiFetch, type VanishedEntry } from "./api";
import { sha256Hex } from "./blossom";
import { dataRoot, npubToHex, type Identity } from "./identity";
import { JOINREQ_RUMOR_KIND, recordJoinRequest } from "./join-requests";
import { localVanished, readKeyring, type Keyring, type SharedSpace } from "./shared-spaces";

/** NIP-59 gift wrap: space-key invites and join requests, addressed by npub. */
const WRAP_KIND = 1059;
const INVITE_RUMOR_KIND = 24891;
/** Gift wraps randomize created_at up to ~2 days back; look back further. */
const WRAP_LOOKBACK_S = 3 * 86_400;
const KEYRING_KIND = 30078;
const KEYRING_D = "roostr-keyring";
const ALLOWLIST_KIND = 30100;
const ALLOWLIST_D = "roostr-allowlist";

/** The relay connection the duties ride; `publish` throws when the relay refuses. */
export interface KeysRelay {
	publish(event: Event): Promise<void>;
	query(filter: Filter): Promise<Event[]>;
	subscribe(filter: Filter, onEvent: (event: Event) => void): Promise<void>;
}

/** What survives a restart: keys already delivered ("space/member" -> keyId) and wraps already handled. */
interface Ledger {
	invitesSent: Record<string, number>;
	wrapsSeen: Record<string, true>;
}

const HEX_KEY = /^[0-9a-f]{64}$/i;

/**
 * `remote` (another device's keyring) into `local`: a space `local` lacks is
 * added, a newer keyId replaces the one held, an equal or older one leaves
 * it; a vanished or left space (`gone`) stays out. Returns how many entries
 * were added or replaced.
 */
export function mergeKeyrings(local: Keyring, remote: Keyring, gone: ReadonlyMap<string, VanishedEntry>): number {
	local.channels ??= {};
	let changed = 0;
	for (const [spaceId, entry] of Object.entries(remote.channels ?? {})) {
		if (gone.has(spaceId) || !entry?.key || !HEX_KEY.test(entry.key)) continue;
		const keyId = entry.keyId ?? 1;
		if (!Number.isSafeInteger(keyId) || keyId < 1) continue;
		const held = local.channels[spaceId];
		if (held?.key && (held.keyId ?? 1) >= keyId) continue;
		local.channels[spaceId] = entry;
		changed++;
	}
	return changed;
}

function keyringPath(): string {
	return `${dataRoot()}/channel-keys.json`;
}

function writeKeyring(keyring: Keyring, id: Identity): void {
	const tmp = `${keyringPath()}.tmp`;
	writeFileSync(tmp, JSON.stringify({ ...keyring, version: 1, localPubkey: id.pk, localIdentityHash: id.identityHash }), { mode: 0o600 });
	renameSync(tmp, keyringPath());
}

function ledgerPath(): string {
	return `${dataRoot()}/space-keys-sync.json`;
}

/** The ledger; on a computer upgraded from the old change sync, seeded once from that sync's state so old wraps are not handled twice. */
async function readLedger(): Promise<Ledger> {
	try {
		const saved = (await Bun.file(ledgerPath()).json()) as Partial<Ledger>;
		return { invitesSent: saved.invitesSent ?? {}, wrapsSeen: saved.wrapsSeen ?? {} };
	} catch {
		/* none yet */
	}
	const legacy = `${dataRoot()}/sync-state.json`;
	if (existsSync(legacy)) {
		try {
			const state = (await Bun.file(legacy).json()) as Partial<Ledger>;
			return { invitesSent: state.invitesSent ?? {}, wrapsSeen: state.wrapsSeen ?? {} };
		} catch {
			/* unreadable: start empty */
		}
	}
	return { invitesSent: {}, wrapsSeen: {} };
}

/** A space as its administrator reads it: its name and every member's hex pubkey (any role - viewers need the key too). */
async function spaceRoster(spaceId: string): Promise<{ name: string; members: string[] }> {
	try {
		const obj = (await (await apiFetch(`${API}/api/objects/${spaceId}`)).json()) as {
			fields?: Record<string, { stringValue?: string; valuesValue?: { items?: Array<{ mapValue?: { entries?: Record<string, { stringValue?: string }> } }> } }>;
		};
		const members: string[] = [];
		for (const item of obj.fields?.["members"]?.valuesValue?.items ?? []) {
			const hex = npubToHex(item.mapValue?.entries?.["npub"]?.stringValue ?? "");
			if (hex) members.push(hex);
		}
		return { name: obj.fields?.["name"]?.stringValue ?? "", members };
	} catch {
		return { name: "", members: [] };
	}
}

function log(...args: unknown[]): void {
	console.log("[space keys]", ...args);
}

function errorText(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

export class SpaceKeys {
	private readonly id: Identity;
	private readonly relay: KeysRelay;
	/** A key was added or replaced here: the caller re-reads its shared spaces. */
	private readonly onKeys: () => Promise<void>;
	private ledger: Ledger = { invitesSent: {}, wrapsSeen: {} };
	private chain: Promise<void> = Promise.resolve();
	/** Digests of what this run last published: unchanged, nothing goes out again. */
	private keyringDigest = "";
	private allowlistDigest = "";
	/** The newest keyring backup seen on the relay (seconds): ours goes out after it, so the relay keeps ours. */
	private backupAt = 0;

	constructor(id: Identity, relay: KeysRelay, onKeys: () => Promise<void>) {
		this.id = id;
		this.relay = relay;
		this.onKeys = onKeys;
	}

	/** The account's newest keyring backup and every wrap addressed here, then both live. */
	async start(): Promise<void> {
		this.ledger = await readLedger();
		const backup = { kinds: [KEYRING_KIND], authors: [this.id.pk], "#d": [KEYRING_D] };
		const wraps = { kinds: [WRAP_KIND], "#p": [this.id.pk] };
		try {
			const newest = (await this.relay.query(backup)).sort((a, b) => b.created_at - a.created_at)[0];
			if (newest) await this.serial(() => this.mergeBackup(newest));
		} catch (err) {
			log("keyring backup fetch failed:", errorText(err));
		}
		try {
			// Their created_at is randomized, so no cursor: the ledger dedupes.
			for (const wrap of (await this.relay.query(wraps)).sort((a, b) => a.created_at - b.created_at)) await this.serial(() => this.handleWrap(wrap));
		} catch (err) {
			log("gift wrap fetch failed:", errorText(err));
		}
		const now = Math.floor(Date.now() / 1000);
		await this.relay.subscribe({ ...backup, since: now }, (event) => void this.serial(() => this.mergeBackup(event)));
		await this.relay.subscribe({ ...wraps, since: now - WRAP_LOOKBACK_S }, (event) => void this.serial(() => this.handleWrap(event)));
	}

	/**
	 * The duties for `spaces` (this computer's shared spaces): the keyring
	 * backup, then the allowlist BEFORE invites - the relay admits a wrap
	 * p-tagged to a new member only once the member is on the allowlist.
	 */
	reconcile(spaces: ReadonlyMap<string, SharedSpace>): Promise<void> {
		return this.serial(async () => {
			await this.publishKeyring();
			const owned = [...spaces.values()].filter((space) => !space.owner || space.owner === this.id.pk);
			const rosters = new Map<string, { name: string; members: string[] }>();
			for (const space of owned) rosters.set(space.spaceId, await spaceRoster(space.spaceId));
			await this.publishAllowlist(owned, rosters);
			await this.sendInvites(owned, rosters);
		});
	}

	/** One duty at a time: a merge, an import and a reconcile never interleave their file writes. */
	private serial(work: () => Promise<void>): Promise<void> {
		this.chain = this.chain.then(work).catch((err) => log(errorText(err)));
		return this.chain;
	}

	private saveLedger(): void {
		const tmp = `${ledgerPath()}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.ledger), { mode: 0o600 });
		renameSync(tmp, ledgerPath());
	}

	private async publishKeyring(): Promise<void> {
		let keyring: Keyring;
		try {
			keyring = (await Bun.file(keyringPath()).json()) as Keyring;
		} catch {
			return; // none yet, or mid-write: the next pass
		}
		// Re-serialized: whole numbers as integers, which the app's keyring parser requires.
		const content = JSON.stringify(keyring);
		const digest = sha256Hex(new TextEncoder().encode(content));
		if (digest === this.keyringDigest) return;
		// A replaceable event: one in the same second as another device's could lose to it.
		const createdAt = Math.max(Math.floor(Date.now() / 1000), this.backupAt + 1);
		const event = finalizeEvent({ kind: KEYRING_KIND, created_at: createdAt, tags: [["d", KEYRING_D]], content: nip44.encrypt(content, this.id.conversationKey) }, this.id.sk);
		await this.relay.publish(event);
		this.keyringDigest = digest;
		this.backupAt = createdAt;
		log("keyring backup published");
	}

	private async mergeBackup(event: Event): Promise<void> {
		if (event.pubkey !== this.id.pk || !verifyEvent(event)) return;
		this.backupAt = Math.max(this.backupAt, event.created_at);
		const remote = JSON.parse(nip44.decrypt(event.content, this.id.conversationKey)) as Keyring;
		const local = (await readKeyring()) ?? {};
		const gone = await localVanished();
		const changed = mergeKeyrings(local, remote, gone);
		if (changed > 0) {
			writeKeyring(local, this.id);
			log(`keyring backup merged: ${changed} space key(s) new or newer`);
		}
		// The relay kept a backup missing a key held here (another device's won a race with ours): ours again.
		if (mergeKeyrings(remote, local, gone) > 0) {
			this.keyringDigest = "";
			await this.publishKeyring();
		}
		if (changed > 0) await this.onKeys();
	}

	private async publishAllowlist(owned: SharedSpace[], rosters: ReadonlyMap<string, { members: string[] }>): Promise<void> {
		if (owned.length === 0) return;
		const allowed = new Set<string>();
		for (const space of owned) {
			for (const writer of space.writers) allowed.add(writer);
			for (const member of rosters.get(space.spaceId)?.members ?? []) allowed.add(member);
		}
		allowed.delete(this.id.pk);
		const list = [...allowed].sort();
		const digest = list.join(",");
		if (digest === this.allowlistDigest) return;
		const event = finalizeEvent({ kind: ALLOWLIST_KIND, created_at: Math.floor(Date.now() / 1000), tags: [["d", ALLOWLIST_D], ...list.map((pk) => ["p", pk])], content: "" }, this.id.sk);
		await this.relay.publish(event);
		this.allowlistDigest = digest;
		log(`allowlist published: ${list.length} member(s)`);
	}

	private async sendInvites(owned: SharedSpace[], rosters: ReadonlyMap<string, { name: string; members: string[] }>): Promise<void> {
		for (const space of owned) {
			const roster = rosters.get(space.spaceId);
			for (const member of roster?.members ?? []) {
				if (member === this.id.pk) continue;
				const sent = `${space.spaceId}/${member}`;
				if (this.ledger.invitesSent[sent] === space.keyId) continue;
				const content = JSON.stringify({ t: "space-invite", space: space.spaceId, name: roster?.name ?? "", key: space.keyHex, keyId: space.keyId });
				try {
					await this.relay.publish(wrapEvent({ kind: INVITE_RUMOR_KIND, tags: [], content }, this.id.sk, member));
				} catch (err) {
					log(`invite to ${member.slice(0, 8)} refused (retried on the next pass):`, errorText(err));
					continue;
				}
				this.ledger.invitesSent[sent] = space.keyId;
				this.saveLedger();
				log(`space key #${space.keyId} of "${roster?.name || space.spaceId.slice(0, 8)}" gift-wrapped to ${member.slice(0, 8)}`);
			}
		}
	}

	private async handleWrap(event: Event): Promise<void> {
		if (this.ledger.wrapsSeen[event.id]) return;
		this.ledger.wrapsSeen[event.id] = true;
		this.saveLedger();
		let rumor: { kind: number; pubkey: string; content: string };
		try {
			rumor = unwrapEvent(event, this.id.sk);
		} catch {
			return; // not addressed to us, or garbled
		}
		if (rumor.kind === INVITE_RUMOR_KIND) await this.importInvite(rumor);
		else if (rumor.kind === JOINREQ_RUMOR_KIND) await this.keepJoinRequest(rumor);
	}

	private async importInvite(rumor: { pubkey: string; content: string }): Promise<void> {
		const p = JSON.parse(rumor.content) as { t?: string; space?: string; name?: string; key?: string; keyId?: number };
		if (p.t !== "space-invite" || !p.space || !HEX_KEY.test(p.key ?? "")) return;
		const keyId = p.keyId ?? 1;
		if (!Number.isSafeInteger(keyId) || keyId < 1) return;
		// A vanished or left space never comes back through an old invite.
		if ((await localVanished()).has(p.space)) return;
		const keyring = (await readKeyring()) ?? {};
		keyring.channels ??= {};
		const held = keyring.channels[p.space];
		if (held?.key && rumor.pubkey !== this.id.pk && rumor.pubkey !== (held.owner ?? this.id.pk)) return;
		if (held?.key && (held.keyId ?? 1) >= keyId) return;
		// Wrapped by ourselves (another device): ownership stays; else the sender administers.
		keyring.channels[p.space] = { key: p.key, keyId, createdAt: Date.now(), owner: rumor.pubkey === this.id.pk ? held?.owner : rumor.pubkey };
		writeKeyring(keyring, this.id);
		log(`space "${p.name || p.space.slice(0, 8)}" key #${keyId} received from ${rumor.pubkey.slice(0, 8)}`);
		await this.onKeys();
	}

	/** A knock on a space administered here, with the requester's public profile so the owner can put a face to it. */
	private async keepJoinRequest(rumor: { pubkey: string; content: string }): Promise<void> {
		const p = JSON.parse(rumor.content) as { t?: string; space?: string };
		if (p.t !== "join-request" || !p.space || (await localVanished()).has(p.space)) return;
		const entry = (await readKeyring())?.channels?.[p.space];
		if (!entry?.key || (entry.owner && entry.owner !== this.id.pk)) return;
		let profile: { name?: string; picture?: string } = {};
		try {
			const newest = (await this.relay.query({ kinds: [0], authors: [rumor.pubkey], limit: 3 })).sort((a, b) => b.created_at - a.created_at)[0];
			if (newest) {
				const meta = JSON.parse(newest.content) as { name?: string; display_name?: string; picture?: string };
				profile = { name: meta.display_name || meta.name, picture: meta.picture };
			}
		} catch {
			/* no profile on the relay: the npub alone */
		}
		await recordJoinRequest({
			space: p.space,
			spaceName: (await spaceRoster(p.space)).name,
			requester: rumor.pubkey,
			requesterNpub: nip19.npubEncode(rumor.pubkey),
			name: profile.name,
			picture: profile.picture,
			at: Date.now(),
		});
		log(`join request for ${p.space.slice(0, 8)} from ${rumor.pubkey.slice(0, 8)}: awaiting approval in space settings`);
	}
}
