#+build !js
package core

import "core:encoding/json"
import "core:testing"

/** `changes`, each committed as a host commits it: its patch, merged into the record. */
committed :: proc(t: ^testing.T, changes: []Change, name: string) -> Record {
	record := Record{object_id = changes[0].object_id}
	for &c, i in changes {
		patch, ok := record_patch_for_change(i > 0 ? &record : nil, &c, stamp_from_ms(c.timestamp + i64(i), 1))
		testing.expect(t, ok, name)
		merged, mok := record_apply_patch(record, patch)
		testing.expect(t, mok, name)
		record = merged
	}
	return record
}

// What the block operations do to an object: applied to its state, and
// committed one by one into its record.
@(test)
changes_leave_what_the_fixtures_say :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	fixtures, parse_err := json.parse(#load("replay_fixtures.json"), parse_integers = true)
	testing.expect(t, parse_err == nil, "replay fixtures must parse")
	through_records := 0
	for fixture in fixtures.(json.Array) {
		name := json_str(fixture, "name")
		items := json_array(fixture, "changes")
		changes := make([]Change, len(items))
		for item, i in items do changes[i], _ = change_from_json(item)
		// The first change can bring the object it starts from.
		seed: ^Snapshot
		rest := changes
		if changes[0].has_snapshot do seed, rest = &changes[0].snapshot, changes[1:]
		in_order := make([]^Change, len(rest))
		for &c, i in rest do in_order[i] = &c
		want := shown(json_field(fixture, "expected") or_else nil)
		// Twice over the same models: normalizing column widths must not modify the seed.
		for _ in 0 ..< 2 {
			state := Object_State{id = changes[0].object_id}
			testing.expect(t, replay_apply(&state, seed, in_order, 0), name)
			got := shown(object_to_json_value(&state))
			testing.expectf(t, got == want, "%s\n got: %s\nwant: %s", name, got, want)
		}
		// A record gives a block one place: the graph that repeats one can't come out the same.
		if seed != nil || name == "legacy child root serialized once even when repeated under later parent; UI hides custom binary data" do continue
		record := committed(t, changes, name)
		view := record_view(record)
		view.updated_at = changes[len(changes) - 1].timestamp // the stamps are apart by design here
		// Made again, an object keeps the date it was first made.
		expected, _ := json_field(fixture, "expected")
		got, left := shown(object_to_json_value(&view), "createdAt"), shown(expected, "createdAt")
		testing.expectf(t, got == left, "%s, committed\n got: %s\nwant: %s", name, got, left)
		through_records += 1
	}
	testing.expect(t, through_records >= 4)
}

/** An object as the API shows it, without the version it is at and `less`. */
@(private = "file")
shown :: proc(v: json.Value, less := "") -> string {
	o := json.clone_value(v)
	delete_key(&o.(json.Object), "heads")
	delete_key(&o.(json.Object), less)
	return string(marshal(o))
}
