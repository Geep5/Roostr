/** An agent's "@Grant" tags the person, and an agent whose name starts the same never does. */
import { expect, test } from "bun:test";
import { tagsPerson } from "./people";

const grant = { id: "author-1", name: "Grant Farwell" };
const agents = ["Grant Email Bot", "Yardy Dev"];

test("a person is tagged by first or full name", () => {
	expect(tagsPerson("@Grant ready for you to review", grant, agents)).toBe(true);
	expect(tagsPerson("Done. @grant farwell, have a look", grant, agents)).toBe(true);
	expect(tagsPerson("Grant asked for this", grant, agents)).toBe(false);
	expect(tagsPerson("@Grantham is a town", grant, agents)).toBe(false);
});

test("an agent whose name starts with theirs is not them", () => {
	expect(tagsPerson("@Grant Email Bot can you check?", grant, agents)).toBe(false);
	expect(tagsPerson("@Grant Email Bot is done, @Grant please look", grant, agents)).toBe(true);
});
