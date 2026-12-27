/**
 * Upgrading a data folder from before records. fixtures/old-store.tgz was
 * written by the last store that kept changes and bases (GLON_RECORDS=0,
 * December 2026): two spaces, pages with blocks, tables and chats, binned
 * and vanished objects, checkpoints, chains of bases, edits never sent, and
 * two objects (`n5`, `n11`) edited offline on a base another computer has
 * replaced since. Its expected.json is what that store itself answered once
 * it had rebased those two. Binaries: recordsync-fixture.ts.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generateSecretKey, getPublicKey } from "nostr-tools";
import { blindObjectId, type Identity } from "./identity";
import { PATCH_KIND } from "./recordsync";
import { binaries, Device, fixtureRunnable, startRelay, waitFor, type LocalRelay } from "./recordsync-fixture";
import { CursorRelay } from "./relay-cursor";

const FIXTURE = resolve(import.meta.dir, "../../fixtures/old-store.tgz");
const OLD = ["changes", "bases", "checkpoints"];

interface Expected {
	/** Object ids by the name the test uses. */
	ids: Record<string, string>;
	/** /api/query rows, binned ones included, and /api/objects/<id> of each. */
	rows: Record<string, unknown>;
	objects: Record<string, unknown>;
	vanished: Array<{ objectId: string; at: number }>;
}

const root = mkdtempSync(join(tmpdir(), "old-store-"));
const sk = generateSecretKey();
const pk = getPublicKey(sk);
const started: Device[] = [];
let relay: LocalRelay;
let bin: string;

function unpack(name: string): { device: Device; expected: Expected } {
	const device = new Device(root, name, Buffer.from(sk).toString("hex"), relay, { GLON_RECORD_PACK_BUILDER: name === "peer" ? "1" : "0", GLON_RECORD_PACK_CHECK_MS: "500" });
	started.push(device);
	expect(Bun.spawnSync(["tar", "xzf", FIXTURE, "-C", device.data]).exitCode).toBe(0);
	return { device, expected: JSON.parse(readFileSync(join(device.data, "expected.json"), "utf8")) as Expected };
}

/** Every file of the old layout with its contents' hash and mtime. */
function oldFiles(data: string): string[] {
	return OLD.flatMap((kind) => (readdirSync(join(data, kind), { recursive: true }) as string[]).sort().map((name) => {
		const path = join(data, kind, name);
		const stat = statSync(path);
		return stat.isDirectory() ? `${kind}/${name}/` : `${kind}/${name} ${Bun.hash(readFileSync(path))} ${stat.mtimeMs}`;
	}));
}

const query = async (device: Device): Promise<Record<string, unknown>> => {
	const { records } = await device.json<{ records: Array<{ id: string }> }>("/api/query", { includeDeleted: true, limit: 100_000 });
	return Object.fromEntries(records.map((row) => [row.id, row]));
};

describe.skipIf(!fixtureRunnable)("a data folder from before records", () => {
	beforeAll(async () => {
		const { odinBin, relayBin } = binaries(root);
		bin = odinBin;
		relay = await startRelay(root, relayBin, pk);
	}, 180_000);

	afterAll(async () => {
		for (const device of started) await device.stop();
		relay?.proc.kill();
		rmSync(root, { recursive: true, force: true });
	});

	test("opens with every object as the old store showed it, its files untouched", async () => {
		const { device, expected } = unpack("opened");
		const before = oldFiles(device.data);
		await device.startDaemon(bin);
		// This computer's own device record is written at start: not the folder's.
		const own = `__device__:${readFileSync(join(device.data, "device-id"), "utf8").trim()}`;
		const rows = await query(device);
		delete rows[own];
		expect(Object.keys(rows).sort()).toEqual(Object.keys(expected.rows).sort());
		expect(rows).toEqual(expected.rows);
		for (const [id, want] of Object.entries(expected.objects)) expect(await device.json<unknown>(`/api/objects/${id}`)).toEqual(want);
		const vanished = (await device.json<{ vanished: Expected["vanished"] }>("/api/vanished")).vanished;
		expect(vanished.sort((a, b) => (a.objectId < b.objectId ? -1 : 1))).toEqual(expected.vanished);
		expect(oldFiles(device.data)).toEqual(before);
	}, 60_000);

	test("sends only what was never sent, after catching up: later edits win, vanished objects stay gone, binned ones stay binned", async () => {
		// The account's other computer: it has all but the edits that were never sent.
		const { device: peer, expected: { ids } } = unpack("peer");
		for (const object of readdirSync(join(peer.data, "changes"))) {
			const dir = join(peer.data, "changes", object);
			const files = readdirSync(dir);
			for (const file of files) if (file.endsWith(".local") && !files.includes(file.replace(".local", ".published"))) rmSync(join(dir, file.replace(".local", ".pb")));
		}
		await peer.startDaemon(bin);
		expect((await peer.fetch(`/api/objects/${ids.fresh}`)).status).toBe(404);
		await peer.mutate({ action: "set_field", object_id: ids.n10, key: "name", value: { stringValue: "renamed later" } });
		await peer.mutate({ action: "vanish", object_id: ids.n5 });
		await peer.mutate({ action: "delete", object_id: ids.n11 });
		peer.startSync();
		await waitFor("the peer's pack", async () => peer.syncLog.includes("announced"));

		const { device } = unpack("upgraded");
		await device.startDaemon(bin);
		const unsent = await device.json<{ items: Array<{ objectId: string }> }>("/api/records/journal");
		expect(unsent.items.map((item) => item.objectId)).toContain(ids.n5);
		const known = new Set(unsent.items.map((item) => item.objectId));
		// From here on what it writes itself goes out too (its own device record).
		const reader = new CursorRelay(relay.url);
		const patches = async () => (await reader.query([{ kinds: [PATCH_KIND], authors: [pk] }])).events.map(({ event }) => event);
		const before = new Set((await patches()).map((event) => event.id));
		device.startSync();
		await waitFor("the unsent edits to arrive", async () => (await peer.field(ids.fresh, "name")) === "Never sent at all" && (await device.json<{ journal: number }>("/api/records/status")).journal === 0);

		const tag = (id: string) => blindObjectId({ sk } as Identity, id);
		const sent = new Set((await patches()).filter((event) => !before.has(event.id)).map((event) => event.tags.find((t) => t[0] === "h")![1]));
		reader.shutdown();
		expect(sent.has(tag(ids.n5))).toBe(false);
		expect(sent.has(tag(ids.n0))).toBe(false);
		for (const id of ["fresh", "n3", "n10", "n11"]) expect(sent.has(tag(ids[id]))).toBe(true);
		expect(sent.size).toBeLessThanOrEqual(known.size); // n5 stays home, its device record joins

		interface Shown { deleted?: boolean; fields: Record<string, { stringValue?: string }>; blocks: Array<{ id: string }> }
		for (const side of [device, peer]) {
			const shown = (id: string) => side.json<Shown>(`/api/objects/${id}`);
			expect((await side.fetch(`/api/objects/${ids.n5}`)).status).toBe(404);
			expect((await shown(ids.n10)).fields.name.stringValue).toBe("renamed later");
			expect((await shown(ids.n10)).blocks.map((block) => block.id)).toContain("u1");
			const binned = await shown(ids.n11);
			expect(binned.deleted).toBe(true);
			expect(binned.fields.name.stringValue).toBe("offline n11");
			expect(binned.fields.extra.stringValue).toBe("theirs");
			expect((await shown(ids.n3)).deleted).toBe(true);
		}
	}, 90_000);
});
