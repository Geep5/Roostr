/**
 * Live progress and live-line signals over the relay (kinds 25078, 25079).
 *
 * One event out per local publish, one in per relay event, over the relay
 * connection record sync holds (recordsync.ts). Best effort both ways: a
 * lost event is a missing line of progress (or an introduction the next
 * hello repeats), never retried. Relays echo our own events back; their ids
 * are skipped.
 */

import { finalizeEvent, nip44, verifyEvent, type Event, type EventTemplate, type Filter } from "nostr-tools";
import { mutate, type EphemeralHandlers } from "./api";
import { blindObjectId, type Identity } from "./identity";
import { blindShared, type SharedSpace } from "./shared-spaces";
import type { LiveEvent, LiveSignal } from "./types";

/**
 * Live progress in chats (core/live.odin): ephemeral (relays forward it,
 * never store it), same keys and h tags as the object's patches.
 */
const PROGRESS_KIND = 25078;
/**
 * Live-line signalling (core/signal.odin, rtc.ts): ephemeral like progress.
 * This account's devices: self-encrypted, untagged. A shared space's
 * members: its key and its stream tag.
 */
const SIGNAL_KIND = 25079;

// ── Live-line signals (SIGNAL_KIND) ──────────────────────────────
//
// Trust is the signer: our own key speaks for this account (scope "",
// whichever key sealed it - a viewer says hello in every scope it follows),
// another writer of a shared space for that space only.

/** The scope a relayed signal speaks for: "" this account, a space id, null nobody we listen to. */
function signalScope(pubkey: string, ownPk: string, space: Pick<SharedSpace, "spaceId"> | null): string | null {
	if (pubkey === ownPk) return "";
	return space ? space.spaceId : null;
}

/** Where a local signal goes: a hello in this account and every shared space (a viewer cannot know where a host runs), anything else in its viewer's scope. */
function signalScopes(signal: LiveSignal, space: string, shared: Iterable<string>): string[] {
	return signal.type === "hello" ? ["", ...shared] : [space];
}

/** One signal's relay envelope in a scope: self-encrypted and untagged, or under a shared space's key and stream tag. */
function signalTemplate(signal: LiveSignal, conversationKey: Uint8Array, space: Pick<SharedSpace, "convKey" | "spaceTag"> | null, createdAt: number): EventTemplate {
	return {
		kind: SIGNAL_KIND,
		created_at: createdAt,
		tags: space ? [["h", space.spaceTag]] : [],
		content: nip44.encrypt(JSON.stringify(signal), space ? space.convKey : conversationKey),
	};
}

/** Try the self key, then every shared space whose stream tag the event carries; a space's event counts only from one of its writers. */
function openEvent(event: Event, id: Identity, spaces: ReadonlyMap<string, SharedSpace>): { part: string; space: SharedSpace | null } | null {
	if (event.pubkey === id.pk) {
		try {
			return { part: nip44.decrypt(event.content, id.conversationKey), space: null };
		} catch {
			/* not self-encrypted */
		}
	}
	for (const space of spaces.values()) {
		if (!event.tags.some((tag) => tag[0] === "h" && tag[1] === space.spaceTag)) continue;
		try {
			const part = nip44.decrypt(event.content, space.convKey);
			// Writer gate: a viewer (or stranger holding a leaked key)
			// can encrypt valid events - drop anything not authored by
			// an allowed writer of this space.
			if (!space.writers.has(event.pubkey)) return null;
			return { part, space };
		} catch {
			/* next key */
		}
	}
	return null;
}

/** What a bridge reads from record sync's current shared-space view. */
export interface EphemeralScope {
	/** Shared spaces syncing under their space key, by space id. */
	spaces(): ReadonlyMap<string, SharedSpace>;
	/** The space owning an object ("" = this account's own). */
	spaceOf(objectId: string): string;
}

export class EphemeralBridge {
	private readonly id: Identity;
	private readonly scope: EphemeralScope;
	/** Hands a signed event to the relays; rejects when none took it. */
	private readonly send: (event: Event) => Promise<void>;
	private readonly sent = new Set<string>();

	constructor(id: Identity, scope: EphemeralScope, send: (event: Event) => Promise<void>) {
		this.id = id;
		this.scope = scope;
		this.send = send;
	}

	/**
	 * The daemon event stream's handlers (api.ts `subscribe`). Only this
	 * computer's own progress and signals leave; relayed ones never go back
	 * out. Progress its harness already handed every viewer over a direct
	 * line (relay:false) stays here too.
	 */
	readonly handlers: EphemeralHandlers = {
		live: (live, origin, relay) => {
			if (origin === "local" && relay) void this.relayProgress(live);
		},
		signal: (signal, origin, space) => {
			if (origin === "local") void this.relaySignal(signal, space);
		},
	};

	/** The live subscription: this account's events and every shared space's. Only ever now: no history to ask for. */
	filters(now = Math.floor(Date.now() / 1000)): Filter[] {
		const tags = [...this.scope.spaces().values()].map((space) => space.spaceTag);
		const out: Filter[] = [{ kinds: [PROGRESS_KIND, SIGNAL_KIND], authors: [this.id.pk], since: now }];
		if (tags.length > 0) out.push({ kinds: [PROGRESS_KIND, SIGNAL_KIND], "#h": tags, since: now });
		return out;
	}

	private async publish(template: EventTemplate): Promise<void> {
		const event = finalizeEvent(template, this.id.sk);
		if (this.sent.size >= 1024) this.sent.clear();
		this.sent.add(event.id);
		await this.send(event);
	}

	private async relayProgress(live: LiveEvent): Promise<void> {
		try {
			const space = this.scope.spaces().get(this.scope.spaceOf(live.object));
			await this.publish({
				kind: PROGRESS_KIND,
				created_at: Math.floor(Date.now() / 1000),
				tags: space ? [["h", blindShared(space.keyHex, live.object)], ["h", space.spaceTag]] : [["h", blindObjectId(this.id, live.object)]],
				content: nip44.encrypt(JSON.stringify(live), space ? space.convKey : this.id.conversationKey),
			});
		} catch {
			/* no relay took it: this line of progress stays local */
		}
	}

	private async relaySignal(signal: LiveSignal, space: string): Promise<void> {
		const spaces = this.scope.spaces();
		for (const scope of signalScopes(signal, space, spaces.keys())) {
			const shared = scope ? spaces.get(scope) : null;
			// A space this computer no longer holds a key for has nobody to reach.
			if (shared === undefined) continue;
			try {
				await this.publish(signalTemplate(signal, this.id.conversationKey, shared, Math.floor(Date.now() / 1000)));
			} catch {
				/* no relay took it: the viewer's next hello starts over */
			}
		}
	}

	/** One relay event of the live subscription: another device's progress or signal into the store. */
	async receive(event: Event): Promise<void> {
		if ((event.kind !== PROGRESS_KIND && event.kind !== SIGNAL_KIND) || this.sent.has(event.id) || !verifyEvent(event)) return;
		const opened = openEvent(event, this.id, this.scope.spaces());
		if (!opened) return;
		try {
			if (event.kind === PROGRESS_KIND) {
				await mutate("live_publish", { event: JSON.parse(opened.part), origin: "relay" });
				return;
			}
			const scope = signalScope(event.pubkey, this.id.pk, opened.space);
			if (scope === null) return;
			await mutate("signal_publish", { event: JSON.parse(opened.part), origin: "relay", ...(scope ? { space: scope } : {}) });
		} catch {
			/* not a valid payload, or the store is restarting */
		}
	}
}
