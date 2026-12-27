#+build !js
#+feature dynamic-literals
package core

import "core:encoding/base64"
import "core:encoding/json"
import "core:fmt"
import "core:slice"
import "core:testing"

// Reading a store from before records: which held changes replay on the
// current base, and the rebase of this device's own. Changes are built as
// content-addressed protobuf changes exactly like that store's; `fold` makes
// a base as its compaction did.

@(private = "file")
OBJ :: "obj-1"
@(private = "file")
mk :: proc(parents: []Change, ts: i64, ops: ..Operation) -> Change {
	c := Change{object_id = OBJ, timestamp = ts, author = "t"}
	c.parent_ids = make([dynamic][]byte, context.temp_allocator)
	for p in parents do append(&c.parent_ids, p.id)
	c.ops = make([dynamic]Operation, context.temp_allocator)
	append(&c.ops, ..ops)
	digest := sha256(encode_change(c, true, context.temp_allocator))
	c.id = slice.clone(digest[:], context.temp_allocator)
	return c
}

@(private = "file")
create :: proc() -> Operation { return Operation{kind = .Object_Create, type_key = "page"} }

@(private = "file")
set :: proc(key, value: string) -> Operation { return Operation{kind = .Field_Set, key = key, value = string_value(value)} }

@(private = "file")
add :: proc(id, target: string, position: i64 = POS_BOTTOM) -> Operation {
	b := Block{id = id, children_ids = make([dynamic]string, context.temp_allocator)}
	return Operation{kind = .Block_Add, block = b, target_id = target, position = target == "" ? POS_NONE : position}
}

@(private = "file")
remove :: proc(id: string) -> Operation { return Operation{kind = .Block_Remove, block_id = id} }

@(private = "file")
on :: proc(c: Change, base: Checkpoint) -> Delta { return Delta{change = c, b = base.base_hash, tagged = true} }

@(private = "file")
pre :: proc(c: Change) -> Delta { return Delta{change = c} }

/** Raw ids of changes this device wrote (the host's own markers). */
@(private = "file")
owned :: proc(cs: ..Change) -> map[string]bool {
	out := make(map[string]bool, allocator = context.temp_allocator)
	for c in cs do out[string(c.id)] = true
	return out
}

@(private = "file")
fold :: proc(t: ^testing.T, bases: []Checkpoint, deltas: []Delta, now: i64) -> Checkpoint {
	cls := base_classify(bases, deltas, nil, nil, context.temp_allocator)
	live := deltas_of(deltas, cls, .Live, context.temp_allocator)
	state, _, ok := base_replay(bases, deltas)
	testing.expect(t, ok, "folds")
	cp := checkpoint_build(&state, live, now, context.temp_allocator)
	cp.epoch = 1
	if cls.current >= 0 {
		cp.epoch = bases[cls.current].epoch + 1
		cp.prev_base = slice.clone(bases[cls.current].base_hash[:], context.temp_allocator)
	}
	decoded, dok := decode_checkpoint(encode_checkpoint(cp, context.temp_allocator), context.temp_allocator)
	testing.expect(t, dok, "the base decodes")
	return decoded
}

/** What the device shows: the current base and its live changes, or every change with no base. */
@(private = "file")
base_replay :: proc(bases: []Checkpoint, deltas: []Delta) -> (state: Object_State, has: bool, ok: bool) {
	cls := base_classify(bases, deltas, nil, nil, context.temp_allocator)
	live := deltas_of(deltas, cls, .Live, context.temp_allocator)
	if cls.current >= 0 do state, ok = state_from_base(&bases[cls.current], live, context.temp_allocator)
	else do state, ok = compute_state(live, context.temp_allocator)
	return state, true, ok
}

@(private = "file")
class_of :: proc(cls: Classification, deltas: []Delta, c: Change) -> Delta_Class {
	for d, i in deltas do if string(d.change.id) == string(c.id) do return cls.classes[i]
	return .Stale
}

@(private = "file")
render :: proc(t: ^testing.T, bases: []Checkpoint, deltas: []Delta) -> string {
	state, has, ok := base_replay(bases, deltas)
	testing.expect(t, has && ok, "replay from base")
	return string(object_to_json(&state, context.temp_allocator))
}

@(private = "file")
field :: proc(state: Object_State, key: string) -> string {
	v, _ := fields_get(state.fields, key)
	return v.str
}

@(private = "file")
history :: proc() -> (c1, c2, c3: Change) {
	c1 = mk(nil, 1000, create())
	c2 = mk({c1}, 2000, set("title", "A"), add("a", ""))
	c3 = mk({c2}, 3000, add("t", "a"))
	return
}

@(test)
base_encode_decode_round_trip :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	testing.expect_value(t, b1.epoch, 1)
	testing.expect_value(t, len(b1.prev_base), 0)
	testing.expect_value(t, len(b1.covered_ids), 3)

	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {pre(c1), pre(c2), pre(c3), on(d1, b1)}, 20_000)
	bytes := encode_checkpoint(b2)
	again, ok := decode_checkpoint(bytes)
	testing.expect(t, ok)
	testing.expect_value(t, again.epoch, 2)
	testing.expect(t, string(again.prev_base) == string(b1.base_hash[:]), "prev_base names the previous base")
	testing.expect(t, again.base_hash == sha256(bytes), "base_hash = sha256 of the encoding")
	testing.expect(t, string(encode_checkpoint(again)) == string(bytes), "encode/decode round-trips byte for byte")

	// Field 8 is never part of the identity, even when a writer sends it.
	with_hash := make([dynamic]byte)
	append(&with_hash, ..bytes)
	append(&with_hash, 0x42, 0x20)
	append(&with_hash, ..b2.base_hash[:])
	stamped, sok := decode_checkpoint(with_hash[:])
	testing.expect(t, sok && stamped.base_hash == again.base_hash, "field 8 is stripped before hashing")

	// A legacy 1079 checkpoint: no field 6/7 on the wire, decodes as epoch 0.
	state, _ := compute_state({c1, c2, c3})
	legacy := checkpoint_build(&state, {c1, c2, c3}, 5)
	legacy_bytes := encode_checkpoint(legacy)
	for i := 0; i < len(legacy_bytes); {
		r := Reader{data = legacy_bytes, pos = i}
		tag := read_varint(&r)
		testing.expect(t, tag >> 3 <= 5, "legacy checkpoints keep their old encoding")
		skip_field(&r, tag & 7)
		i = r.pos
	}
	old, lok := decode_checkpoint(legacy_bytes)
	testing.expect(t, lok && old.epoch == 0 && len(old.prev_base) == 0, "legacy checkpoint decodes as epoch 0")
	testing.expect_value(t, base_current({old}), -1)
}

@(test)
base_current_order :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	mkbase :: proc(epoch, created: i64, hash_byte: byte) -> Checkpoint {
		cp := Checkpoint{object_id = OBJ, epoch = epoch, created_at = created}
		cp.base_hash[0] = hash_byte
		return cp
	}
	testing.expect_value(t, base_current({mkbase(1, 9, 9), mkbase(2, 1, 1)}), 1)
	testing.expect_value(t, base_current({mkbase(2, 1, 1), mkbase(2, 5, 0)}), 1)
	testing.expect_value(t, base_current({mkbase(2, 5, 7), mkbase(2, 5, 3)}), 0)
	testing.expect_value(t, base_current({mkbase(0, 99, 9), mkbase(1, 1, 1)}), 1)
	testing.expect_value(t, base_current({}), -1)
}

@(test)
classify_live_covered_orphan_stale :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	// d2: an old client, no b tag, writing on the heads it sees → live.
	live_tagged := mk({d1}, 21_000, set("x", "1"))
	live_untagged := mk({live_tagged}, 22_000, set("y", "1"))
	orphan := mk({c3}, 12_000, set("late", "1")) // on b1, never folded by b2
	deltas := []Delta{pre(c1), pre(c2), pre(c3), on(d1, b1), on(live_tagged, b2), pre(live_untagged), on(orphan, b1)}
	cls := base_classify({b1, b2}, deltas, nil, nil)
	testing.expect_value(t, cls.current, 1)
	testing.expect_value(t, class_of(cls, deltas, c1), Delta_Class.Premigration_Covered)
	testing.expect_value(t, class_of(cls, deltas, c3), Delta_Class.Premigration_Covered)
	testing.expect_value(t, class_of(cls, deltas, d1), Delta_Class.Covered)
	testing.expect_value(t, class_of(cls, deltas, live_tagged), Delta_Class.Live)
	testing.expect_value(t, class_of(cls, deltas, live_untagged), Delta_Class.Live)
	testing.expect_value(t, class_of(cls, deltas, orphan), Delta_Class.Orphan)

	// Without b1 the device still knows b2's prev_base is epoch 1: an orphan
	// on it is decidable; a pre-migration change b1 might have folded is not.
	stray := mk({c2}, 2500, set("old", "1"))
	gap := []Delta{on(orphan, b1), pre(stray)}
	cls = base_classify({b2}, gap, nil, nil)
	testing.expect_value(t, cls.classes[0], Delta_Class.Orphan)
	testing.expect_value(t, cls.classes[1], Delta_Class.Stale)

	// Two compactions this device never saw: a delta on b1 may be folded.
	b3 := fold(t, {b2}, {on(live_tagged, b2)}, 30_000)
	cls = base_classify({b1, b3}, gap, nil, nil)
	testing.expect_value(t, cls.classes[0], Delta_Class.Stale)
	// ... unless this device never published it.
	pending := map[string]bool{string(orphan.id) = true}
	cls = base_classify({b1, b3}, gap, pending, nil)
	testing.expect_value(t, cls.classes[0], Delta_Class.Orphan)

	// No base: everything replays as today.
	cls = base_classify(nil, deltas, nil, nil)
	testing.expect_value(t, cls.current, -1)
	for class in cls.classes do testing.expect_value(t, class, Delta_Class.Live)
}

@(test)
replay_from_base_matches_full_replay :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	d2 := mk({d1}, 12_000, add("b", "a", POS_BOTTOM), remove("t"))
	full, ok := compute_state({c1, c2, c3, d1, d2})
	testing.expect(t, ok)
	want := string(object_to_json(&full))

	// Pre-migration changes the epoch-1 base covers are skipped, not replayed.
	testing.expect_value(t, render(t, {b1}, {pre(c1), pre(c2), pre(c3), on(d1, b1), on(d2, b1)}), want)
	// A new device holding only the base and the live deltas agrees.
	testing.expect_value(t, render(t, {b1}, {on(d2, b1), on(d1, b1)}), want)
	// After the next compaction the base alone renders the same object.
	b2 := fold(t, {b1}, {on(d1, b1), on(d2, b1)}, 20_000)
	testing.expect_value(t, render(t, {b1, b2}, {pre(c1), pre(c2), pre(c3), on(d1, b1), on(d2, b1)}), want)
	testing.expect_value(t, render(t, {b2}, nil), want)
	// No base: identical to today's replay.
	testing.expect_value(t, render(t, nil, {pre(c1), pre(c2), pre(c3), pre(d1), pre(d2)}), want)
}

@(test)
rebase_is_deterministic :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	live := mk({d1}, 21_000, set("x", "1"))
	o1 := mk({c3}, 12_000, set("late", "1"))
	o2 := mk({o1}, 12_500, set("later", "1"))
	deltas := []Delta{on(d1, b1), on(live, b2), on(o2, b1), on(o1, b1)}
	cls := base_classify({b1, b2}, deltas, nil, owned(o1, o2))
	first := base_rebase(&b2, deltas, cls, nil)
	second := base_rebase(&b2, deltas, cls, nil)
	testing.expect_value(t, len(first), 2)
	for r, i in first {
		a := encode_change(r.change)
		b := encode_change(second[i].change)
		testing.expect(t, string(a) == string(b), "two rebases are byte-identical")
		testing.expect(t, r.change.id[0] == sha256(encode_change(r.change, true))[0], "content addressed")
	}
	r1, r2 := first[0].change, first[1].change
	testing.expect(t, string(first[0].orphan) == string(o1.id), "orphans rebase in Kahn order")
	testing.expect(t, r1.timestamp == o1.timestamp && r1.author == o1.author && len(r1.ops) == len(o1.ops), "same ops, author, timestamp")
	// parents = base heads ∪ live heads, sorted; the orphan chain stays a chain.
	testing.expect_value(t, len(r1.parent_ids), 2)
	testing.expect(t, string(r1.parent_ids[0]) < string(r1.parent_ids[1]), "parents sorted")
	has :: proc(c: Change, id: []byte) -> bool {
		for p in c.parent_ids do if string(p) == string(id) do return true
		return false
	}
	testing.expect(t, has(r1, d1.id) && has(r1, live.id), "rebased onto base heads and live heads")
	testing.expect(t, has(r2, r1.id), "a rebased child keeps its rebased parent")

	// Rebased deltas are live on the current base and never replay twice.
	after := []Delta{on(d1, b1), on(live, b2), on(o2, b1), on(o1, b1), on(r1, b2), on(r2, b2)}
	cls = base_classify({b1, b2}, after, nil, nil)
	testing.expect_value(t, class_of(cls, after, r1), Delta_Class.Live)
	testing.expect_value(t, class_of(cls, after, r2), Delta_Class.Live)
	state, _, _ := base_replay({b1, b2}, after)
	testing.expect_value(t, field(state, "late"), "1")
	testing.expect_value(t, field(state, "later"), "1")
	testing.expect_value(t, field(state, "x"), "1")
}

@(test)
late_orphan_converges_two_devices :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	d2 := mk({d1}, 21_000, set("title", "C"))
	late := mk({c3}, 15_000, set("note", "offline edit"))

	// Device A and device C hold the same things, received in other orders.
	a := []Delta{on(d1, b1), on(late, b1), on(d2, b2)}
	c := []Delta{on(d2, b2), on(late, b1), on(d1, b1)}
	ra := base_rebase(&b2, a, base_classify({b1, b2}, a, nil, owned(late)), nil)
	rc := base_rebase(&b2, c, base_classify({b2, b1}, c, nil, owned(late)), nil)
	testing.expect(t, len(ra) == 1 && len(rc) == 1, "one orphan each")
	testing.expect(t, string(ra[0].change.id) == string(rc[0].change.id), "both devices rebase to the same change id")

	// Each imports the other's publish too (a duplicate dedupes by id).
	final_a := []Delta{on(d1, b1), on(late, b1), on(d2, b2), on(ra[0].change, b2)}
	final_c := []Delta{on(rc[0].change, b2), on(d2, b2), on(late, b1), on(d1, b1)}
	sa := render(t, {b1, b2}, final_a)
	sc := render(t, {b2, b1}, final_c)
	testing.expect_value(t, sa, sc)
	state, _, _ := base_replay({b1, b2}, final_a)
	testing.expect_value(t, field(state, "note"), "offline edit")
	testing.expect_value(t, field(state, "title"), "C")
}

// Two devices rebase the same late edit while holding different live
// deltas, so their copies get different ids. The compactor folds one copy;
// the other arrives afterwards. It is the same edit (same author, timestamp
// and ops), already in the state: rebasing it again made a fresh copy that
// the next compaction orphaned in turn - 26k copies of one block_add on a
// busy agent object.
@(test)
rebased_copy_of_a_folded_edit_is_not_rebased_again :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	late := mk({c3}, 15_000, set("note", "offline edit"))
	x := mk({d1}, 21_000, set("x", "1"))

	// Device A rebases with no live deltas; device B already holds x.
	ra := base_rebase(&b2, {on(d1, b1), on(late, b1)}, base_classify({b1, b2}, {on(d1, b1), on(late, b1)}, nil, owned(late)), nil)
	rb_in := []Delta{on(d1, b1), on(late, b1), on(x, b2)}
	rb := base_rebase(&b2, rb_in, base_classify({b1, b2}, rb_in, nil, owned(late)), nil)
	testing.expect(t, len(ra) == 1 && len(rb) == 1, "each device rebases the late edit")
	testing.expect(t, string(ra[0].change.id) != string(rb[0].change.id), "different live heads, different copies")

	// The compactor holds A's copy and x, not yet B's copy, and folds them.
	b3 := fold(t, {b1, b2}, {on(d1, b1), on(x, b2), on(ra[0].change, b2)}, 30_000)

	// B's copy lands after b3: same edit, already folded - covered, never rebased.
	after := []Delta{on(d1, b1), on(late, b1), on(x, b2), on(ra[0].change, b2), on(rb[0].change, b2)}
	cls := base_classify({b1, b2, b3}, after, nil, owned(late, rb[0].change))
	testing.expect_value(t, class_of(cls, after, rb[0].change), Delta_Class.Covered)
	testing.expect_value(t, class_of(cls, after, late), Delta_Class.Covered)
	testing.expect_value(t, len(base_rebase(&b3, after, cls, nil)), 0)
	state, _, _ := base_replay({b1, b2, b3}, after)
	testing.expect_value(t, field(state, "note"), "offline edit")
}

// Several orphan copies of one edit (each device's) rebase to a single change.
@(test)
orphan_copies_of_one_edit_rebase_once :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	// Two copies of the same edit written on b1 with different parents, then a child of one.
	copy_a := mk({c3}, 15_000, set("note", "n"))
	copy_b := mk({c2}, 15_000, set("note", "n"))
	child := mk({copy_b}, 16_000, set("more", "m"))
	deltas := []Delta{on(d1, b1), on(copy_a, b1), on(copy_b, b1), on(child, b1)}
	cls := base_classify({b1, b2}, deltas, nil, owned(copy_a, copy_b, child))
	testing.expect_value(t, class_of(cls, deltas, copy_a), Delta_Class.Orphan)
	testing.expect_value(t, class_of(cls, deltas, copy_b), Delta_Class.Orphan)
	out := base_rebase(&b2, deltas, cls, nil)
	testing.expect_value(t, len(out), 2)
	kept := out[0].change
	testing.expect(t, string(out[1].change.ops[0].key) == "more", "the child rebases too")
	has_parent := false
	for p in out[1].change.parent_ids do if string(p) == string(kept.id) do has_parent = true
	testing.expect(t, has_parent, "the child of the dropped copy hangs off the one kept")
}

// "Own changes until a base proves them; everyone else's leftovers are
// discarded": only the device that wrote an orphan rebases it, every other
// device drops it; a published own change this device cannot decide is kept.
@(test)
own_orphans_rebase_others_are_discarded :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	mine := mk({c3}, 12_000, set("mine", "1")) // published here; the compactor missed it
	theirs := mk({c3}, 12_500, set("theirs", "1")) // another device's, missed too
	deltas := []Delta{on(d1, b1), on(mine, b1), on(theirs, b1)}
	cls := base_classify({b1, b2}, deltas, nil, owned(mine))
	testing.expect_value(t, cls.classes[1], Delta_Class.Orphan)
	testing.expect_value(t, cls.classes[2], Delta_Class.Orphan)
	testing.expect(t, cls.own[1] && !cls.discard[1], "an own orphan is kept")
	testing.expect(t, !cls.own[2] && cls.discard[2], "another device's orphan is discarded")
	testing.expect(t, !cls.discard[0] && !cls.proven[0], "covered by the current base: neither")
	rebased := base_rebase(&b2, deltas, cls, nil)
	testing.expect(t, len(rebased) == 1 && string(rebased[0].orphan) == string(mine.id), "only the own orphan rebases")
	testing.expect_value(t, len(base_rebase(&b2, deltas, cls, owned(theirs))), 0)
	// Never published counts as own without an own marker.
	cls = base_classify({b1, b2}, deltas, owned(theirs), nil)
	testing.expect(t, cls.own[2] && !cls.discard[2] && cls.discard[1], "pending is own")

	// A device that missed b2 (holds b1 and b3) cannot tell whether b2
	// folded either: its own published change stays held, never rebased;
	// another device's is discarded.
	b3 := fold(t, {b1, b2}, {on(d1, b1), on(rebased[0].change, b2)}, 30_000)
	gap := []Delta{on(mine, b1), on(theirs, b1)}
	cls = base_classify({b1, b3}, gap, nil, owned(mine))
	testing.expect_value(t, cls.classes[0], Delta_Class.Stale)
	testing.expect(t, !cls.discard[0] && len(base_rebase(&b3, gap, cls, nil)) == 0, "own stale: kept, not rebased")
	testing.expect(t, cls.classes[1] == .Stale && cls.discard[1], "another device's stale change is discarded")
}

// An own change is proven only by a held strict ancestor of the current
// base: a concurrent sibling of the current base could still win without it.
@(test)
own_change_proven_by_a_strict_ancestor :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	mine := mk({c3}, 11_000, set("title", "B")) // written and published here
	b2 := fold(t, {b1}, {on(mine, b1)}, 20_000)
	deltas := []Delta{on(mine, b1)}
	cls := base_classify({b1, b2}, deltas, nil, owned(mine))
	testing.expect(t, cls.classes[0] == .Covered && cls.own[0] && !cls.proven[0] && !cls.discard[0], "kept while only the current base folds it")
	x := mk({mine}, 21_000, set("x", "1"))
	b3 := fold(t, {b1, b2}, {on(mine, b1), on(x, b2)}, 30_000)
	cls = base_classify({b2, b3}, deltas, nil, owned(mine))
	testing.expect(t, cls.classes[0] == .Covered && cls.proven[0], "proven once a held ancestor folded it")
	cls = base_classify({b2, b3}, deltas, nil, nil)
	testing.expect(t, !cls.proven[0] && !cls.discard[0], "not own: nothing to prove")

	// An older device rebased this device's late edit; that copy was folded.
	late := mk({mine}, 22_000, set("note", "offline"))
	theirs_in := []Delta{on(mine, b1), on(x, b2), on(late, b1)}
	copy_of := base_rebase(&b3, theirs_in, base_classify({b2, b3}, theirs_in, nil, owned(late)), nil)
	testing.expect_value(t, len(copy_of), 1)
	b4 := fold(t, {b2, b3}, {on(x, b2), on(copy_of[0].change, b3)}, 40_000)
	y := mk({copy_of[0].change}, 41_000, set("y", "1"))
	b5 := fold(t, {b3, b4}, {on(copy_of[0].change, b3), on(y, b4)}, 50_000)
	held := []Delta{on(late, b1), on(copy_of[0].change, b3)}
	cls = base_classify({b2, b3, b4}, held, nil, owned(late))
	testing.expect(t, cls.classes[0] == .Covered && !cls.proven[0], "its copy is folded by the current base only")
	cls = base_classify({b2, b3, b4, b5}, held, nil, owned(late))
	testing.expect(t, cls.classes[0] == .Covered && cls.proven[0], "proven by edit once an ancestor folded the copy")
}

// A change on a base (or parent) this device cannot place, written after its
// current base was created, is waiting for it - never discarded; one written
// before the current base existed is a leftover.
@(test)
discard_waits_for_a_base_on_its_way :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	y := mk({d1}, 21_000, set("y", "1"))
	b3 := fold(t, {b1, b2}, {on(d1, b1), on(y, b2)}, 30_000)
	on_b3 := mk({y}, 31_000, set("z", "1"))
	old := mk({mk(nil, 1, set("q", "q"))}, 15_000, set("old", "1"))
	deltas := []Delta{on(d1, b1), on(on_b3, b3), on(old, b3)}
	cls := base_classify({b1, b2}, deltas, nil, nil)
	testing.expect(t, cls.classes[1] != .Live && !cls.discard[1], "b3 not here yet: waiting")
	testing.expect(t, cls.classes[2] != .Live && cls.discard[2], "written before b2 existed: discarded")
	cls = base_classify({b1, b2, b3}, deltas, nil, nil)
	testing.expect_value(t, cls.classes[1], Delta_Class.Live)
}

@(test)
concurrent_compaction_converges :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	// Concurrent with d1; only the losing compactor had received it.
	d2 := mk({c3}, 11_500, set("body", "folded by the loser only"))
	winner := fold(t, {b1}, {on(d1, b1)}, 20_000)
	loser := fold(t, {b1}, {on(d1, b1), on(d2, b1)}, 19_000)
	testing.expect(t, winner.epoch == loser.epoch, "same epoch")
	// Written on the losing base (its heads: d1, d2) before the device saw the winner.
	d3 := mk({d1, d2}, 21_000, set("title", "D"))
	// Written on the losing base but only on what the winner also holds: its
	// parents are the winner's heads, so it is live without a rebase.
	e := mk({d1}, 21_500, set("e", "1"))

	// This device wrote d2 and d3: it rebases them.
	deltas := []Delta{on(d1, b1), on(d2, b1), on(d3, loser), on(e, loser)}
	x := base_classify({b1, winner, loser}, deltas, nil, owned(d2, d3))
	y := base_classify({loser, b1, winner}, deltas, nil, owned(d2, d3))
	testing.expect(t, ([]Checkpoint{b1, winner, loser})[x.current].base_hash == winner.base_hash, "device X picks the winner")
	testing.expect(t, ([]Checkpoint{loser, b1, winner})[y.current].base_hash == winner.base_hash, "device Y picks the same winner")
	testing.expect(t, slice.equal(x.classes, y.classes), "both devices classify alike")
	testing.expect_value(t, x.classes[0], Delta_Class.Covered)
	testing.expect_value(t, x.classes[1], Delta_Class.Orphan) // folded only by the loser
	testing.expect_value(t, x.classes[2], Delta_Class.Orphan)
	testing.expect_value(t, x.classes[3], Delta_Class.Live)

	rebased := base_rebase(&winner, deltas, x, nil)
	testing.expect_value(t, len(rebased), 2)
	all := make([dynamic]Delta)
	append(&all, ..deltas)
	for r in rebased do append(&all, on(r.change, winner))
	state, _, ok := base_replay({b1, winner, loser}, all[:])
	testing.expect(t, ok)
	testing.expect_value(t, field(state, "body"), "folded by the loser only")
	testing.expect_value(t, field(state, "title"), "D")
	testing.expect_value(t, field(state, "e"), "1")
	other := render(t, {loser, winner}, all[:])
	testing.expect_value(t, render(t, {winner, b1, loser}, all[:]), other)
}

@(test)
rebased_block_add_with_missing_target_appends :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history() // blocks: a, t
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	gone := mk({c3}, 11_000, remove("t"))
	b2 := fold(t, {b1}, {on(gone, b1)}, 20_000)
	orphan := mk({c3}, 12_000, add("n", "t", POS_BOTTOM))
	deltas := []Delta{on(gone, b1), on(orphan, b1)}
	cls := base_classify({b1, b2}, deltas, nil, owned(orphan))
	rebased := base_rebase(&b2, deltas, cls, nil)
	testing.expect_value(t, len(rebased), 1)
	state, _, ok := base_replay({b1, b2}, {on(gone, b1), on(orphan, b1), on(rebased[0].change, b2)})
	testing.expect(t, ok)
	ids := make([dynamic]string)
	for b in state.blocks do append(&ids, b.id)
	testing.expect(t, slice.equal(ids[:], []string{"a", "n"}), fmt.tprint("target gone: the block appends, got", ids))
}

@(private = "file")
call :: proc(t: ^testing.T, action: string, fields: map[string]json.Value) -> json.Value {
	payload := jobj()
	payload["action"] = json.String(action)
	for k, v in fields do payload[k] = v
	result, err := sync_dispatch(json.Object(payload))
	testing.expectf(t, err == "", "%s: %s", action, err)
	return result
}

@(private = "file")
changes_json :: proc(deltas: []Delta) -> json.Value {
	out := make([dynamic]json.Value)
	for &d in deltas {
		item := change_to_json(d.change, ordered = true).(json.Object)
		if d.tagged do item["b"] = json.String(hex_id(d.b[:]))
		append(&out, json.Object(item))
	}
	return json.Array(out)
}

@(private = "file")
bases_json :: proc(bases: []Checkpoint) -> json.Value {
	out := make([dynamic]json.Value)
	for b in bases do append(&out, json.String(base64.encode(encode_checkpoint(b))))
	return json.Array(out)
}

@(test)
base_dispatch_json :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	c1, c2, c3 := history()
	b1 := fold(t, nil, {pre(c1), pre(c2), pre(c3)}, 10_000)
	d1 := mk({c3}, 11_000, set("title", "B"))
	b2 := fold(t, {b1}, {on(d1, b1)}, 20_000)
	live := mk({d1}, 21_000, set("x", "1"))
	orphan := mk({c3}, 12_000, set("late", "1"))
	deltas := []Delta{pre(c1), pre(c2), pre(c3), on(d1, b1), on(live, b2), on(orphan, b1)}
	fields := jobj()
	fields["bases"] = bases_json({b1, b2})
	fields["changes"] = changes_json(deltas)

	cls := call(t, "classify", fields)
	list :: proc(v: json.Value, key: string) -> []string {
		out := make([dynamic]string)
		for item in json_array(v, key) do append(&out, string(item.(json.String)))
		return out[:]
	}
	testing.expect(t, slice.equal(list(cls, "live"), []string{hex_id(live.id)}), "live")
	testing.expect(t, slice.equal(list(cls, "covered"), []string{hex_id(d1.id)}), "covered")
	testing.expect_value(t, len(list(cls, "premigrationCovered")), 3)
	testing.expect(t, slice.equal(list(cls, "orphan"), []string{hex_id(orphan.id)}), "orphan")
	testing.expect(t, slice.equal(list(cls, "discard"), []string{hex_id(orphan.id)}), "another device's orphan: discard")
	testing.expect_value(t, len(list(cls, "rebase")), 0)
	none_rebased := call(t, "rebase", fields)
	testing.expect_value(t, len(json_array(none_rebased, "changes")), 0)

	// Written here: rebase it.
	fields["own"] = json.Array([dynamic]json.Value{json.String(hex_id(orphan.id))})
	cls = call(t, "classify", fields)
	testing.expect(t, slice.equal(list(cls, "rebase"), []string{hex_id(orphan.id)}), "own orphan: rebase")
	testing.expect_value(t, len(list(cls, "discard")), 0)
	testing.expect_value(t, len(list(cls, "proven")), 0)
	testing.expect(t, slice.equal(list(cls, "liveHeads"), []string{hex_id(live.id)}), "live heads")

	first := call(t, "rebase", fields)
	second := call(t, "rebase", fields)
	testing.expect_value(t, string(marshal(first)), string(marshal(second)))
	testing.expect_value(t, json_str(first, "base"), hex_id(b2.base_hash[:]))
	rebased := json_array(first, "changes")[0]
	bytes, _ := bytes_from_base64(json_str(rebased, "bytes"), context.temp_allocator)
	change, ok := decode_change(bytes, context.temp_allocator)
	digest := sha256(encode_change(change, true, context.temp_allocator))
	testing.expect(t, ok && hex_id(digest[:]) == json_str(rebased, "id"), "rebased bytes carry their content address")
}
