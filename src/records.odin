package glon

// The store's records (docs/state-objects.md "The daemon's store"), one per
// object:
//
//   <data>/records/<bucket hex>/<objectId>.pb   canonical Record bytes
//   <data>/journal/<stamp hex>-<objectId>.pb    one Patch per local write, until sent
//   <data>/hlc                                  the hybrid clock's last stamp time
//   <data>/devices.json                         author / device key -> stamp device index
//
// Every mutation plans a core.Change; commit_change turns it into a Patch
// of the entries it wrote (core.record_patch_for_change), merges it into the
// record and writes journal entry, clock and record, each atomically. Reads
// are record views. A data folder from before records is refused
// (records_unconverted). Records sync through /api/records/*
// (records_sync.odin), which the harness's recordsync.ts drives: journal
// out, patches and packs in.

import "core:encoding/json"
import "core:fmt"
import "core:os"
import "core:path/filepath"
import "core:slice"
import "core:strconv"
import "core:sync"
import "core:strings"
import "../core"

/** The records' state beside g_store; guarded by g_store.mu. */
Records_State :: struct {
	opened:  bool,
	hlc:     core.Hlc,
	devices: map[string]u32, // heap; keys cloned
	local:   u32, // this device's index (key: device_id())
}

g_records: Records_State

/** Forget the previous data root's record state (store_init). */
records_reset :: proc() {
	for k in g_records.devices do delete(k)
	delete(g_records.devices)
	g_records = {}
}

records_root :: proc() -> string {
	path, _ := filepath.join({g_store.data_root, "records"}, context.temp_allocator)
	return path
}

journal_root :: proc() -> string {
	path, _ := filepath.join({g_store.data_root, "journal"}, context.temp_allocator)
	return path
}

record_path :: proc(object_id: string) -> string {
	shard := fmt.tprintf("%02x", core.record_bucket(object_id))
	name := strings.concatenate({object_id, ".pb"}, context.temp_allocator)
	path, _ := filepath.join({records_root(), shard, name}, context.temp_allocator)
	return path
}

@(private = "file")
data_file :: proc(name: string) -> string {
	path, _ := filepath.join({g_store.data_root, name}, context.temp_allocator)
	return path
}

// ── Device table and clock ──────────────────────────────────────────

@(private = "file")
devices_load :: proc() {
	g_records.devices = make(map[string]u32)
	data, err := os.read_entire_file(data_file("devices.json"), context.temp_allocator)
	if err != nil do return
	parsed, perr := json.parse(data, parse_integers = true, allocator = context.temp_allocator)
	obj, ok := parsed.(json.Object)
	if perr != nil || !ok {
		fmt.eprintfln("[records] devices.json unreadable; starting an empty device table")
		return
	}
	for key, value in obj {
		if n, is_int := value.(json.Integer); is_int && n > 0 do g_records.devices[strings.clone(key)] = u32(n)
	}
}

devices_save :: proc() -> bool {
	obj := core.jobj()
	for key, index in g_records.devices do obj[key] = json.Integer(i64(index))
	out, err := json.marshal(json.Object(obj), json.Marshal_Options{pretty = true, sort_maps_by_key = true}, context.temp_allocator)
	if err != nil do return false
	return write_file_durable(data_file("devices.json"), out)
}

/** The index of `key`, assigned (len + 1, as record_devices_assign) when new. */
@(private = "file")
device_index :: proc(key: string) -> u32 {
	if index, ok := g_records.devices[key]; ok do return index
	index := u32(len(g_records.devices)) + 1
	g_records.devices[strings.clone(key)] = index
	return index
}

@(private = "file")
hlc_load :: proc() {
	data, err := os.read_entire_file(data_file("hlc"), context.temp_allocator)
	if err != nil do return
	if v, ok := strconv.parse_u64(strings.trim_space(string(data))); ok do g_records.hlc.last = max(g_records.hlc.last, v)
}

hlc_save :: proc() -> bool {
	return write_file_durable(data_file("hlc"), transmute([]byte)fmt.tprintf("%d\n", g_records.hlc.last))
}

/** Local data is trusted: the clock moves past every stamp held, future ones included. */
hlc_observe_record :: proc(r: core.Record) {
	see :: proc(e: core.Record_Entry) {
		if e.key != "" && e.stamp.time > g_records.hlc.last do g_records.hlc.last = e.stamp.time
	}
	see(r.type)
	see(r.deleted)
	for list in ([][dynamic]core.Record_Entry{r.fields, r.blocks, r.messages}) do for e in list do see(e)
}

// ── Disk ────────────────────────────────────────────────────────────

record_read :: proc(path: string, object_id: string, alloc := context.allocator) -> (core.Record, bool) {
	data, err := os.read_entire_file(path, alloc)
	if err != nil do return {}, false
	r, ok := core.record_decode(data, alloc)
	return r, ok && (object_id == "" || r.object_id == object_id)
}

@(private = "file")
record_quarantine :: proc(path: string, reason: string) {
	dir, _ := filepath.join({records_root(), ".quarantine"}, context.temp_allocator)
	os.make_directory(dir)
	dest, _ := filepath.join({dir, filepath.base(path)}, context.temp_allocator)
	moved := os.rename(path, dest) == nil
	g_store.quarantined += 1
	fmt.eprintfln("[records] %s record quarantined (%s)%s", reason, filepath.base(path), moved ? "" : " - COULD NOT MOVE, still in place")
}

record_write :: proc(r: core.Record) -> bool {
	path := record_path(r.object_id)
	os.make_directory(records_root())
	os.make_directory(os.dir(path))
	return write_file_durable(path, core.record_encode(r, context.temp_allocator))
}

/** Load one record into g_store.records / states. Caller holds the lock. */
records_load_one :: proc(object_id: string, alloc := context.allocator) {
	if !object_id_safe(object_id) do return
	path := record_path(object_id)
	if !os.exists(path) do return
	r, ok := record_read(path, object_id, alloc)
	if !ok {
		record_quarantine(path, "undecodable")
		return
	}
	hlc_observe_record(r)
	sp := new(core.Object_State, alloc)
	sp^ = core.record_view(r, alloc)
	g_store.records[r.object_id] = r
	g_store.states[r.object_id] = sp
}

/** Every record on disk. Caller holds the lock. */
records_load_all :: proc(alloc := context.allocator) {
	root, rerr := os.open(records_root())
	if rerr != nil do return
	shards, serr := os.read_dir(root, -1, context.temp_allocator)
	os.close(root)
	if serr != nil do return
	for shard in shards {
		if shard.type != .Directory || strings.has_prefix(shard.name, ".") do continue
		dir, derr := os.open(shard.fullpath)
		if derr != nil do continue
		files, ferr := os.read_dir(dir, -1, context.temp_allocator)
		os.close(dir)
		if ferr != nil do continue
		for f in files {
			if !strings.has_suffix(f.name, ".pb") do continue
			records_load_one(f.name[:len(f.name) - len(".pb")], alloc)
		}
	}
}

/**
 * Remove a vanished object's record and its unsent patches (the ledger's
 * own patch carries the vanish). Returns files removed.
 */
records_purge :: proc(object_id: string) -> int {
	gone := make(map[string]bool, allocator = context.temp_allocator)
	gone[object_id] = true
	return records_purge_all(gone)
}

/**
 * The same for many objects, reading the journal once: a load purges every
 * id ever vanished, and the journal can hold thousands of patches.
 */
records_purge_all :: proc(gone: map[string]bool) -> int {
	removed := 0
	for object_id in gone {
		if object_id != VANISH_LOG_ID && object_id_safe(object_id) && os.remove(record_path(object_id)) == nil do removed += 1
	}
	dir, err := os.open(journal_root())
	if err != nil do return removed
	files, ferr := os.read_dir(dir, -1, context.temp_allocator)
	os.close(dir)
	if ferr != nil do return removed
	for f in files {
		// <stamp>-<object id>.pb
		at := strings.index_byte(f.name, '-')
		if at < 0 || !strings.has_suffix(f.name, ".pb") do continue
		if f.name[at + 1:len(f.name) - len(".pb")] in gone && os.remove(f.fullpath) == nil do removed += 1
	}
	return removed
}

// ── Journal ─────────────────────────────────────────────────────────

Journal_Item :: struct {
	name:  string,
	patch: core.Patch,
}

/** Unsent patches in write order (names sort by stamp). */
records_journal_list :: proc(allocator := context.temp_allocator) -> [dynamic]Journal_Item {
	out := make([dynamic]Journal_Item, allocator)
	dir, derr := os.open(journal_root())
	if derr != nil do return out
	files, ferr := os.read_dir(dir, -1, context.temp_allocator)
	os.close(dir)
	if ferr != nil do return out
	slice.sort_by(files, proc(a, b: os.File_Info) -> bool {return a.name < b.name})
	for f in files {
		if !strings.has_suffix(f.name, ".pb") do continue
		data, err := os.read_entire_file(f.fullpath, allocator)
		if err != nil do continue
		p, ok := core.patch_decode(data, allocator)
		if !ok {
			fmt.eprintfln("[records] journal entry %s undecodable; left in place", f.name)
			continue
		}
		append(&out, Journal_Item{name = strings.clone(f.name, allocator), patch = p})
	}
	return out
}

/**
 * A crash between a journal write and its record write leaves the patch
 * only in the journal: merge every journal patch into its record (merging
 * is idempotent) and rewrite the records it changes. Runs once per open.
 */
@(private = "file")
journal_recover :: proc() {
	pending := make(map[string][dynamic]core.Patch, allocator = context.temp_allocator)
	for item in records_journal_list() {
		p := item.patch
		for e in p.entries do if e.stamp.time > g_records.hlc.last do g_records.hlc.last = e.stamp.time
		list := pending[p.object_id] or_else make([dynamic]core.Patch, context.temp_allocator)
		append(&list, p)
		pending[p.object_id] = list
	}
	for object_id, patches in pending {
		current, has := record_read(record_path(object_id), object_id, context.temp_allocator)
		if !has do current = core.Record{object_id = object_id}
		merged := current
		for p in patches do merged = core.record_apply_patch(merged, p, context.temp_allocator) or_else merged
		if has && core.record_hash(merged) == core.record_hash(current) do continue
		if record_write(merged) do fmt.eprintfln("[records] recovered %s from the journal", object_id)
	}
}

// ── Open ────────────────────────────────────────────────────────────

/**
 * Whether this data folder is from before December 2026, when objects were
 * chains of changes, and was never turned into records. Opening it would
 * show an empty store and write into it.
 */
records_unconverted :: proc() -> bool {
	done, _ := filepath.join({records_root(), ".converted"}, context.temp_allocator)
	if os.exists(done) do return false
	for kind in ([]string{"changes", "bases", "checkpoints"}) {
		dir, _ := filepath.join({g_store.data_root, kind}, context.temp_allocator)
		handle, err := os.open(dir)
		if err != nil do continue
		held, _ := os.read_dir(handle, 1, context.temp_allocator)
		os.close(handle)
		if len(held) > 0 do return true
	}
	return false
}

/** Device table, clock, journal recovery. Caller holds the lock. */
records_open :: proc() {
	if g_records.opened do return
	g_records.opened = true
	if records_unconverted() {
		fmt.eprintfln("[records] %s holds objects in the old format, which this version no longer reads. Nothing was changed. Start it once with the version tagged before-chain-removal, which converts it, then with this one.", g_store.data_root)
		os.exit(1)
	}
	os.make_directory(g_store.data_root)
	os.make_directory(records_root())
	os.make_directory(journal_root())
	devices_load()
	hlc_load()
	before := len(g_records.devices)
	g_records.local = device_index(device_id())
	if len(g_records.devices) != before && !devices_save() do fmt.eprintfln("[records] cannot write devices.json")
	journal_recover()
}

// ── Commit ──────────────────────────────────────────────────────────

/** Journal one patch under `stamp` (its place in the send order). */
journal_write :: proc(stamp: u64, p: core.Patch) -> bool {
	name := fmt.tprintf("%016x-%s.pb", stamp, p.object_id)
	path, _ := filepath.join({journal_root(), name}, context.temp_allocator)
	os.make_directory(journal_root())
	return write_file_durable(path, core.patch_encode(p, context.temp_allocator))
}

/**
 * Commit a planned change: its patch (stamped now on this device) goes to the
 * journal, then the clock, then the merged record - each written atomically;
 * a crash between journal and record is repaired by journal_recover.
 */
commit_change :: proc(c: ^core.Change) -> bool {
	if !object_id_safe(c.object_id) do return false
	// Its content address: names the layout blocks the change creates.
	digest := core.sha256(core.encode_change(c^, for_hashing = true, allocator = context.temp_allocator))
	c.id = slice.clone(digest[:], context.temp_allocator)

	sync.lock(&g_store.mu)
	defer sync.unlock(&g_store.mu)
	ensure_loaded()
	current, has := g_store.records[c.object_id]
	wall := c.timestamp > 0 ? c.timestamp : unix_ms()
	stamp := core.Stamp{time = core.hlc_now(&g_records.hlc, wall), device = g_records.local}
	p, ok := core.record_patch_for_change(has ? &current : nil, c, stamp)
	if !ok do return false
	if len(p.entries) == 0 do return true
	start := current
	if !has do start = core.Record{object_id = c.object_id}
	merged, mok := core.record_apply_patch(start, p, context.temp_allocator)
	if !mok || !journal_write(stamp.time, p) || !hlc_save() || !record_write(merged) do return false
	store_mark_dirty_locked(c.object_id)
	return true
}

// ── CLI ─────────────────────────────────────────────────────────────

/** `glon-odin journal`: one line per unsent patch, in write order. */
cli_journal :: proc() {
	with_states(proc(_: map[string]^core.Object_State, _: rawptr) {}) // opens the records
	for item in records_journal_list() {
		fmt.printfln("%s %s entries=%d", item.name, item.patch.object_id, len(item.patch.entries))
	}
}
