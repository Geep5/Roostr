import { expect, test } from "bun:test";
import { withZone } from "./zone";

test("a query that counts days, in a group too, says this computer's clock and when it changes", () => {
	const before = process.env.TZ;
	process.env.TZ = "America/Los_Angeles";
	try {
		const plain = { type: "task", filters: [{ key: "done", condition: "equal", value: true }] };
		expect(withZone(plain)).toBe(plain);
		const { zone } = withZone({ filters: [{ operator: "or", nested: [{ key: "due", condition: "in", quickOption: "lastMonth" }] }] });
		expect(zone).toContainEqual([Date.UTC(2026, 2, 8, 10), -420]);
		expect(zone).toContainEqual([Date.UTC(2026, 10, 1, 9), -480]);
	} finally {
		if (before === undefined) delete process.env.TZ;
		else process.env.TZ = before;
	}
});
