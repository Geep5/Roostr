/**
 * Agents tag people: "@Grant" in an agent's chat message marks the object as
 * waiting for that person (`tagged_people`: author id -> when, in ms). The app
 * counts those per space on the space's icon, and drops a person's entry once
 * they opened the chat, so reading it on one device clears it on all.
 *
 * The one person a harness knows by name is its account's own (profile.ts).
 */
import { API, apiFetch, fetchObject, queryAll, setField, str } from "./api";
import { readProfile } from "./profile";
import { mentions } from "./surfaces";

export const TAGGED_FIELD = "tagged_people";

export interface Person {
	/** The author id their own messages carry. */
	id: string;
	name: string;
}

const KNOWN_MS = 10 * 60_000;
let known: { person: Person | null; at: number } | undefined;

/** The account's person; null until their profile has a name. */
export async function accountPerson(): Promise<Person | null> {
	if (known && Date.now() - known.at < KNOWN_MS) return known.person;
	const [profile, settings] = await Promise.all([
		readProfile(),
		apiFetch(`${API}/api/settings`).then((res) => (res.ok ? (res.json() as Promise<{ authorId?: string }>) : {})),
	]);
	const name = (profile.name ?? "").trim();
	const id = (settings as { authorId?: string }).authorId ?? "";
	// A profile the relays did not answer keeps the name known before.
	const person = name && id ? { id, name } : (known?.person ?? null);
	known = { person, at: Date.now() };
	return person;
}

/** What an agent writes after "@" to tag them. */
export const firstName = (person: Person): string => person.name.split(/\s+/)[0];

/**
 * Whether `text` tags `person`, by full or first name. `agents` are the names
 * agents answer to: "@Grant Email Bot" tags that agent, never Grant.
 */
export function tagsPerson(text: string, person: Person, agents: string[]): boolean {
	let rest = text;
	for (const name of [...agents].sort((a, b) => b.length - a.length)) {
		if (!name) continue;
		rest = rest.replace(new RegExp(`@${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w])`, "gi"), " ");
	}
	return mentions(rest, person.name) || mentions(rest, firstName(person));
}

/** An agent posted `text` in the chat of `objectId`: mark the object for the person it tags. */
export async function notePeople(objectId: string, text: string): Promise<void> {
	if (!text.includes("@")) return;
	const person = await accountPerson();
	if (!person || !tagsPerson(text, person, [])) return;
	const agents = (await queryAll({ type: "agent" })).map((a) => str(a.fields, "name"));
	if (!tagsPerson(text, person, agents)) return;
	const entries = (await fetchObject(objectId)).fields[TAGGED_FIELD]?.mapValue?.entries ?? {};
	await setField(objectId, TAGGED_FIELD, { mapValue: { entries: { ...entries, [person.id]: { intValue: Date.now() } } } });
}
