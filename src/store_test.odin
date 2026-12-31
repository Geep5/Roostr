package glon

// The store's durability contract: what it writes is written atomically, and
// a file that does not hold what its name says is parked, never shown as
// genuine and never skipped without a word.
//
// The store is global (`g_store`), and the test runner is threaded, so the
// stateful assertions live in ONE test rather than racing each other over
// the same struct.

import "core:fmt"
import "core:os"
import "core:path/filepath"
import "core:strings"
import "core:testing"
import "../core"

@(private = "file")
change_for :: proc(object_id: string, value: string) -> core.Change {
	c: core.Change
	c.object_id = object_id
	c.timestamp = 1
	c.ops = make([dynamic]core.Operation, context.temp_allocator)
	append(&c.ops, core.Operation{kind = .Object_Create, type_key = "note"})
	append(&c.ops, core.Operation{kind = .Field_Set, key = "name", value = core.string_value(value)})
	return c
}

/** A fresh data folder; the caller removes it. */
test_root :: proc(name: string) -> string {
	tmp, _ := os.temp_directory(context.temp_allocator)
	root := fmt.aprintf("%s/glon-%s-%s", tmp, name, new_uuid(context.temp_allocator))
	os.make_directory(root)
	return root
}

@(private = "file")
loaded_objects :: proc() -> int {
	count := 0
	with_states(proc(states: map[string]^core.Object_State, user: rawptr) {
		n := cast(^int)user
		n^ = len(states)
	}, &count)
	return count
}

@(test)
store_durability_contract :: proc(t: ^testing.T) {
	root := test_root("store")
	defer os.remove_all(root)
	store_init(root)
	store_invalidate()

	// ── An atomic write leaves exactly the final file ──────────────
	for id in ([]string{"obj-1", "obj-2"}) {
		c := change_for(id, "hello")
		testing.expect(t, commit_change(&c), "commit must succeed")
	}
	testing.expect_value(t, loaded_objects(), 2)
	for dir in ([]string{journal_root(), os.dir(record_path("obj-1"))}) {
		handle, derr := os.open(dir)
		testing.expect(t, derr == nil, dir)
		if derr != nil do continue
		files, _ := os.read_dir(handle, -1, context.temp_allocator)
		os.close(handle)
		// The temp file is renamed, never left for a loader to trip over.
		for f in files do testing.expectf(t, strings.has_suffix(f.name, ".pb"), "left behind: %s", f.name)
	}

	// ── A torn record is parked, and the rest still load ───────────
	// The journal would rebuild it: this one was already sent.
	for item in records_journal_list() {
		path, _ := filepath.join({journal_root(), item.name}, context.temp_allocator)
		testing.expect(t, os.remove(path) == nil)
	}
	whole, _ := os.read_entire_file(record_path("obj-1"), context.temp_allocator)
	testing.expect(t, os.write_entire_file(record_path("obj-1"), whole[:len(whole) / 2]) == nil)
	store_invalidate()
	testing.expect_value(t, loaded_objects(), 1)
	testing.expect_value(t, g_store.quarantined, 1)
	parked, _ := filepath.join({records_root(), ".quarantine", "obj-1.pb"}, context.temp_allocator)
	testing.expect(t, os.exists(parked), "the damaged record is parked under .quarantine")

	device_record_contract(t)
	space_vanish_contract(t)
	old_format_contract(t)
	records_contract(t)
	identity_archive_contract(t)
}

/** A new identity starts from nothing: none of the old one's records, unsent patches or older files stay in place. */
@(private = "file")
identity_archive_contract :: proc(t: ^testing.T) {
	root := test_root("identity")
	defer os.remove_all(root)
	store_init(root)
	store_invalidate()
	theirs := change_for("theirs", "another identity's")
	testing.expect(t, commit_change(&theirs))
	testing.expect_value(t, loaded_objects(), 1)
	old_object(t, root)
	mine := change_for("mine", "a record")
	testing.expect(t, commit_change(&mine))
	arch := identity_archive("logout")
	testing.expect_value(t, loaded_objects(), 0)
	testing.expect_value(t, len(records_journal_list()), 0)
	for name in ([]string{"records", "journal", "changes"}) {
		kept, _ := filepath.join({arch, name}, context.temp_allocator)
		testing.expectf(t, os.exists(kept), "%s is parked, not deleted", name)
	}
	testing.expect(t, commit_change(&mine), "the emptied store takes writes")
	testing.expect_value(t, loaded_objects(), 1)
}

/** What a store from before records leaves in its folder: one change of one object. */
@(private = "file")
old_object :: proc(t: ^testing.T, root: string) {
	dir, _ := filepath.join({root, "changes", "an-object"}, context.temp_allocator)
	testing.expect(t, os.make_directory_all(dir) == nil || os.exists(dir))
	path, _ := filepath.join({dir, "00.pb"}, context.temp_allocator)
	testing.expect(t, os.write_entire_file(path, []byte{1}) == nil)
}

/** A folder in the old format is recognized, so it never opens as an empty store; one that was converted, or is new, opens. */
@(private = "file")
old_format_contract :: proc(t: ^testing.T) {
	root := test_root("old-format")
	defer os.remove_all(root)
	store_init(root)
	testing.expect(t, !records_unconverted(), "a new folder")
	old_object(t, root)
	testing.expect(t, records_unconverted(), "changes, and nothing says they were converted")
	os.make_directory(records_root())
	done, _ := filepath.join({records_root(), ".converted"}, context.temp_allocator)
	testing.expect(t, os.write_entire_file(done, transmute([]byte)string("{}")) == nil)
	testing.expect(t, !records_unconverted(), "converted")
}
