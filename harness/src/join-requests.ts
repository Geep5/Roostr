/**
 * Join requests: a join link (r2, no key inside) lets anyone SEND a request; it lands
 * here as a gift wrap and waits for the owner's explicit approval in
 * space settings. Own file so UI clears never race the sync state.
 */

import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { nip19, SimplePool } from "nostr-tools";
import { wrapEvent } from "nostr-tools/nip59";
import { dataRoot, loadIdentity } from "./identity";

/** The rumor kind of a join request inside its NIP-59 gift wrap. */
export const JOINREQ_RUMOR_KIND = 24892;

export interface JoinRequest {
	/** "spaceId/requesterHex" - stable dedupe key. */
	key: string;
	space: string;
	spaceName: string;
	requester: string;
	requesterNpub: string;
	/** kind-0 profile at request time, when the relays had one. */
	name?: string;
	picture?: string;
	at: number;
}

export interface SpaceJoinLink {
	v: 2;
	t: "space-join";
	space: string;
	name?: string;
	owner: string;
	relays: string[];
}

/** Send the same NIP-59 request as the app, using only the service identity. */
export async function sendJoinRequest(input: SpaceJoinLink): Promise<void> {
	if (!input || typeof input !== "object" || input.v !== 2 || input.t !== "space-join") throw new Error("Invalid space join link");
	if (typeof input.space !== "string" || !/^[A-Za-z0-9_-]{1,256}$/.test(input.space)) throw new Error("Invalid space id in join link");
	if (input.name !== undefined && typeof input.name !== "string") throw new Error("Invalid space name in join link");
	if (typeof input.owner !== "string") throw new Error("Invalid owner npub in join link");
	let ownerHex: string;
	try {
		const owner = nip19.decode(input.owner.trim());
		if (owner.type !== "npub") throw new Error("Expected npub");
		ownerHex = owner.data;
	} catch {
		throw new Error("Invalid owner npub in join link");
	}
	if (!Array.isArray(input.relays) || input.relays.length > 32) throw new Error("Invalid relay list in join link");
	const identity = await loadIdentity();
	if (!identity) throw new Error("No local identity configured");
	const relays = new Set<string>();
	for (const value of input.relays.length > 0 ? input.relays : identity.relays) {
		if (typeof value !== "string" || value.length > 2048) throw new Error("Invalid relay URL in join link");
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			throw new Error("Invalid relay URL in join link");
		}
		if ((url.protocol !== "wss:" && url.protocol !== "ws:") || !url.hostname || url.username || url.password || url.hash) throw new Error("Relay URL must use ws or wss without credentials or fragments");
		relays.add(url.toString());
	}
	if (relays.size === 0) throw new Error("No relays configured for the join request");
	const targets = [...relays];
	const pool = new SimplePool();
	try {
		const wrap = wrapEvent(
			{ kind: JOINREQ_RUMOR_KIND, tags: [], content: JSON.stringify({ t: "join-request", space: input.space }) },
			identity.sk,
			ownerHex,
		);
		await Promise.any(pool.publish(targets, wrap));
	} finally {
		pool.close(targets);
	}
}

function joinReqPath(): string {
	return `${dataRoot()}/join-requests.json`;
}

export async function listJoinRequests(): Promise<JoinRequest[]> {
	try {
		const parsed = (await Bun.file(joinReqPath()).json()) as { requests?: JoinRequest[] };
		return parsed.requests ?? [];
	} catch {
		return [];
	}
}

async function writeJoinRequests(requests: JoinRequest[]): Promise<void> {
	const tmp = `${joinReqPath()}.tmp`;
	mkdirSync(dataRoot(), { recursive: true });
	writeFileSync(tmp, JSON.stringify({ requests }));
	renameSync(tmp, joinReqPath());
}

export async function clearJoinRequest(key: string): Promise<void> {
	await writeJoinRequests((await listJoinRequests()).filter((r) => r.key !== key));
}

export async function recordJoinRequest(r: Omit<JoinRequest, "key">): Promise<void> {
	const key = `${r.space}/${r.requester}`;
	const rest = (await listJoinRequests()).filter((x) => x.key !== key);
	rest.push({ ...r, key });
	await writeJoinRequests(rest);
}
