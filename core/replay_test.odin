#+build !js
package core

import "core:encoding/hex"
import "core:encoding/json"
import "core:slice"
import "core:strings"
import "core:testing"

@(test)
replay_legacy_fixture_parity :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	fixtures_value, parse_err := json.parse(#load("replay_fixtures.json"), parse_integers = true)
	testing.expect(t, parse_err == nil, "replay fixtures must parse")
	if parse_err != nil do return
	fixtures, fixtures_ok := fixtures_value.(json.Array)
	testing.expect(t, fixtures_ok)
	if !fixtures_ok do return
	for fixture in fixtures {
		name := json_str(fixture, "name")
		expected, _ := json_field(fixture, "expected")
		wire_changes, _ := json_field(fixture, "changes")
		// Twice over the same decoded models: layout width normalization must not modify source snapshot fields.
		items := wire_changes.(json.Array)
		changes := make([]Change, len(items))
		for item, i in items {
			change, ok := change_from_json(item)
			testing.expect(t, ok, name)
			changes[i] = change
		}
		for _ in 0..<2 {
			state, ok := compute_state(changes)
			native: json.Value
			if ok do native = object_to_json_value(&state)
			testing.expect(t, string(marshal(native)) == string(marshal(expected)), name)
		}

		// Input order is not replay order. Reversing the transport batch must
		// preserve FIFO Kahn ordering and timestamp-selected snapshots.
		slice.reverse(changes)
		state, ok := compute_state(changes)
		reversed: json.Value
		if ok do reversed = object_to_json_value(&state)
		testing.expect(t, string(marshal(reversed)) == string(marshal(expected)), name)
	}
}

// A checkpoint built from any ancestry-closed prefix, replayed with the
// remaining tail, must reproduce the full replay: state and heads. Legacy in-DAG snapshots are excluded: a checkpoint seeds
// the state, so a later Change.snapshot in the tail is replayed as ops.
@(test)
replay_checkpoint_parity :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	fixtures_value, parse_err := json.parse(#load("replay_fixtures.json"), parse_integers = true)
	testing.expect(t, parse_err == nil, "replay fixtures must parse")
	if parse_err != nil do return
	fixtures := fixtures_value.(json.Array)
	covered_fixtures := 0
	continued_prefixes := 0
	for fixture in fixtures {
		name := json_str(fixture, "name")
		items := json_array(fixture, "changes")
		changes := make([]Change, len(items))
		legacy := false
		for item, i in items {
			change, ok := change_from_json(item)
			testing.expect(t, ok, name)
			legacy ||= change.has_snapshot
			changes[i] = change
		}
		if legacy || len(changes) < 2 do continue
		covered_fixtures += 1
		full, full_ok := compute_state(changes)
		if !full_ok do continue
		expected := string(marshal(object_to_json_value(&full)))

		sorted := topo_sort(changes)
		for k in 1 ..< len(sorted) {
			prefix := make([]Change, k)
			for c, i in sorted[:k] do prefix[i] = c^
			tail := make([]Change, len(sorted) - k)
			for c, i in sorted[k:] do tail[i] = c^
			// Transport order is not replay order.
			slice.reverse(tail)

			partial, pok := compute_state(prefix)
			testing.expect(t, pok, name)
			cp := checkpoint_build(&partial, prefix, 1)
			bytes := encode_checkpoint(cp)
			decoded, dok := decode_checkpoint(bytes)
			testing.expect(t, dok, name)
			testing.expect(t, len(decoded.covered_ids) == k, name)

			// Without the covered originals the tail either provably continues
			// the covered run (same state and heads as full history) or is held
			// back (the checkpoint's own state) - never a merge no full replay
			// would produce. The full-history replay always matches.
			continues := checkpoint_tail_continues(tail, &decoded)
			if continues do continued_prefixes += 1
			expected_partial := expected
			expected_heads := string(marshal(heads_json(full.heads)))
			if !continues {
				alone, _ := compute_state(nil, checkpoint = &decoded)
				expected_partial = string(marshal(object_to_json_value(&alone)))
				expected_heads = string(marshal(heads_json(alone.heads)))
			}
			resumed, rok := compute_state(tail, checkpoint = &decoded)
			testing.expect(t, rok, name)
			testing.expectf(t, string(marshal(object_to_json_value(&resumed))) == expected_partial, "%s: prefix %d state", name, k)
			testing.expectf(t, string(marshal(heads_json(resumed.heads))) == expected_heads, "%s: prefix %d heads", name, k)

			// Covered changes handed back alongside the tail are skipped, not replayed twice.
			resumed_all, aok := compute_state(changes, checkpoint = &decoded)
			testing.expect(t, aok, name)
			testing.expectf(t, string(marshal(object_to_json_value(&resumed_all))) == expected, "%s: prefix %d with covered", name, k)
		}
	}
	testing.expect(t, covered_fixtures > 0, "fixtures without legacy snapshots must exist")
	testing.expect(t, continued_prefixes > 0, "ordinary prefixes continue exactly")
}

heads_json :: proc(heads: [dynamic]string) -> json.Value {
	out := make([dynamic]json.Value)
	for h in heads do append(&out, json.String(h))
	return json.Array(out)
}

// Two devices fork after the checkpoint: the checkpoint-only device must see
// both branches as tail and report both heads, exactly like a full-history one.
@(test)
replay_checkpoint_concurrent_branches :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	changes_json, perr := json.parse(`[
		{"id":"0101","objectId":"o","parentIds":[],"ops":[{"objectCreate":{"typeKey":"page"}}],"timestamp":1,"author":"a"},
		{"id":"0202","objectId":"o","parentIds":["0101"],"ops":[{"fieldSet":{"key":"base","value":{"intValue":1}}}],"timestamp":2,"author":"a"},
		{"id":"0303","objectId":"o","parentIds":["0202"],"ops":[{"fieldSet":{"key":"left","value":{"intValue":3}}}],"timestamp":3,"author":"a"},
		{"id":"0404","objectId":"o","parentIds":["0202"],"ops":[{"fieldSet":{"key":"right","value":{"intValue":4}}}],"timestamp":4,"author":"b"}
	]`, parse_integers = true)
	testing.expect(t, perr == nil)
	items := changes_json.(json.Array)
	changes := make([]Change, len(items))
	for item, i in items do changes[i], _ = change_from_json(item)

	full, _ := compute_state(changes)
	prefix, _ := compute_state(changes[:2])
	cp := checkpoint_build(&prefix, changes[:2], 1)
	// A device that only ever saw the checkpoint and the two forks.
	resumed, ok := compute_state(changes[2:], checkpoint = &cp)
	testing.expect(t, ok)
	testing.expect(t, string(marshal(object_to_json_value(&resumed))) == string(marshal(object_to_json_value(&full))))
	testing.expect(t, len(resumed.heads) == 2 && resumed.heads[0] == "0303" && resumed.heads[1] == "0404", "both forks are heads")
	// A device that saw only one fork keeps the checkpoint head out: 0303 built on it.
	one, _ := compute_state(changes[2:3], checkpoint = &cp)
	testing.expect(t, len(one.heads) == 1 && one.heads[0] == "0303")
	// No tail at all: the checkpoint's heads are the heads.
	none, nok := compute_state(nil, checkpoint = &cp)
	testing.expect(t, nok && len(none.heads) == 1 && none.heads[0] == "0202")

	left_state, _ := compute_state(changes[:3])
	right_changes := []Change{changes[0], changes[1], changes[3]}
	right_state, _ := compute_state(right_changes)
	right := checkpoint_build(&right_state, right_changes, 3)
	// Replay under the other fork's checkpoint: the closed history this
	// replica holds is real; the checkpoint is another branch and is ignored.
	held, hok := compute_state(changes[:3], checkpoint = &right)
	testing.expect(t, hok)
	testing.expect(t, string(marshal(object_to_json_value(&held))) == string(marshal(object_to_json_value(&left_state))), "held closed history wins over an unrelated checkpoint")
	// Missing a parent, the same replica cannot stand on its own: the checkpoint stands alone.
	orphaned, ook := compute_state(changes[2:3], checkpoint = &right)
	testing.expect(t, ook && string(marshal(object_to_json_value(&orphaned))) == string(marshal(object_to_json_value(&right_state))))
}

// Kahn order is not stable under extension: a concurrent change with a
// smaller id that arrives AFTER the checkpoint sorts before covered changes in
// a full replay. A full-history peer detects this (checkpoint_is_prefix) and
// replays from genesis; a peer without the covered originals cannot prove the
// order (checkpoint_tail_continues) and shows the checkpoint state alone
// rather than a merge no full replay would produce.
@(test)
replay_checkpoint_detects_late_concurrent_change :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	changes_json, perr := json.parse(`[
		{"id":"0101","objectId":"o","parentIds":[],"ops":[{"objectCreate":{"typeKey":"page"}}],"timestamp":1,"author":"a"},
		{"id":"0909","objectId":"o","parentIds":["0101"],"ops":[{"fieldSet":{"key":"winner","value":{"stringValue":"covered"}}}],"timestamp":2,"author":"a"},
		{"id":"0505","objectId":"o","parentIds":["0101"],"ops":[{"fieldSet":{"key":"winner","value":{"stringValue":"late"}}}],"timestamp":3,"author":"b"}
	]`, parse_integers = true)
	testing.expect(t, perr == nil)
	items := changes_json.(json.Array)
	changes := make([]Change, len(items))
	for item, i in items do changes[i], _ = change_from_json(item)

	before, _ := compute_state(changes[:2])
	cp := checkpoint_build(&before, changes[:2], 1)
	testing.expect(t, checkpoint_is_prefix(changes[:2], &cp))
	// 0505 < 0909 lexicographically: the full replay applies it first, so
	// "covered" wins there; the tail does not continue the covered run.
	testing.expect(t, !checkpoint_is_prefix(changes, &cp), "late smaller id breaks the prefix")
	testing.expect(t, !checkpoint_tail_continues(changes[2:], &cp), "a smaller concurrent id cannot continue the run")
	full, _ := compute_state(changes)
	resumed, _ := compute_state(changes[2:], checkpoint = &cp)
	full_winner, _ := fields_get(full.fields, "winner")
	resumed_winner, _ := fields_get(resumed.fields, "winner")
	testing.expect(t, full_winner.str == "covered" && resumed_winner.str == "covered", "the checkpoint stands alone instead of a wrong merge")
	testing.expect(t, len(resumed.heads) == 1 && resumed.heads[0] == "0909", "the unapplied tail is not a head yet")
	// A full-history peer holding the same checkpoint replays from genesis.
	with_cp, _ := compute_state(changes, checkpoint = &cp)
	with_winner, _ := fields_get(with_cp.fields, "winner")
	testing.expect(t, with_winner.str == "covered" && len(with_cp.heads) == 2)
	// The next checkpoint, built from full history, heals a checkpoint-only peer.
	next := checkpoint_build(&full, changes, 2)
	healed, _ := compute_state(nil, checkpoint = &next)
	healed_winner, _ := fields_get(healed.fields, "winner")
	testing.expect(t, healed_winner.str == "covered")
	// A tail that builds on the checkpoint's head does continue it.
	after_json, _ := json.parse(`[{"id":"0303","objectId":"o","parentIds":["0909"],"ops":[{"fieldSet":{"key":"winner","value":{"stringValue":"after"}}}],"timestamp":4,"author":"a"}]`, parse_integers = true)
	after, _ := change_from_json(after_json.(json.Array)[0])
	testing.expect(t, checkpoint_tail_continues([]Change{after}, &cp))
	extended, _ := compute_state([]Change{after}, checkpoint = &cp)
	extended_winner, _ := fields_get(extended.fields, "winner")
	testing.expect(t, extended_winner.str == "after" && len(extended.heads) == 1 && extended.heads[0] == "0303")
}

/**
 * Fold a state replayed from genesis and the complete changes that produced
 * it into a checkpoint. `changes` must be exactly the closed set `state` was
 * computed from (dag_closed, no checkpoint seed); anything else makes
 * covered_ids lie. Only tests make checkpoints: an older store left them.
 */
checkpoint_build :: proc(state: ^Object_State, changes: []Change, now_ms: i64, allocator := context.allocator) -> Checkpoint {
	cp: Checkpoint
	cp.object_id = strings.clone(state.id, allocator)
	cp.created_at = now_ms
	cp.head_ids = make([dynamic][]byte, 0, len(state.heads), allocator)
	for h in state.heads {
		raw, ok := hex.decode(transmute([]byte)h, allocator)
		if ok do append(&cp.head_ids, raw)
	}
	sorted := topo_sort(changes, context.temp_allocator)
	defer delete(sorted)
	cp.covered_ids = make([dynamic][]byte, 0, len(sorted), allocator)
	for c in sorted do append(&cp.covered_ids, slice.clone(c.id, allocator))
	cp.state = Snapshot{
		id         = cp.object_id,
		type_key   = strings.clone(state.type_key, allocator),
		fields     = slice.clone_to_dynamic(state.fields[:], allocator),
		blocks     = slice.clone_to_dynamic(state.blocks[:], allocator),
		deleted    = state.deleted,
		created_at = state.created_at,
		updated_at = state.updated_at,
	}
	return cp
}
