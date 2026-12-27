import { describe, expect, test } from "bun:test";
import type { VanishedEntry } from "./api";
import type { Keyring } from "./shared-spaces";
import { mergeKeyrings } from "./space-keys";

const key = (c: string): string => c.repeat(64);
const none = new Map<string, VanishedEntry>();

describe("merging another device's keyring backup", () => {
	test("a space held nowhere here is added, and a newer keyId replaces the one held", () => {
		const local: Keyring = { channels: { rotated: { key: key("a"), keyId: 1 } } };
		const remote: Keyring = { channels: { rotated: { key: key("b"), keyId: 2 }, fresh: { key: key("c"), keyId: 1, owner: key("d") } } };
		expect(mergeKeyrings(local, remote, none)).toBe(2);
		expect(local.channels?.rotated).toEqual({ key: key("b"), keyId: 2 });
		expect(local.channels?.fresh?.owner).toBe(key("d"));
	});

	test("a stale backup never rolls a key back, and an equal keyId keeps the one held", () => {
		const local: Keyring = { channels: { s: { key: key("b"), keyId: 2 }, t: { key: key("e"), keyId: 1 } } };
		const remote: Keyring = { channels: { s: { key: key("a"), keyId: 1 }, t: { key: key("f"), keyId: 1 } } };
		expect(mergeKeyrings(local, remote, none)).toBe(0);
		expect(local.channels?.s?.key).toBe(key("b"));
		expect(local.channels?.t?.key).toBe(key("e"));
	});

	test("a deleted or left space and a malformed key stay out", () => {
		const local: Keyring = {};
		const gone = new Map<string, VanishedEntry>([["left", {} as VanishedEntry]]);
		const remote: Keyring = { channels: { left: { key: key("a"), keyId: 1 }, short: { key: "ab", keyId: 1 }, zero: { key: key("c"), keyId: 0 } } };
		expect(mergeKeyrings(local, remote, gone)).toBe(0);
		expect(local.channels).toEqual({});
	});
});
