/**
 * This computer's clock, for queries that count in days: dates are stored as
 * local midnights, so the engine cuts "today" and "last month" where this
 * computer does (`zone_of` in core/query.odin; the app's is roostr-core's zone.rs).
 */

const DAY_MS = 86_400_000;

/** The query with the clock (`zone`) when one of its filters has a range of days. */
export function withZone(body: Record<string, unknown>): Record<string, unknown> {
	return countsDays(body.filters) ? { ...body, zone: zoneSteps(Date.now()) } : body;
}

function countsDays(rules: unknown): boolean {
	return Array.isArray(rules) && rules.some((r: unknown) => typeof r === "object" && r !== null && ("quickOption" in r || ("nested" in r && countsDays(r.nested))));
}

/** `[[from_ms, offset_min], ...]`: the offset five years ago, then each change until the end of next year. */
export function zoneSteps(now: number): Array<[number, number]> {
	const offset = (ms: number) => -new Date(ms).getTimezoneOffset();
	let at = now - 5 * 366 * DAY_MS;
	const steps: Array<[number, number]> = [[at, offset(at)]];
	for (; at < now + 2 * 366 * DAY_MS; at += 7 * DAY_MS) {
		const last = steps[steps.length - 1][1];
		if (offset(at + 7 * DAY_MS) === last) continue;
		let [before, after] = [at, at + 7 * DAY_MS];
		while (after - before > 1) {
			const middle = before + Math.floor((after - before) / 2);
			if (offset(middle) === last) before = middle;
			else after = middle;
		}
		steps.push([after, offset(after)]);
	}
	return steps;
}
