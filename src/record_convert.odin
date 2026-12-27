package glon

// The one-time upgrade of a data folder written before records: the only
// code that knows its layout. A store used to keep each object as a DAG of
// changes, folded into bases:
//
//   changes/<objectId>/<hex id>.pb   one content-addressed Change
//            …/<hex id>.b            the base it was written on
//            …/<hex id>.local        written on this computer
//            …/<hex id>.published    …and handed to the relays
//   bases/<objectId>/<hex hash>.pb   Checkpoints with epoch >= 1
//   checkpoints/<objectId>.pb        one Checkpoint, epoch 0 (older still)
//
// The first start replays every object once into its record
// (docs/state-objects.md "Upgrading an older store"). Read-only: nothing
// under these folders is written, moved or deleted, and a damaged file is
// skipped and named in the log.

import "../core"
import "core:encoding/hex"
import "core:encoding/json"
import "core:fmt"
import "core:mem/virtual"
import "core:os"
import "core:path/filepath"
import "core:slice"
import "core:strings"

RECORDS_CONVERTED_MARKER :: ".converted"

/** Encoded size a patch of unsent edits stays under: well inside the 64 parts of 40,000 characters sync sends. */
UNSENT_PATCH_BYTES :: 512 * 1024

/** Everything the old store held for one object. */
Holdings :: struct {
	bases:   [dynamic]core.Checkpoint,
	deltas:  [dynamic]core.Delta,
	pending: map[string]bool, // raw ids written here and never handed to a relay
	own:     map[string]bool, // raw ids written here
	legacy:  ^core.Checkpoint,
	bytes:   int, // of the files read
}

@(private = "file")
old_path :: proc(kind: string, name: string = "") -> string {
	path, _ := filepath.join({g_store.data_root, kind, name}, context.temp_allocator)
	return path
}

@(private = "file")
skip_damaged :: proc(path: string, reason: string) {
	fmt.eprintfln("[records] %s: %s - skipped, left in place", path, reason)
}

/** Raw bytes of a 64-char lowercase hex id. */
@(private = "file")
hash_raw :: proc(text: string) -> (out: [32]byte, ok: bool) {
	if len(text) != 64 do return {}, false
	raw, hok := hex.decode(transmute([]byte)text, context.temp_allocator)
	if !hok || len(raw) != 32 do return {}, false
	copy(out[:], raw)
	return out, true
}

/** True when `<hex>.pb` is the content address of the change it holds. */
change_matches_name :: proc(c: core.Change, file_name: string) -> bool {
	name := strings.trim_suffix(file_name, ".pb")
	if len(name) != 64 do return false
	digest := core.sha256(core.encode_change(c, for_hashing = true, allocator = context.temp_allocator))
	return strings.equal_fold(name, core.hex_id(digest[:], context.temp_allocator))
}

@(private = "file")
read_dir :: proc(path: string) -> []os.File_Info {
	dir, derr := os.open(path)
	if derr != nil do return nil
	defer os.close(dir)
	files, ferr := os.read_dir(dir, -1, context.temp_allocator)
	return ferr == nil ? files : nil
}

/** Ids of every object the old store held, sorted (allocated in `allocator`). */
old_object_ids :: proc(allocator := context.allocator) -> [dynamic]string {
	seen := make(map[string]bool, allocator = context.temp_allocator)
	for kind in ([]string{"changes", "bases"}) {
		for e in read_dir(old_path(kind)) do if e.type == .Directory && !strings.has_prefix(e.name, ".") do seen[e.name] = true
	}
	for f in read_dir(old_path("checkpoints")) {
		if f.type != .Directory && strings.has_suffix(f.name, ".pb") do seen[f.name[:len(f.name) - len(".pb")]] = true
	}
	out := make([dynamic]string, 0, len(seen), allocator)
	for id in seen do append(&out, strings.clone(id, allocator))
	slice.sort(out[:])
	return out
}

/**
 * Bases, changes (with the base each was written on), markers and the epoch-0
 * checkpoint of one object. What is decoded lives in `alloc`, bookkeeping in
 * the temp allocator.
 */
read_holdings :: proc(object_id: string, alloc := context.allocator) -> Holdings {
	h: Holdings
	h.bases = make([dynamic]core.Checkpoint, context.temp_allocator)
	h.deltas = make([dynamic]core.Delta, context.temp_allocator)
	h.pending = make(map[string]bool, allocator = context.temp_allocator)
	h.own = make(map[string]bool, allocator = context.temp_allocator)
	if !object_id_safe(object_id) do return h

	for f in read_dir(old_path("bases", object_id)) {
		if f.type == .Directory || !strings.has_suffix(f.name, ".pb") do continue
		data, rerr := os.read_entire_file(f.fullpath, alloc)
		if rerr != nil {
			skip_damaged(f.fullpath, "unreadable base")
			continue
		}
		cp, ok := core.decode_checkpoint(data, alloc)
		if !ok || cp.object_id != object_id || cp.epoch < 1 || f.name[:len(f.name) - len(".pb")] != core.hex_id(cp.base_hash[:], context.temp_allocator) {
			skip_damaged(f.fullpath, "damaged base")
			continue
		}
		h.bytes += len(data)
		append(&h.bases, cp)
	}

	checkpoint := old_path("checkpoints", strings.concatenate({object_id, ".pb"}, context.temp_allocator))
	if data, rerr := os.read_entire_file(checkpoint, alloc); rerr == nil {
		cp, ok := core.decode_checkpoint(data, alloc)
		if ok && cp.object_id == object_id {
			h.bytes += len(data)
			h.legacy = new_clone(cp, alloc)
		} else {
			skip_damaged(checkpoint, "damaged checkpoint")
		}
	}

	files := read_dir(old_path("changes", object_id))
	tags := make(map[string][32]byte, allocator = context.temp_allocator)
	published := make(map[string]bool, allocator = context.temp_allocator)
	for f in files {
		dot := strings.index_byte(f.name, '.')
		if dot < 0 do continue
		raw, ok := hash_raw(f.name[:dot])
		if !ok do continue
		switch f.name[dot:] {
		case ".local":
			h.own[strings.clone(string(raw[:]), context.temp_allocator)] = true
		case ".published":
			published[strings.clone(string(raw[:]), context.temp_allocator)] = true
		case ".b":
			data, rerr := os.read_entire_file(f.fullpath, context.temp_allocator)
			if rerr != nil do continue
			if base, bok := hash_raw(strings.trim_space(string(data))); bok do tags[f.name[:dot]] = base
		}
	}
	for id in h.own do if id not_in published do h.pending[id] = true
	for f in files {
		if !strings.has_suffix(f.name, ".pb") do continue
		data, rerr := os.read_entire_file(f.fullpath, alloc)
		if rerr != nil {
			skip_damaged(f.fullpath, "unreadable change")
			continue
		}
		c, cok := core.decode_change(data, alloc)
		// The filename IS the hash: a torn or foreign file is never replayed.
		if !cok || !change_matches_name(c, f.name) {
			skip_damaged(f.fullpath, "damaged change")
			continue
		}
		h.bytes += len(data)
		d := core.Delta{change = c}
		d.b, d.tagged = tags[f.name[:len(f.name) - len(".pb")]]
		append(&h.deltas, d)
	}
	return h
}

/** What is replayed for one object. has = false: nothing held. */
Record_Source :: struct {
	holdings: Holdings,
	base:     ^core.Checkpoint, // the current base, nil when the object has none
	live:     []core.Change, // the changes replayed (on the base, or over the epoch-0 checkpoint)
	unsent:   []core.Change, // those of `live` no other device has
	has:      bool,
}

/**
 * Holdings of `object_id` and the changes to replay (bookkeeping in the temp
 * allocator). An edit made here on an older base, which the current base
 * missed, is replayed on top of it: its writer owed that rebase. Its time is
 * lifted to that base's, and no further: its stamp beats what the base holds
 * (device 0) but loses to anything written after it. It never takes an
 * object back out of the bin.
 */
record_source :: proc(object_id: string, alloc := context.allocator) -> Record_Source {
	src: Record_Source
	src.holdings = read_holdings(object_id, alloc)
	h := &src.holdings
	if len(h.deltas) == 0 && len(h.bases) == 0 && h.legacy == nil do return src
	src.has = true
	cls := core.base_classify(h.bases[:], h.deltas[:], h.pending, h.own, context.temp_allocator)
	live := make([dynamic]core.Change, 0, len(h.deltas), context.temp_allocator)
	unsent := make([dynamic]core.Change, context.temp_allocator)
	undecided := 0
	for d, i in h.deltas {
		if cls.classes[i] == .Live {
			append(&live, d.change)
			if string(d.change.id) in h.pending do append(&unsent, d.change)
		} else if cls.classes[i] == .Stale && cls.own[i] {
			undecided += 1
		}
	}
	if cls.current >= 0 {
		src.base = &h.bases[cls.current]
		rebased := core.base_rebase(src.base, h.deltas[:], cls, nil, alloc)
		binned := false
		if len(rebased) > 0 {
			state, ok := core.state_from_base(src.base, live[:], context.temp_allocator)
			binned = ok && state.deleted
		}
		for r in rebased {
			c := r.change
			if binned do for i := len(c.ops) - 1; i >= 0; i -= 1 do if c.ops[i].kind == .Object_Create do ordered_remove(&c.ops, i)
			c.timestamp = max(c.timestamp, src.base.state.updated_at)
			append(&live, c)
			append(&unsent, c)
		}
	}
	// Handed to the relays, and a base this computer missed may have folded them.
	if undecided > 0 do fmt.eprintfln("[records] %s: %d edit(s) made here may already be in a base this computer never received - not applied, left in changes/", object_id, undecided)
	src.live = live[:]
	src.unsent = unsent[:]
	return src
}

/** The object's state. */
record_source_state :: proc(src: ^Record_Source, alloc := context.allocator) -> (core.Object_State, bool) {
	if src.base != nil do return core.state_from_base(src.base, src.live, alloc)
	return core.compute_state(src.live, alloc, src.holdings.legacy)
}

/** The same replay, recording who last wrote each entry. */
record_source_writers :: proc(src: ^Record_Source, alloc := context.allocator) -> (core.Object_State, core.Record_Writers, bool) {
	if src.base != nil do return core.record_writers_replay_base(src.base, src.live, alloc)
	return core.record_writers_replay(src.live, src.holdings.legacy, alloc)
}

/**
 * Give every author a writer names a device index: authors already in
 * `devices` keep theirs, new ones take len + 1 (0 is the checkpoint seed's).
 * Keys are cloned with the map's allocator.
 */
record_devices_assign :: proc(devices: ^map[string]u32, writers: ^core.Record_Writers) {
	add :: proc(devices: ^map[string]u32, w: core.Record_Writer) {
		if w.seed || w.author in devices^ do return
		devices[strings.clone(w.author, devices.allocator)] = u32(len(devices^)) + 1
	}
	for _, w in writers.slots do add(devices, w)
	for _, w in writers.fields do add(devices, w)
	for _, w in writers.blocks do add(devices, w)
}

/**
 * The record for `object_id` as this computer holds it, and the entries of
 * it no other device has seen (what `unsent` changes last wrote), as patches
 * small enough to send. Authors missing from `devices` are added
 * (record_devices_assign). Error text when nothing is held, the replay
 * fails or conversion refuses the state.
 */
record_convert_object :: proc(object_id: string, devices: ^map[string]u32, allocator := context.allocator) -> (record: core.Record, unsent: [dynamic]core.Patch, error: string) {
	unsent = make([dynamic]core.Patch, allocator)
	src := record_source(object_id, allocator)
	if !src.has do return {}, unsent, "nothing held"
	state, writers, ok := record_source_writers(&src, allocator)
	if !ok do return {}, unsent, "replay failed"
	record_devices_assign(devices, &writers)
	record, error = core.record_from_object_state(&state, &writers, devices^, allocator)
	if error != "" || len(src.unsent) == 0 do return record, unsent, error

	stamps := make(map[core.Stamp]bool, allocator = context.temp_allocator)
	for c in src.unsent do if device, wrote := devices[c.author]; wrote do stamps[core.stamp_from_ms(c.timestamp, device)] = true
	size := 0
	add :: proc(patches: ^[dynamic]core.Patch, size: ^int, object_id: string, e: core.Record_Entry, allocator := context.allocator) {
		bytes := len(core.entry_bytes(e, context.temp_allocator))
		if len(patches) == 0 || size^ + bytes > UNSENT_PATCH_BYTES {
			append(patches, core.Patch{object_id = object_id, entries = make([dynamic]core.Record_Entry, allocator)})
			size^ = 0
		}
		append(&patches[len(patches) - 1].entries, e)
		size^ += bytes
	}
	for e in ([]core.Record_Entry{record.type, record.deleted}) do if e.key != "" && e.stamp in stamps do add(&unsent, &size, object_id, e, allocator)
	for list in ([][dynamic]core.Record_Entry{record.fields, record.blocks, record.messages}) {
		for e in list do if e.stamp in stamps do add(&unsent, &size, object_id, e, allocator)
	}
	return record, unsent, ""
}

/**
 * Convert every object held from before records, once. An object that does
 * not replay is listed in the marker and the log; the old store could not
 * show it either. A record that cannot be written stops the store: without
 * the marker the next start converts again, where going on would hide the
 * object for good.
 */
records_convert_all :: proc() {
	fatal :: proc(what: string) {
		fmt.eprintfln("[records] cannot convert this data folder: %s. Nothing in it was changed; fix that and start again.", what)
		os.exit(1)
	}
	scratch: virtual.Arena
	if virtual.arena_init_growing(&scratch) != nil do fatal("no memory")
	defer virtual.arena_destroy(&scratch)

	converted, unsent := 0, 0
	failed := make([dynamic]json.Value, context.temp_allocator)
	ids := old_object_ids(context.temp_allocator)
	{
		outer_temp := context.temp_allocator
		context.temp_allocator = virtual.arena_allocator(&scratch)
		for id in ids {
			mark := virtual.arena_temp_begin(&scratch)
			defer virtual.arena_temp_end(mark)
			r, patches, err := record_convert_object(id, &g_records.devices, context.temp_allocator)
			if err == "nothing held" do continue
			if err != "" {
				fmt.eprintfln("[records] %s not converted: %s", id, err)
				append(&failed, json.String(strings.clone(id, outer_temp)))
				continue
			}
			hlc_observe_record(r)
			if !record_write(r) do fatal(fmt.tprintf("the record of %s cannot be written", id))
			for p in patches {
				if !journal_write(core.hlc_now(&g_records.hlc, unix_ms()), p) do fatal(fmt.tprintf("the unsent edits of %s cannot be written", id))
				unsent += len(p.entries)
			}
			converted += 1
		}
	}
	marker := core.jobj()
	marker["at"] = json.Integer(unix_ms())
	marker["converted"] = json.Integer(i64(converted))
	marker["failed"] = json.Array(failed)
	out, _ := json.marshal(json.Object(marker), allocator = context.temp_allocator)
	if !devices_save() || !hlc_save() || !write_file_durable(records_marker(), out) do fatal("its device table, clock or marker cannot be written")
	if len(ids) > 0 do fmt.eprintfln("[records] converted %d object(s) from before records, %d failed; %d unsent entries queued", converted, len(failed), unsent)
}

records_marker :: proc() -> string {
	path, _ := filepath.join({records_root(), RECORDS_CONVERTED_MARKER}, context.temp_allocator)
	return path
}
