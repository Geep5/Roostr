/**
 * The vault key's Nostr profile (kind 0): its name and picture. The app
 * reads and sets it through the harness (authserver.ts `/profile` - the
 * harness owns the key and the relay pool), and Roostr Ext's side panel
 * shows the person by it (pass-chat.ts `me`).
 */
import { SimplePool, finalizeEvent, getPublicKey } from "nostr-tools";

// Kind 0 is replaceable, so relays keep only the newest; the picture is a
// small data-URI.

export interface NostrProfile {
	picture?: string;
	name?: string;
	[key: string]: unknown;
}

async function identityKey(): Promise<{ sk: Uint8Array; pk: string; relays: string[] } | null> {
	const root = process.env.GLON_DATA ?? `${process.env.HOME}/.glon`;
	try {
		const parsed = (await Bun.file(`${root}/nostr.json`).json()) as { privkey?: string; relays?: string[] };
		if (!parsed.privkey || parsed.privkey.length !== 64) return null;
		const sk = Uint8Array.from(Buffer.from(parsed.privkey, "hex"));
		return { sk, pk: getPublicKey(sk), relays: parsed.relays ?? [] };
	} catch {
		return null;
	}
}

export async function readProfile(): Promise<NostrProfile> {
	const key = await identityKey();
	if (!key || key.relays.length === 0) return {};
	const pool = new SimplePool();
	try {
		const events = await pool.querySync(key.relays, { kinds: [0], authors: [key.pk] });
		events.sort((a, b) => b.created_at - a.created_at);
		return events[0] ? ((JSON.parse(events[0].content) as NostrProfile) ?? {}) : {};
	} catch {
		return {};
	} finally {
		try {
			pool.close(key.relays);
		} catch {
			/* closed */
		}
	}
}

export async function writeProfile(patch: NostrProfile): Promise<NostrProfile> {
	const key = await identityKey();
	if (!key || key.relays.length === 0) throw new Error("no key or relays");
	const next: NostrProfile = { ...(await readProfile()), ...patch };
	for (const [k, v] of Object.entries(next)) if (v === undefined || v === "") delete next[k];
	const pool = new SimplePool();
	try {
		const event = finalizeEvent(
			{ kind: 0, created_at: Math.floor(Date.now() / 1000), tags: [], content: JSON.stringify(next) },
			key.sk,
		);
		await Promise.any(pool.publish(key.relays, event));
		return next;
	} finally {
		try {
			pool.close(key.relays);
		} catch {
			/* closed */
		}
	}
}
