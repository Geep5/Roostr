package glon

// Upgrading a data folder from before records (record_convert.odin): what the
// old store showed is what the records show, edits that never left this
// computer are kept and queued to go out, and the old files stay as they
// are. The folder is written here as the old store wrote it. Runs inside
// store_durability_contract: the store is one global.

import "core:fmt"
import "core:os"
import "core:path/filepath"
import "core:strings"
import "core:testing"
import "../core"

@(private = "file")
put :: proc(t: ^testing.T, parts: []string, data: []byte) -> string {
	dir := g_store.data_root
	for part in parts[:len(parts) - 1] {
		dir, _ = filepath.join({dir, part}, context.temp_allocator)
		os.make_directory(dir)
	}
	path, _ := filepath.join({dir, parts[len(parts) - 1]}, context.temp_allocator)
	testing.expectf(t, os.write_entire_file(path, data) == nil, "write %s", path)
	return path
}

/** Content-address `c` (its id is set) and write it with its markers as the old store did. */
old_change_write :: proc(t: ^testing.T, c: ^core.Change, base := "", local := false, published := false) -> string {
	digest := core.sha256(core.encode_change(c^, for_hashing = true, allocator = context.temp_allocator))
	c.id = make([]byte, 32, context.temp_allocator)
	copy(c.id, digest[:])
	name := core.hex_id(c.id, context.temp_allocator)
	file :: proc(name, suffix: string) -> string {return strings.concatenate({name, suffix}, context.temp_allocator)}
	if base != "" do put(t, {"changes", c.object_id, file(name, ".b")}, transmute([]byte)base)
	if local do put(t, {"changes", c.object_id, file(name, ".local")}, nil)
	if published do put(t, {"changes", c.object_id, file(name, ".published")}, nil)
	return put(t, {"changes", c.object_id, file(name, ".pb")}, core.encode_change(c^, allocator = context.temp_allocator))
}

/**
 * Fold `changes` into a checkpoint file: epoch 0 as checkpoints/<id>.pb, else
 * bases/<id>/<hash>.pb. A base after the first says it folded only `covers`
 * since the base `prev` (hash hex). Returns it with its hash hex.
 */
@(private = "file")
old_checkpoint_write :: proc(t: ^testing.T, changes: []core.Change, epoch: i64, covers: []byte = nil, prev := "") -> (core.Checkpoint, string) {
	state, ok := core.compute_state(changes, context.temp_allocator)
	testing.expect(t, ok, "folds")
	cp: core.Checkpoint
	cp.object_id = state.id
	cp.epoch = epoch
	cp.created_at = state.updated_at + 1
	cp.state = core.Snapshot{id = state.id, type_key = state.type_key, fields = state.fields, blocks = state.blocks, deleted = state.deleted, created_at = state.created_at, updated_at = state.updated_at}
	cp.covered_ids = make([dynamic][]byte, context.temp_allocator)
	cp.head_ids = make([dynamic][]byte, context.temp_allocator)
	for c in changes do if covers == nil || string(covers) == string(c.id) do append(&cp.covered_ids, c.id)
	if prev != "" do cp.prev_base, _ = core.hex_bytes(prev)
	append(&cp.head_ids, changes[len(changes) - 1].id)
	bytes := core.encode_checkpoint(cp, context.temp_allocator)
	cp.base_hash = core.sha256(bytes)
	hash := core.hex_id(cp.base_hash[:], context.temp_allocator)
	if epoch == 0 do put(t, {"checkpoints", strings.concatenate({cp.object_id, ".pb"}, context.temp_allocator)}, bytes)
	else do put(t, {"bases", cp.object_id, strings.concatenate({hash, ".pb"}, context.temp_allocator)}, bytes)
	return cp, hash
}

@(private = "file")
edit :: proc(object_id, author: string, at: i64, key, value: string, parents: ..[]byte) -> core.Change {
	c := core.Change{object_id = object_id, author = author, timestamp = at}
	c.ops = make([dynamic]core.Operation, context.temp_allocator)
	c.parent_ids = make([dynamic][]byte, context.temp_allocator)
	append(&c.parent_ids, ..parents)
	if len(parents) == 0 do append(&c.ops, core.Operation{kind = .Object_Create, type_key = "note"})
	append(&c.ops, core.Operation{kind = .Field_Set, key = key, value = core.string_value(value)})
	return c
}

@(private = "file")
field_of :: proc(object_id, key: string) -> string {
	Probe :: struct {
		id, key, value: string,
	}
	probe := Probe{object_id, key, "<no object>"}
	with_states(proc(states: map[string]^core.Object_State, user: rawptr) {
		p := cast(^Probe)user
		if s, ok := states[p.id]; ok do p.value = strings.clone(core.field_string(s.fields, p.key), context.temp_allocator)
	}, &probe)
	return probe.value
}

@(private = "file")
binned_of :: proc(object_id: string) -> bool {
	Probe :: struct {
		id:     string,
		binned: bool,
	}
	probe := Probe{id = object_id}
	with_states(proc(states: map[string]^core.Object_State, user: rawptr) {
		p := cast(^Probe)user
		if s, ok := states[p.id]; ok do p.binned = s.deleted
	}, &probe)
	return probe.binned
}

/** Every key of an object the journal will send, with the value of its text ones. */
@(private = "file")
queued :: proc(object_id: string) -> map[string]string {
	out := make(map[string]string, allocator = context.temp_allocator)
	for item in records_journal_list() do if item.patch.object_id == object_id {
		for e in item.patch.entries do out[e.key] = e.value.str
	}
	return out
}

record_convert_contract :: proc(t: ^testing.T) {
	root := test_root("convert")
	defer os.remove_all(root)
	store_init(root)

	// Whole history, no base: an edit handed to the relays and one that never was.
	a1 := edit("plain", "me", 100, "name", "first")
	old_change_write(t, &a1, local = true, published = true)
	a2 := edit("plain", "me", 200, "note", "never sent", a1.id)
	old_change_write(t, &a2, local = true)

	// An epoch-0 checkpoint whose history is gone, and an edit on top of it.
	b1 := edit("seeded", "them", 100, "name", "from the checkpoint")
	b1_path := old_change_write(t, &b1)
	old_checkpoint_write(t, []core.Change{b1}, 0)
	testing.expect(t, os.remove(b1_path) == nil)
	b2 := edit("seeded", "them", 200, "note", "on top", b1.id)
	old_change_write(t, &b2)

	// A base another computer made missed two edits written here on the base
	// before it: one it also has its own value for, one it never heard of.
	c1 := edit("based", "me", 100, "name", "first")
	old_change_write(t, &c1, local = true, published = true)
	_, hash1 := old_checkpoint_write(t, []core.Change{c1}, 1)
	theirs := edit("based", "them", 900, "name", "theirs", c1.id)
	digest := core.sha256(core.encode_change(theirs, for_hashing = true, allocator = context.temp_allocator))
	theirs.id = digest[:]
	base2, _ := old_checkpoint_write(t, []core.Change{c1, theirs}, 2, covers = theirs.id, prev = hash1)
	mine := edit("based", "me", 500, "name", "mine, offline", c1.id)
	old_change_write(t, &mine, base = hash1, local = true)
	other := edit("based", "me", 600, "note", "also offline", mine.id)
	old_change_write(t, &other, base = hash1, local = true)
	// Another device's leftover on the old base: its writer's to redo, not ours.
	stray := edit("based", "them", 700, "stray", "x", c1.id)
	old_change_write(t, &stray, base = hash1)

	// Binned in the current base; the offline edit re-created it (a type change).
	d1 := edit("binned", "me", 100, "name", "x")
	old_change_write(t, &d1, local = true, published = true)
	_, bin1 := old_checkpoint_write(t, []core.Change{d1}, 1)
	bin_it := core.Change{object_id = "binned", author = "them", timestamp = 900, ops = make([dynamic]core.Operation, context.temp_allocator), parent_ids = make([dynamic][]byte, context.temp_allocator)}
	append(&bin_it.parent_ids, d1.id)
	append(&bin_it.ops, core.Operation{kind = .Object_Delete})
	bin_digest := core.sha256(core.encode_change(bin_it, for_hashing = true, allocator = context.temp_allocator))
	bin_it.id = bin_digest[:]
	old_checkpoint_write(t, []core.Change{d1, bin_it}, 2, covers = bin_it.id, prev = bin1)
	retype := edit("binned", "me", 500, "note", "offline", d1.id)
	inject_at(&retype.ops, 0, core.Operation{kind = .Object_Create, type_key = "task"})
	old_change_write(t, &retype, base = bin1, local = true)

	// A torn change: skipped, left where it is.
	torn := edit("torn", "me", 100, "name", "whole")
	old_change_write(t, &torn, local = true)
	lost := edit("torn", "me", 200, "name", "lost", torn.id)
	lost_path := old_change_write(t, &lost, local = true)
	half, _ := os.read_entire_file(lost_path, context.temp_allocator)
	testing.expect(t, os.write_entire_file(lost_path, half[:len(half) / 2]) == nil)

	store_invalidate()
	testing.expect_value(t, field_of("plain", "name"), "first")
	testing.expect_value(t, field_of("plain", "note"), "never sent")
	testing.expect_value(t, field_of("seeded", "name"), "from the checkpoint")
	testing.expect_value(t, field_of("seeded", "note"), "on top")
	testing.expect_value(t, field_of("based", "name"), "mine, offline")
	testing.expect_value(t, field_of("based", "note"), "also offline")
	testing.expect_value(t, field_of("based", "stray"), "")
	testing.expect_value(t, field_of("torn", "name"), "whole")
	testing.expect(t, os.exists(lost_path), "a damaged file stays where it was")

	// Only what never left this computer is queued.
	plain := queued("plain")
	testing.expect(t, len(plain) == 1 && plain["note"] == "never sent", "the published edit is not sent again")
	testing.expect_value(t, len(queued("seeded")), 0)
	based := queued("based")
	testing.expect(t, len(based) == 2 && based["name"] == "mine, offline" && based["note"] == "also offline", "both offline edits go out")

	// Another device converted the same base without them: the edits win there.
	devices := make(map[string]u32, allocator = context.temp_allocator)
	devices["me"], devices["them"] = 1, 2
	state, writers, ok := core.record_writers_replay_base(&base2, nil, context.temp_allocator)
	peer, err := core.record_from_object_state(&state, &writers, devices, context.temp_allocator)
	testing.expect(t, ok && err == "", err)
	for item in records_journal_list() do if item.patch.object_id == "based" {
		merged, applied := core.record_apply_patch(peer, item.patch, context.temp_allocator)
		testing.expect(t, applied)
		peer = merged
	}
	view := core.record_view(peer, context.temp_allocator)
	testing.expect_value(t, core.field_string(view.fields, "name"), "mine, offline")
	testing.expect_value(t, core.field_string(view.fields, "note"), "also offline")
	// ... but not over what was written after that base.
	later := core.Patch{object_id = "based", entries = make([dynamic]core.Record_Entry, context.temp_allocator)}
	append(&later.entries, core.Record_Entry{key = "name", stamp = core.stamp_from_ms(901, 2), kind = .Value, value = core.string_value("written later")})
	newest, applied := core.record_apply_patch(peer, later, context.temp_allocator)
	view = core.record_view(newest, context.temp_allocator)
	testing.expect(t, applied && core.field_string(view.fields, "name") == "written later", "a later write wins over the lifted edit")

	// Binned by another device since: the offline edits are kept, the object stays in the bin.
	testing.expect(t, binned_of("binned"), "still in the bin")
	testing.expect_value(t, field_of("binned", "note"), "offline")
	bin := queued("binned")
	testing.expect(t, len(bin) == 1 && "note" in bin, "what goes out does not take it out of the bin")
	testing.expect_value(t, binned_of("based"), false)

	// Many unsent entries: more than one patch, nothing lost.
	big := edit("big", "me", 100, "f0", strings.repeat("x", 200_000, context.temp_allocator))
	for i in 1 ..< 6 do append(&big.ops, core.Operation{kind = .Field_Set, key = fmt.tprintf("f%d", i), value = core.string_value(strings.repeat("y", 200_000, context.temp_allocator))})
	old_change_write(t, &big, local = true)
	table := make(map[string]u32, allocator = context.temp_allocator)
	record, patches, cerr := record_convert_object("big", &table, context.temp_allocator)
	testing.expect_value(t, cerr, "")
	entries := 0
	for p in patches {
		entries += len(p.entries)
		testing.expect(t, len(core.patch_encode(p, context.temp_allocator)) < UNSENT_PATCH_BYTES + 1024, "each patch can be sent")
	}
	testing.expect_value(t, len(patches), 3)
	testing.expect_value(t, entries, len(record.fields) + 2) // type and deleted
}

@(test)
address_mismatch_is_rejected :: proc(t: ^testing.T) {
	c := edit("obj-3", "me", 1, "name", "value")
	digest := core.sha256(core.encode_change(c, for_hashing = true, allocator = context.temp_allocator))
	real_name := fmt.tprintf("%s.pb", core.hex_id(digest[:], context.temp_allocator))
	testing.expect(t, change_matches_name(c, real_name), "its own address matches")

	wrong := strings.concatenate({strings.repeat("a", 64, context.temp_allocator), ".pb"}, context.temp_allocator)
	testing.expect(t, !change_matches_name(c, wrong), "a foreign address is refused")
	testing.expect(t, !change_matches_name(c, "short.pb"), "a non-address name is refused")
}
