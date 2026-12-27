package glon

// The store in memory: every object's state as a view of its record
// (records.odin), in a generation arena freed wholesale on invalidation, and
// the atomic file write everything under GLON_DATA goes through.

import "core:os"
import "core:fmt"
import "core:sync"
import "core:time"
import "core:strings"
import "core:path/filepath"
import "core:mem/virtual"
import "core:crypto"
import "../core"

// Full rebuilds are expensive (every record read and decoded); they run at
// startup, every COMPACT_INTERVAL_MS, and whenever incremental reloads have
// parked more than the byte budget below. Commits mark their object dirty;
// ensure_loaded re-reads just those records.
//
// The budget matters more than the timer: an incremental reload re-reads
// the whole object, and the hot objects are the biggest ones (an agent's
// chat is megabytes), so one write can park tens of megabytes of arena garbage. Time alone let the footprint reach 2 GB
// between compactions under ordinary harness traffic.
COMPACT_INTERVAL_MS :: 10 * 60 * 1000
COMPACT_SLACK_FACTOR :: 3               // garbage tolerated as a multiple of the live set
COMPACT_SLACK_BYTES :: 32 * 1024 * 1024 // …plus this, so small corpora still batch writes

Store :: struct {
	data_root: string, // <data>
	mu:        sync.Mutex,
	arena:     virtual.Arena, // owns everything reachable from `states`
	states:    map[string]^core.Object_State,
	dirty:     map[string]bool, // object ids needing an incremental reload
	live_used: uint, // arena.total_used right after the last full rebuild
	loaded_at: i64,
	valid:     bool,
	/** Records parked as damaged by the last full load - surfaced, never silent. */
	quarantined: int,
	/** Ids the space rule purged that the ledger does not name yet (heap keys). */
	vanish_pending: map[string]core.Vanish_Entry,
	/** The record behind each state (arena, like states). */
	records:   map[string]core.Record,
}

g_store: Store

unix_ms :: proc() -> i64 {
	return time.now()._nsec / 1_000_000
}

store_init :: proc(data_root: string) {
	g_store.data_root = data_root
	records_reset()
}

store_invalidate :: proc() {
	sync.lock(&g_store.mu)
	defer sync.unlock(&g_store.mu)
	g_store.valid = false
}

/** Mark one object stale; ensure_loaded re-reads only its record. Caller holds the lock. */
store_mark_dirty_locked :: proc(object_id: string) {
	if g_store.dirty == nil do g_store.dirty = make(map[string]bool)
	if object_id not_in g_store.dirty do g_store.dirty[strings.clone(object_id)] = true
}

object_id_safe :: proc(object_id: string) -> bool {
	return object_id != "" && !strings.contains(object_id, "/") && !strings.contains(object_id, "..") &&
		!strings.contains(object_id, "\\") && !strings.contains(object_id, "\x00")
}

/** Rebuild the state cache when stale. Caller must hold the lock. */
ensure_loaded :: proc() {
	now := time.tick_now()._nsec / 1_000_000

	// Incremental path: reload only dirty objects. Replaced states are parked
	// in the arena — taken only while the parked bytes stay inside the budget,
	// so a hot object cannot balloon the footprint between timed compactions.
	budget := g_store.live_used * COMPACT_SLACK_FACTOR + COMPACT_SLACK_BYTES
	if g_store.valid && now - g_store.loaded_at < COMPACT_INTERVAL_MS && g_store.arena.total_used < budget {
		if len(g_store.dirty) == 0 do return
		alloc := virtual.arena_allocator(&g_store.arena)
		touched := make([dynamic]string, 0, len(g_store.dirty), context.temp_allocator)
		for object_id in g_store.dirty {
			delete_key(&g_store.states, object_id)
			delete_key(&g_store.records, object_id)
			records_load_one(object_id, alloc)
			append(&touched, strings.clone(object_id, context.temp_allocator))
		}
		for k in g_store.dirty do delete(k)
		clear(&g_store.dirty)
		// A relay copy of a vanished object can race in ahead of the ledger,
		// a ledger reload can vanish objects that are already on disk, and an
		// object can land in a space that is gone. The ledger wins either way.
		ledger_reloaded := false
		for id in touched do if id == VANISH_LOG_ID do ledger_reloaded = true
		if ledger_reloaded {
			enforce_vanished_locked()
		} else {
			enforce_vanished_touched_locked(touched[:])
		}
		return
	}

	// Full rebuild: drop the previous generation entirely.
	if g_store.states != nil {
		delete(g_store.states)
		virtual.arena_destroy(&g_store.arena)
	}
	if g_store.records != nil do delete(g_store.records)
	g_store.records = make(map[string]core.Record)
	_ = virtual.arena_init_growing(&g_store.arena)
	alloc := virtual.arena_allocator(&g_store.arena)
	g_store.states = make(map[string]^core.Object_State)
	if g_store.dirty != nil {
		for k in g_store.dirty do delete(k)
		clear(&g_store.dirty)
	}

	g_store.quarantined = 0
	records_open()
	records_load_all(alloc)
	enforce_vanished_locked()
	g_store.live_used = g_store.arena.total_used
	g_store.loaded_at = now
	g_store.valid = true
}

/** Snapshot accessor: runs `fn` with the states map under the lock. */
with_states :: proc(fn: proc(states: map[string]^core.Object_State, user: rawptr), user: rawptr = nil) {
	sync.lock(&g_store.mu)
	defer sync.unlock(&g_store.mu)
	ensure_loaded()
	fn(g_store.states, user)
}

// ── Writing files ────────────────────────────────────────────────────

/** fsync a directory so a rename into it is durable, not just visible. */
sync_directory :: proc(dir: string) -> bool {
	fd, err := os.open(dir, {.Read}, os.Permissions_Default_File)
	if err != nil do return false
	ok := os.sync(fd) == nil
	return os.close(fd) == nil && ok
}

/** Write bytes to `path` atomically: temp file, fsync, rename, fsync dir. */
write_file_durable :: proc(path: string, data: []byte) -> bool {
	tmp := strings.concatenate({path, ".tmp"}, context.temp_allocator)
	fd, err := os.open(tmp, {.Write, .Create, .Trunc}, os.Permissions_Default_File)
	if err != nil do return false
	ok := true
	off := 0
	for off < len(data) {
		n, werr := os.write(fd, data[off:])
		if werr != nil || n <= 0 { ok = false; break }
		off += n
	}
	if ok do ok = os.sync(fd) == nil
	if os.close(fd) != nil do ok = false
	if !ok {
		_ = os.remove(tmp)
		return false
	}
	if os.rename(tmp, path) != nil {
		_ = os.remove(tmp)
		return false
	}
	return sync_directory(os.dir(path))
}

new_uuid :: proc(allocator := context.allocator) -> string {
	b: [16]byte
	crypto.rand_bytes(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.aprintf(
		"%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x",
		b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15],
		allocator = allocator,
	)
}
