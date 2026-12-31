package core

// State records (docs/state-objects.md): an object stored as its current
// state, every property, block and chat message stamped with a hybrid clock
// time and a device. Two copies merge entry by entry - the larger stamp
// wins - so order and repetition never matter. The Rust engine
// (roostr-engine/src/record.rs) implements the same contract, checked by the
// shared vectors in testdata/record_vectors/.

import "base:runtime"
import "core:encoding/hex"
import "core:encoding/json"
import "core:slice"
import "core:strings"
import "core:unicode/utf8"

// ── Model ────────────────────────────────────────────────────────────

/** `time` = unix ms << 16 | counter; `device` = index in the space's device table. */
Stamp :: struct {
	time:   u64,
	device: u32,
}

Entry_Kind :: enum u8 {
	None,
	Value,   // a property, or the "type" / "deleted" slots
	Block,   // a page block
	Message, // a chat message (custom block "chat")
}

/** BlockBody and MessageBody: one shape, a block minus its id and children. */
Entry_Body :: struct {
	parent:           string, // "" = top level
	position:         string, // fractional key (pin_key_between), sorts siblings
	content:          Block_Content,
	fields:           [dynamic]Value_Entry,
	align:            i64,
	background_color: string,
}

Record_Entry :: struct {
	key:   string,
	stamp: Stamp,
	gone:  bool, // tombstone: removed at `stamp`
	kind:  Entry_Kind,
	value: Value,      // .Value
	body:  Entry_Body, // .Block / .Message
}

/** `type` / `deleted` are absent while their key is "". */
Record :: struct {
	object_id:  string,
	type:       Record_Entry,
	deleted:    Record_Entry,
	fields:     [dynamic]Record_Entry,
	blocks:     [dynamic]Record_Entry,
	messages:   [dynamic]Record_Entry,
	created_at: i64,
}

Patch :: struct {
	object_id: string,
	entries:   [dynamic]Record_Entry,
}

RECORD_TYPE_KEY :: "type"
RECORD_DELETED_KEY :: "deleted"
/** Custom content type of a chat message block (conversation.odin). */
RECORD_MESSAGE_CONTENT :: "chat"
/** Custom content type of a conversation root block; its data is a Conversation (conversation.odin). */
RECORD_DISCUSSION_CONTENT :: "discussion"
/** Conversation participants: one field entry per participant, `participant:<thread block id>:<participant>` = Int list index. */
RECORD_PARTICIPANT_PREFIX :: "participant:"

stamp_ms :: proc(time: u64) -> i64 {
	return i64(time >> 16)
}

stamp_from_ms :: proc(ms: i64, device: u32) -> Stamp {
	return Stamp{time = u64(max(ms, 0)) << 16, device = device}
}

stamp_compare :: proc(a, b: Stamp) -> int {
	if a.time != b.time do return a.time < b.time ? -1 : 1
	if a.device != b.device do return a.device < b.device ? -1 : 1
	return 0
}

// ── Hybrid logical clock ─────────────────────────────────────────────

/** Stamps further ahead of the local wall clock than this are refused. */
HLC_MAX_FUTURE_MS :: 24 * 60 * 60 * 1000

/** The highest stamp time this device issued or saw. */
Hlc :: struct {
	last: u64,
}

/** Next local stamp time: the wall clock, or one past anything seen, whichever is larger. */
hlc_now :: proc(clock: ^Hlc, wall_ms: i64) -> u64 {
	wall := u64(max(wall_ms, 0)) << 16
	clock.last = wall > clock.last ? wall : clock.last + 1
	return clock.last
}

/**
 * Advance past a received stamp so the next local stamp is newer. False (and
 * the clock untouched) when the stamp is more than 24 h ahead of `wall_ms`:
 * the caller refuses it and reports it on the device record's Error.
 */
hlc_observe :: proc(clock: ^Hlc, stamp: Stamp, wall_ms: i64) -> bool {
	if stamp_ms(stamp.time) > wall_ms + HLC_MAX_FUTURE_MS do return false
	if stamp.time > clock.last do clock.last = stamp.time
	return true
}

// ── Canonical encoding ───────────────────────────────────────────────
//
// Proto3 rules (defaults omitted, fields in number order) plus: entries
// sorted by key, every map (Value maps, block fields, custom meta) sorted by
// key with duplicate keys last-wins, a tombstone's body encoded empty, and
// Entry.stamp always present.

@(private = "file")
sorted_value_entries :: proc(entries: []Value_Entry, allocator := context.temp_allocator) -> []Value_Entry {
	out := slice.clone(entries, allocator)
	slice.stable_sort_by(out, proc(a, b: Value_Entry) -> bool {return a.key < b.key})
	n := 0
	for e, i in out {
		if i + 1 < len(out) && out[i + 1].key == e.key do continue // last wins
		out[n] = e
		n += 1
	}
	return out[:n]
}

@(private = "file")
sorted_meta :: proc(pairs: []Str_Pair, allocator := context.temp_allocator) -> [dynamic]Str_Pair {
	sorted := slice.clone(pairs, allocator)
	slice.stable_sort_by(sorted, proc(a, b: Str_Pair) -> bool {return a.key < b.key})
	out := make([dynamic]Str_Pair, allocator)
	for p, i in sorted {
		if i + 1 < len(sorted) && sorted[i + 1].key == p.key do continue
		append(&out, p)
	}
	return out
}

@(private = "file")
encode_value_map_entries :: proc(entries: []Value_Entry, w: ^Writer) {
	for e in sorted_value_entries(entries) {
		entry: Writer
		write_len_prefixed(&entry, 1, transmute([]byte)e.key)
		vw: Writer
		encode_value_canonical(e.value, &vw)
		write_len_prefixed(&entry, 2, vw.buf[:])
		delete(vw.buf)
		write_len_prefixed(w, 1, entry.buf[:])
		delete(entry.buf)
	}
}

/** encode_value with map entries sorted by key at every depth. */
encode_value_canonical :: proc(v: Value, w: ^Writer) {
	#partial switch v.kind {
	case .Map:
		sub: Writer
		encode_value_map_entries(v.entries[:], &sub)
		write_len_prefixed(w, 7, sub.buf[:])
		delete(sub.buf)
	case .List:
		sub: Writer
		for item in v.items {
			iw: Writer
			encode_value_canonical(item, &iw)
			write_len_prefixed(&sub, 1, iw.buf[:])
			delete(iw.buf)
		}
		write_len_prefixed(w, 8, sub.buf[:])
		delete(sub.buf)
	case:
		encode_value(v, w)
	}
}

@(private = "file")
encode_body :: proc(b: Entry_Body, w: ^Writer) {
	write_string_field(w, 1, b.parent)
	write_string_field(w, 2, b.position)
	if b.content.kind != .None {
		content := b.content
		if content.kind == .Custom do content.custom.meta = sorted_meta(content.custom.meta[:])
		cw: Writer
		encode_block_content(content, &cw)
		write_len_prefixed(w, 3, cw.buf[:])
		delete(cw.buf)
	}
	if len(b.fields) > 0 {
		fw: Writer
		encode_value_map_entries(b.fields[:], &fw)
		write_len_prefixed(w, 4, fw.buf[:])
		delete(fw.buf)
	}
	write_i64_field(w, 5, b.align)
	write_string_field(w, 6, b.background_color)
}

/** One Entry message body (no outer tag). */
encode_entry :: proc(e: Record_Entry, w: ^Writer) {
	write_string_field(w, 1, e.key)
	sw: Writer
	if e.stamp.time != 0 {
		write_tag(&sw, 1, 0)
		write_varint(&sw, e.stamp.time)
	}
	if e.stamp.device != 0 {
		write_tag(&sw, 2, 0)
		write_varint(&sw, u64(e.stamp.device))
	}
	write_len_prefixed(w, 2, sw.buf[:])
	delete(sw.buf)
	write_bool_field(w, 3, e.gone)
	field: u64
	switch e.kind {
	case .None:
		return
	case .Value:
		field = 4
	case .Block:
		field = 5
	case .Message:
		field = 6
	}
	bw: Writer
	if !e.gone {
		if e.kind == .Value do encode_value_canonical(e.value, &bw)
		else do encode_body(e.body, &bw)
	}
	write_len_prefixed(w, field, bw.buf[:])
	delete(bw.buf)
}

entry_bytes :: proc(e: Record_Entry, allocator := context.temp_allocator) -> []byte {
	w: Writer
	w.buf = make([dynamic]byte, allocator)
	encode_entry(e, &w)
	return w.buf[:]
}

@(private = "file")
sorted_entries :: proc(entries: []Record_Entry, allocator := context.temp_allocator) -> []Record_Entry {
	out := slice.clone(entries, allocator)
	slice.sort_by(out, proc(a, b: Record_Entry) -> bool {return a.key < b.key})
	return out
}

@(private = "file")
write_entry_field :: proc(w: ^Writer, field: u64, e: Record_Entry) {
	ew: Writer
	encode_entry(e, &ew)
	write_len_prefixed(w, field, ew.buf[:])
	delete(ew.buf)
}

/** The canonical Record protobuf: what record_hash hashes and packs carry. */
record_encode :: proc(r: Record, allocator := context.allocator) -> []byte {
	w: Writer
	w.buf = make([dynamic]byte, allocator)
	write_string_field(&w, 1, r.object_id)
	if r.type.key != "" do write_entry_field(&w, 2, r.type)
	if r.deleted.key != "" do write_entry_field(&w, 3, r.deleted)
	for e in sorted_entries(r.fields[:]) do write_entry_field(&w, 4, e)
	for e in sorted_entries(r.blocks[:]) do write_entry_field(&w, 5, e)
	for e in sorted_entries(r.messages[:]) do write_entry_field(&w, 6, e)
	write_i64_field(&w, 7, r.created_at)
	return w.buf[:]
}

patch_encode :: proc(p: Patch, allocator := context.allocator) -> []byte {
	w: Writer
	w.buf = make([dynamic]byte, allocator)
	write_string_field(&w, 1, p.object_id)
	for e in sorted_entries(p.entries[:]) do write_entry_field(&w, 2, e)
	return w.buf[:]
}

record_hash :: proc(r: Record) -> [32]byte {
	bytes := record_encode(r, context.temp_allocator)
	return sha256(bytes)
}

// ── Merge ────────────────────────────────────────────────────────────

/** True when `a` beats `b`: larger stamp, then larger canonical bytes (equal stamps never happen in practice). */
entry_wins :: proc(a, b: Record_Entry) -> bool {
	if c := stamp_compare(a.stamp, b.stamp); c != 0 do return c > 0
	return strings.compare(string(entry_bytes(a)), string(entry_bytes(b))) > 0
}

@(private = "file")
merge_slot :: proc(a, b: Record_Entry) -> Record_Entry {
	if a.key == "" do return b
	if b.key == "" do return a
	return entry_wins(b, a) ? b : a
}

@(private = "file")
merge_entries :: proc(a, b: []Record_Entry, allocator := context.allocator) -> [dynamic]Record_Entry {
	winners := make(map[string]Record_Entry, allocator = context.temp_allocator)
	for list in ([][]Record_Entry{a, b}) {
		for e in list {
			if current, ok := winners[e.key]; ok && !entry_wins(e, current) do continue
			winners[e.key] = e
		}
	}
	out := make([dynamic]Record_Entry, 0, len(winners), allocator)
	for _, e in winners do append(&out, e)
	slice.sort_by(out[:], proc(x, y: Record_Entry) -> bool {return x.key < y.key})
	return out
}

/**
 * Entry by entry, the larger stamp wins. Commutative, associative,
 * idempotent. False when the records describe different objects.
 */
record_merge :: proc(a, b: Record, allocator := context.allocator) -> (Record, bool) {
	if a.object_id != "" && b.object_id != "" && a.object_id != b.object_id do return {}, false
	out: Record
	out.object_id = a.object_id != "" ? a.object_id : b.object_id
	out.type = merge_slot(a.type, b.type)
	out.deleted = merge_slot(a.deleted, b.deleted)
	out.fields = merge_entries(a.fields[:], b.fields[:], allocator)
	out.blocks = merge_entries(a.blocks[:], b.blocks[:], allocator)
	out.messages = merge_entries(a.messages[:], b.messages[:], allocator)
	out.created_at = a.created_at
	if b.created_at != 0 && (out.created_at == 0 || b.created_at < out.created_at) do out.created_at = b.created_at
	return out, true
}

/** A patch as a record: "type"/"deleted" to their slots, else by body kind. */
patch_to_record :: proc(p: Patch, allocator := context.allocator) -> (Record, bool) {
	r: Record
	r.object_id = p.object_id
	r.fields = make([dynamic]Record_Entry, allocator)
	r.blocks = make([dynamic]Record_Entry, allocator)
	r.messages = make([dynamic]Record_Entry, allocator)
	for e in p.entries {
		switch {
		case e.key == RECORD_TYPE_KEY:
			if e.kind != .Value do return {}, false
			r.type = merge_slot(r.type, e)
		case e.key == RECORD_DELETED_KEY:
			if e.kind != .Value do return {}, false
			r.deleted = merge_slot(r.deleted, e)
		case:
			switch e.kind {
			case .None:
				return {}, false
			case .Value:
				append(&r.fields, e)
			case .Block:
				append(&r.blocks, e)
			case .Message:
				append(&r.messages, e)
			}
		}
	}
	// Duplicate keys inside one patch resolve like any merge.
	empty: Record
	return record_merge(r, empty, allocator)
}

record_apply_patch :: proc(r: Record, p: Patch, allocator := context.allocator) -> (Record, bool) {
	as_record, ok := patch_to_record(p, context.temp_allocator)
	if !ok do return {}, false
	return record_merge(r, as_record, allocator)
}

// ── Fingerprints ─────────────────────────────────────────────────────

record_bucket :: proc(object_id: string) -> u8 {
	return sha256(transmute([]byte)object_id)[0]
}

Fingerprint :: struct {
	buckets: [256][32]byte,
	root:    [32]byte,
}

/** Bucket hash = sha256 of its record hashes in object id order; root = sha256 of the 256 bucket hashes. */
records_fingerprint :: proc(records: []Record) -> Fingerprint {
	ids := make([]string, len(records), context.temp_allocator)
	hashes := make([][32]byte, len(records), context.temp_allocator)
	for r, i in records {
		ids[i] = r.object_id
		hashes[i] = record_hash(r)
	}
	return records_fingerprint_hashes(ids, hashes)
}

/** records_fingerprint from record hashes already taken (`ids[i]` names `hashes[i]`; any order). */
records_fingerprint_hashes :: proc(ids: []string, hashes: [][32]byte) -> Fingerprint {
	Keyed :: struct {
		id:    string,
		index: int,
	}
	keyed := make([]Keyed, len(ids), context.temp_allocator)
	for id, i in ids do keyed[i] = {id, i}
	slice.sort_by(keyed, proc(a, b: Keyed) -> bool {return a.id < b.id})

	per_bucket: [256][dynamic]byte
	for k in keyed {
		bucket := record_bucket(k.id)
		if per_bucket[bucket] == nil do per_bucket[bucket] = make([dynamic]byte, context.temp_allocator)
		append(&per_bucket[bucket], ..hashes[k.index][:])
	}
	fp: Fingerprint
	all := make([dynamic]byte, 0, 256 * 32, context.temp_allocator)
	for i in 0 ..< 256 {
		fp.buckets[i] = sha256(per_bucket[i][:])
		append(&all, ..fp.buckets[i][:])
	}
	fp.root = sha256(all[:])
	return fp
}

// ── View: record → Object_State ──────────────────────────────────────

/**
 * The record as today's Object_State: live fields; blocks and messages as
 * one tree (children ordered by position then id, preorder from the roots;
 * entries whose parent is gone are not shown); created_at the record's,
 * else the oldest stamp; updated_at the newest stamp. Participant entries
 * are folded back into their discussions and not shown as fields.
 */
record_view :: proc(r: Record, allocator := context.allocator) -> Object_State {
	s: Object_State
	s.id = r.object_id
	s.fields = make([dynamic]Value_Entry, allocator)
	s.blocks = make([dynamic]Block, allocator)
	s.heads = make([dynamic]string, allocator)
	if r.type.key != "" && !r.type.gone && r.type.value.kind == .String do s.type_key = r.type.value.str
	if r.deleted.key != "" && !r.deleted.gone && r.deleted.value.kind == .Bool do s.deleted = r.deleted.value.b

	oldest: u64 = max(u64)
	newest: u64 = 0
	seen := false
	observe :: proc(e: Record_Entry, oldest, newest: ^u64, seen: ^bool) {
		seen^ = true
		oldest^ = min(oldest^, e.stamp.time)
		newest^ = max(newest^, e.stamp.time)
	}
	if r.type.key != "" do observe(r.type, &oldest, &newest, &seen)
	if r.deleted.key != "" do observe(r.deleted, &oldest, &newest, &seen)
	for list in ([][dynamic]Record_Entry{r.fields, r.blocks, r.messages}) {
		for e in list do observe(e, &oldest, &newest, &seen)
	}
	if seen {
		s.created_at = stamp_ms(oldest)
		s.updated_at = stamp_ms(newest)
	}
	if r.created_at != 0 do s.created_at = r.created_at

	for e in sorted_entries(r.fields[:]) {
		if !e.gone && e.kind == .Value do append(&s.fields, Value_Entry{key = e.key, value = e.value})
	}

	nodes := make([dynamic]Record_Entry, context.temp_allocator)
	for list in ([][dynamic]Record_Entry{r.blocks, r.messages}) {
		for e in list {
			if !e.gone && (e.kind == .Block || e.kind == .Message) do append(&nodes, e)
		}
	}
	slice.sort_by(nodes[:], proc(a, b: Record_Entry) -> bool {
		if a.body.parent != b.body.parent do return a.body.parent < b.body.parent
		if a.body.position != b.body.position do return a.body.position < b.body.position
		return a.key < b.key
	})
	// A key in both lists (never written that way) shows once: the first in sort order.
	children := make(map[string][dynamic]string, allocator = context.temp_allocator)
	by_key := make(map[string]Record_Entry, allocator = context.temp_allocator)
	for e in nodes {
		if e.key in by_key do continue
		by_key[e.key] = e
		list := children[e.body.parent] or_else make([dynamic]string, context.temp_allocator)
		append(&list, e.key)
		children[e.body.parent] = list
	}
	stack := make([dynamic]string, context.temp_allocator)
	roots := children[""] or_else nil
	for i := len(roots) - 1; i >= 0; i -= 1 do append(&stack, roots[i])
	emitted := make(map[string]bool, allocator = context.temp_allocator)
	for len(stack) > 0 {
		id := pop(&stack)
		if id in emitted || id == "" do continue
		emitted[id] = true
		e := by_key[id]
		b: Block
		b.id = e.key
		b.children_ids = make([dynamic]string, allocator)
		if kids, ok := children[id]; ok do append(&b.children_ids, ..kids[:])
		b.content = e.body.content
		b.fields = make([dynamic]Value_Entry, allocator)
		append(&b.fields, ..e.body.fields[:])
		b.align = e.body.align
		b.background_color = e.body.background_color
		b.has_content = b.content.kind != .None
		b.has_fields = len(b.fields) > 0
		append(&s.blocks, b)
		for i := len(b.children_ids) - 1; i >= 0; i -= 1 do append(&stack, b.children_ids[i])
	}
	record_view_join_participants(&s, allocator)
	return s
}

/** Field key prefix of the participant entries of discussion `block_id`. */
record_participant_prefix :: proc(block_id: string, allocator := context.temp_allocator) -> string {
	return strings.concatenate({RECORD_PARTICIPANT_PREFIX, block_id, ":"}, allocator)
}

/**
 * A discussion root's content without its participants, and the
 * participants in order (temp-allocated). ok = false (content unchanged)
 * when it is not a conversation, or one whose bytes a split and join would
 * not reproduce exactly (non-canonical encoding, a participant listed twice,
 * a participant that is not UTF-8 and so cannot be an entry key).
 */
record_participants_split :: proc(content: Block_Content) -> (stripped: Block_Content, parts: []string, ok: bool) {
	stripped = content
	if content.kind != .Custom || content.custom.content_type != RECORD_DISCUSSION_CONTENT do return
	conv, dok := decode_conversation(content.custom.data, context.temp_allocator)
	if !dok || string(encode_conversation(conv, context.temp_allocator)) != string(content.custom.data) do return
	seen := make(map[string]bool, allocator = context.temp_allocator)
	for p in conv.participants {
		if p in seen || !utf8.valid_string(p) do return
		seen[p] = true
	}
	parts = conv.participants[:]
	conv.participants = make([dynamic]string, context.temp_allocator)
	stripped.custom.data = encode_conversation(conv, context.temp_allocator)
	ok = true
	return
}

/**
 * Folds participant entries back into their discussions (ordered by
 * (index, id)) and hides every `participant:` field.
 */
@(private = "file")
record_view_join_participants :: proc(s: ^Object_State, allocator := context.allocator) {
	has := false
	for f in s.fields do if strings.has_prefix(f.key, RECORD_PARTICIPANT_PREFIX) {has = true; break}
	if !has do return
	Part :: struct {
		id:    string,
		index: i64,
	}
	for &b in s.blocks {
		if b.content.kind != .Custom || b.content.custom.content_type != RECORD_DISCUSSION_CONTENT do continue
		prefix := record_participant_prefix(b.id)
		parts := make([dynamic]Part, context.temp_allocator)
		for f in s.fields {
			if strings.has_prefix(f.key, prefix) && f.value.kind == .Int do append(&parts, Part{f.key[len(prefix):], f.value.i})
		}
		if len(parts) == 0 do continue
		conv, ok := decode_conversation(b.content.custom.data, context.temp_allocator)
		if !ok do continue
		slice.sort_by(parts[:], proc(x, y: Part) -> bool {return x.index != y.index ? x.index < y.index : x.id < y.id})
		conv.participants = make([dynamic]string, context.temp_allocator)
		for p in parts do append(&conv.participants, p.id)
		b.content.custom.data = encode_conversation(conv, allocator)
	}
	kept := 0
	for f in s.fields {
		if strings.has_prefix(f.key, RECORD_PARTICIPANT_PREFIX) do continue
		s.fields[kept] = f
		kept += 1
	}
	resize(&s.fields, kept)
}

// ── What a change wrote ──────────────────────────────────────────────

/** What is known of an entry after a change was applied. */
Record_Write :: struct {
	seed:    bool, // there before the change, and not written by it
	message: bool, // blocks: last seen as a chat message
	alive:   bool, // blocks: in the tree after the change
}

/** Per entry key, what a change wrote, collected by a replay hook. */
Record_Writes :: struct {
	slots:      map[string]Record_Write, // "type", "deleted"
	fields:     map[string]Record_Write,
	blocks:     map[string]Record_Write, // blocks and messages
	stored:     int, // Block_Tree.storage length at the last call
	live_count: int, // Block_Tree.by_id size at the last call
}

record_block_is_message :: proc(content: Block_Content) -> bool {
	return content.kind == .Custom && content.custom.content_type == RECORD_MESSAGE_CONTENT
}

@(private = "file")
writes_block :: proc(w: ^Record_Writes, id: string, t: ^Block_Tree) {
	if id == "" do return
	entry := w.blocks[id] or_else Record_Write{}
	entry.seed = false
	if b, ok := t.by_id[id]; ok {
		entry.alive = true
		entry.message = record_block_is_message(b.content)
	} else {
		entry.alive = false
	}
	w.blocks[id] = entry
}

/** Replay_Hook.on_change for Record_Writes. */
record_writes_on_change :: proc(data: rawptr, change: ^Change, t: ^Block_Tree) {
	w := (^Record_Writes)(data)
	if change == nil {
		for id, b in t.by_id do w.blocks[id] = Record_Write{seed = true, alive = true, message = record_block_is_message(b.content)}
		w.stored = len(t.storage)
		w.live_count = len(t.by_id)
		return
	}
	for op in change.ops {
		switch op.kind {
		case .None:
		case .Object_Create:
			w.slots[RECORD_TYPE_KEY] = {}
			w.slots[RECORD_DELETED_KEY] = {}
		case .Object_Delete:
			w.slots[RECORD_DELETED_KEY] = {}
		case .Field_Set, .Field_Delete:
			w.fields[op.key] = {}
		case .Block_Add, .Block_Move:
			writes_block(w, op.kind == .Block_Add ? op.block.id : op.block_id, t)
			// Side and replace placement rewraps or removes the target.
			if op.position == POS_LEFT || op.position == POS_RIGHT || op.position == POS_REPLACE {
				writes_block(w, op.target_id, t)
			}
		case .Block_Remove, .Block_Update, .Block_Set_Align, .Block_Set_Background:
			writes_block(w, op.block_id, t)
		}
	}
	// Blocks the change created (its own and deterministic layout blocks).
	for b in t.storage[w.stored:] do writes_block(w, b.id, t)
	created := len(t.storage) - w.stored
	// Something left the tree (a removed subtree, an unwrapped layout): its
	// removal is this change's write. Plain appends skip the scan.
	if len(t.by_id) < w.live_count + created {
		for id, &entry in w.blocks {
			if entry.alive && id not_in t.by_id {
				entry.seed = false
				entry.alive = false
			}
		}
	}
	w.stored = len(t.storage)
	w.live_count = len(t.by_id)
}

// ── JSON (vectors and the "record" ABI method) ───────────────────────

stamp_to_json :: proc(s: Stamp, allocator := context.temp_allocator) -> json.Value {
	o := jobj(allocator)
	o["time"] = json.Integer(i64(s.time))
	o["device"] = json.Integer(i64(s.device))
	return json.Object(o)
}

@(private = "file")
content_to_json :: proc(c: Block_Content, allocator := context.temp_allocator) -> json.Value {
	wrapped := block_to_json(Block{content = c, has_content = true}, allocator, wire = true)
	content, _ := json_field(wrapped, "content")
	return content
}

@(private = "file")
body_to_json :: proc(b: Entry_Body, allocator := context.temp_allocator) -> json.Value {
	o := jobj(allocator)
	o["parent"] = json.String(b.parent)
	o["position"] = json.String(b.position)
	if b.content.kind != .None do o["content"] = content_to_json(b.content, allocator)
	if len(b.fields) > 0 do o["fields"] = fields_to_json(b.fields, allocator)
	if b.align != 0 do o["align"] = json.Integer(b.align)
	if b.background_color != "" do o["backgroundColor"] = json.String(b.background_color)
	return json.Object(o)
}

entry_to_json :: proc(e: Record_Entry, allocator := context.temp_allocator) -> json.Value {
	o := jobj(allocator)
	o["key"] = json.String(e.key)
	o["stamp"] = stamp_to_json(e.stamp, allocator)
	if e.gone do o["gone"] = json.Boolean(true)
	switch e.kind {
	case .None:
	case .Value:
		o["value"] = e.gone ? json.Value(json.Object(jobj(allocator))) : value_to_json(e.value, allocator)
	case .Block:
		o["block"] = e.gone ? json.Value(json.Object(jobj(allocator))) : body_to_json(e.body, allocator)
	case .Message:
		o["message"] = e.gone ? json.Value(json.Object(jobj(allocator))) : body_to_json(e.body, allocator)
	}
	return json.Object(o)
}

@(private = "file")
entries_to_json :: proc(entries: []Record_Entry, allocator := context.temp_allocator) -> json.Value {
	out := make([dynamic]json.Value, allocator)
	for e in sorted_entries(entries, allocator) do append(&out, entry_to_json(e, allocator))
	return json.Array(out)
}

record_to_json :: proc(r: Record, allocator := context.temp_allocator) -> json.Value {
	o := jobj(allocator)
	o["objectId"] = json.String(r.object_id)
	if r.type.key != "" do o["type"] = entry_to_json(r.type, allocator)
	if r.deleted.key != "" do o["deleted"] = entry_to_json(r.deleted, allocator)
	o["fields"] = entries_to_json(r.fields[:], allocator)
	o["blocks"] = entries_to_json(r.blocks[:], allocator)
	o["messages"] = entries_to_json(r.messages[:], allocator)
	o["createdAt"] = json.Integer(r.created_at)
	return json.Object(o)
}

@(private = "file")
body_from_json :: proc(v: json.Value, allocator := context.allocator) -> Entry_Body {
	b: Entry_Body
	b.parent = json_str(v, "parent")
	b.position = json_str(v, "position")
	if content, ok := json_field(v, "content"); ok do b.content = content_from_json(content, allocator)
	b.fields = make([dynamic]Value_Entry, allocator)
	if fields, ok := json_field(v, "fields"); ok do b.fields = fields_from_json(fields, allocator)
	b.align, _ = json_int(v, "align")
	b.background_color = json_str(v, "backgroundColor")
	return b
}

entry_from_json :: proc(v: json.Value, allocator := context.allocator) -> (Record_Entry, bool) {
	if _, ok := v.(json.Object); !ok do return {}, false
	e: Record_Entry
	e.key = json_str(v, "key")
	stamp, has_stamp := json_field(v, "stamp")
	if !has_stamp do return {}, false
	time, _ := json_int(stamp, "time")
	device, _ := json_int(stamp, "device")
	if time < 0 || device < 0 || device > i64(max(u32)) do return {}, false
	e.stamp = Stamp{time = u64(time), device = u32(device)}
	e.gone, _ = json_bool(v, "gone")
	if value, ok := json_field(v, "value"); ok {
		e.kind = .Value
		if !e.gone do e.value = value_from_json(value, allocator)
	} else if body, bok := json_field(v, "block"); bok {
		e.kind = .Block
		if !e.gone do e.body = body_from_json(body, allocator)
	} else if body, mok := json_field(v, "message"); mok {
		e.kind = .Message
		if !e.gone do e.body = body_from_json(body, allocator)
	}
	return e, true
}

@(private = "file")
entries_from_json :: proc(v: json.Value, key: string, allocator := context.allocator) -> ([dynamic]Record_Entry, bool) {
	out := make([dynamic]Record_Entry, allocator)
	field, present := json_field(v, key)
	if !present || field == nil do return out, true
	items, ok := field.(json.Array)
	if !ok do return out, false
	for item in items {
		e, eok := entry_from_json(item, allocator)
		if !eok do return out, false
		append(&out, e)
	}
	return out, true
}

record_from_json :: proc(v: json.Value, allocator := context.allocator) -> (Record, bool) {
	if _, ok := v.(json.Object); !ok do return {}, false
	r: Record
	r.object_id = json_str(v, "objectId")
	for slot in ([]string{RECORD_TYPE_KEY, RECORD_DELETED_KEY}) {
		value, present := json_field(v, slot)
		if !present || value == nil do continue
		if _, null := value.(json.Null); null do continue
		e, ok := entry_from_json(value, allocator)
		if !ok || e.kind != .Value do return {}, false
		e.key = slot
		if slot == RECORD_TYPE_KEY do r.type = e
		else do r.deleted = e
	}
	ok: bool
	if r.fields, ok = entries_from_json(v, "fields", allocator); !ok do return {}, false
	if r.blocks, ok = entries_from_json(v, "blocks", allocator); !ok do return {}, false
	if r.messages, ok = entries_from_json(v, "messages", allocator); !ok do return {}, false
	r.created_at, _ = json_int(v, "createdAt")
	return r, true
}

patch_from_json :: proc(v: json.Value, allocator := context.allocator) -> (Patch, bool) {
	if _, ok := v.(json.Object); !ok do return {}, false
	p: Patch
	p.object_id = json_str(v, "objectId")
	ok: bool
	if p.entries, ok = entries_from_json(v, "entries", allocator); !ok do return {}, false
	return p, true
}
