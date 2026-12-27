package core

// Bases: how a store from before records folded an object's changes. A base
// is a Checkpoint with epoch >= 1; the changes made since it carry its hash.
// Nothing writes bases any more: this reads what a device still holds of
// them so the upgrade into records (docs/state-objects.md "Upgrading an
// older store") shows the same object - which held changes replay on the
// current base, and the rebase of those this device wrote on an older one.
// The store reaches it through src/record_convert.odin, the app's replica
// through `sync` classify and rebase.

import "core:encoding/base64"
import "core:encoding/json"
import "core:slice"
import "core:strings"

/** A held change plus the hash of the base it was written on (none = written before bases). */
Delta :: struct {
	change: Change,
	b:      [32]byte,
	tagged: bool,
}

/**
 * How a held change takes part given the current base:
 *   Live                 - replayed on top of the base;
 *   Covered              - folded into the base chain (never replayed again);
 *   Premigration_Covered - an untagged change folded by the epoch-1 base
 *                          (the pre-migration sweep may delete it);
 *   Orphan               - neither, and provably never folded: its writer rebases it;
 *   Stale                - neither, but a base this device never held may
 *                          have folded it: never replayed, never rebased.
 */
Delta_Class :: enum u8 {
	Live,
	Covered,
	Premigration_Covered,
	Orphan,
	Stale,
}

/**
 * Per held change, parallel to the deltas: its class, and what the device
 * does with it under "own changes until a base proves them; everyone else's
 * leftovers are discarded":
 *   own     - written on THIS device (host marker: pending or own), kept until
 *             a base proves it folded; only own orphans are ever rebased;
 *   discard - not own, not live, not waiting for a base still on its way:
 *             another device's leftover, dropped (folded away), never rebased;
 *   proven  - own and folded by a held STRICT ancestor of the current base
 *             (by id, or a copy of its edit is): drop the marker, fold it away.
 *             Folded by the current base alone is not proof: a concurrent
 *             sibling base that wins later may not have folded it.
 */
Classification :: struct {
	current: int, // index into the bases; -1 = no base (everything is Live)
	classes: []Delta_Class,
	own:     []bool,
	discard: []bool,
	proven:  []bool,
}

/** Current-base order: higher epoch, then later created_at, then the lexicographically higher hash. */
base_newer :: proc(a, b: ^Checkpoint) -> bool {
	if a.epoch != b.epoch do return a.epoch > b.epoch
	if a.created_at != b.created_at do return a.created_at > b.created_at
	return string(a.base_hash[:]) > string(b.base_hash[:])
}

/** Index of the current base among `bases` (epoch >= 1 only), -1 when there is none. */
base_current :: proc(bases: []Checkpoint) -> int {
	best := -1
	for &b, i in bases {
		if b.epoch < 1 do continue
		if best < 0 || base_newer(&b, &bases[best]) do best = i
	}
	return best
}

/**
 * Classify every held change of one object against its current base.
 *
 * Live: not covered, and either tagged with the current base or, in Kahn
 * order, built only on live deltas and the base's heads (a pre-migration
 * client writing on the heads it sees, or a delta on a sibling base whose
 * heads the winner shares, needs no rebase).
 *
 * Covered: in covered_ids of the current base or of any held ancestor
 * reached through prev_base (covered_ids only lists what one compaction
 * folded since the previous base).
 *
 * Everything else is an Orphan when the device can prove no base folded it,
 * otherwise Stale. Proof needs every chain base newer than the one the
 * change was written on (`floor` = lowest epoch of the contiguous held
 * chain): written on chain epoch e → floor <= e + 1; on a held sibling base
 * of epoch e → floor <= e; pre-migration or on an unknown base → floor == 1.
 * `pending` (raw id bytes) are changes this device never published: no
 * compactor can have folded them, so they are always decidable.
 *
 * `own` (raw id bytes; `pending` counts as own too) are changes written on
 * this device and not yet proven folded: see Classification. A non-own
 * change written after the current base was created (timestamp >= its
 * created_at) on a base or parent this device cannot place yet is waiting
 * - most likely that base or parent is still on its way (a pointer base
 * whose blob did not load, events out of order) - and is not discarded.
 */
base_classify :: proc(bases: []Checkpoint, deltas: []Delta, pending: map[string]bool, own: map[string]bool, allocator := context.allocator) -> Classification {
	n := len(deltas)
	out := Classification{
		current = base_current(bases),
		classes = make([]Delta_Class, n, allocator),
		own = make([]bool, n, allocator),
		discard = make([]bool, n, allocator),
		proven = make([]bool, n, allocator),
	}
	for d, i in deltas do out.own[i] = string(d.change.id) in pending || string(d.change.id) in own
	if out.current < 0 do return out
	cur := &bases[out.current]

	by_hash := make(map[[32]byte]int, allocator = context.temp_allocator)
	for b, i in bases do if b.epoch >= 1 do by_hash[b.base_hash] = i
	chain_epoch := make(map[[32]byte]i64, allocator = context.temp_allocator)
	// Covered id → folded by a strict ancestor (false: by the current base only).
	covered := make(map[string]bool, allocator = context.temp_allocator)
	first := make(map[string]bool, allocator = context.temp_allocator)
	floor := cur.epoch
	for link := cur; link != nil; {
		chain_epoch[link.base_hash] = link.epoch
		floor = link.epoch
		for id in link.covered_ids {
			covered[string(id)] = covered[string(id)] || link != cur
			if link.epoch == 1 do first[string(id)] = true
		}
		next: ^Checkpoint
		if link.epoch > 1 && len(link.prev_base) == 32 {
			prev: [32]byte
			copy(prev[:], link.prev_base)
			chain_epoch[prev] = link.epoch - 1
			if i, ok := by_hash[prev]; ok && bases[i].epoch == link.epoch - 1 do next = &bases[i]
		}
		link = next
	}

	heads := make(map[string]bool, allocator = context.temp_allocator)
	for h in cur.head_ids do heads[string(h)] = true
	changes := make([]Change, n, context.temp_allocator)
	index := make(map[string]int, allocator = context.temp_allocator)
	for d, i in deltas {
		changes[i] = d.change
		index[string(d.change.id)] = i
	}
	live := make(map[string]bool, allocator = context.temp_allocator)
	for c in topo_sort(changes, context.temp_allocator) {
		id := string(c.id)
		if id in covered do continue
		d := &deltas[index[id]]
		if d.tagged && d.b == cur.base_hash {
			live[id] = true
			continue
		}
		if len(c.parent_ids) == 0 do continue
		built_on_base := true
		for p in c.parent_ids do if string(p) not_in live && string(p) not_in heads {
			built_on_base = false
			break
		}
		if built_on_base do live[id] = true
	}

	orphans := 0
	for &d, i in deltas {
		id := string(d.change.id)
		switch {
		case id in live:
			out.classes[i] = .Live
		case id in covered:
			out.classes[i] = !d.tagged && id in first ? .Premigration_Covered : .Covered
			out.proven[i] = out.own[i] && covered[id]
		case:
			decidable := floor <= 1 || id in pending
			if !decidable && d.tagged {
				if e, known := chain_epoch[d.b]; known {
					decidable = floor <= e + 1
				} else if j, held := by_hash[d.b]; held {
					decidable = floor <= bases[j].epoch
				}
			}
			out.classes[i] = decidable ? .Orphan : .Stale
			if decidable do orphans += 1
		}
	}

	// An orphan whose edit is already live or folded here - another device's
	// rebased copy of it, or the original of a copy - is applied: Covered.
	// Rebasing it again made a new copy each time; a busy object compacting
	// between those copies orphaned every one in turn, without end. Another
	// device's such copy is discarded; an own one is proven once the copy
	// applied is folded by a strict ancestor.
	if orphans > 0 {
		applied := make(map[[32]byte]bool, allocator = context.temp_allocator) // edit key → folded by a strict ancestor
		for &d, i in deltas do if out.classes[i] == .Live || out.classes[i] == .Covered || out.classes[i] == .Premigration_Covered {
			key := edit_key(d.change)
			applied[key] = applied[key] || (out.classes[i] != .Live && covered[string(d.change.id)])
		}
		for &d, i in deltas do if out.classes[i] == .Orphan {
			folded, hit := applied[edit_key(d.change)]
			if !hit do continue
			out.classes[i] = .Covered
			out.proven[i] = out.own[i] && folded
			out.discard[i] = !out.own[i]
		}
	}

	for &d, i in deltas {
		if out.own[i] || (out.classes[i] != .Orphan && out.classes[i] != .Stale) do continue
		out.discard[i] = !waiting(&d, cur, chain_epoch, by_hash, index, heads, covered)
	}
	return out
}

/**
 * A not-live change this device cannot place yet that was written after the
 * current base was created: tagged with a base neither held nor named by the
 * held chain, or naming a parent neither held, a base head nor covered.
 */
@(private = "file")
waiting :: proc(d: ^Delta, cur: ^Checkpoint, chain_epoch: map[[32]byte]i64, by_hash: map[[32]byte]int, index: map[string]int, heads: map[string]bool, covered: map[string]bool) -> bool {
	if d.change.timestamp < cur.created_at do return false
	if d.tagged && d.b not_in chain_epoch && d.b not_in by_hash do return true
	for p in d.change.parent_ids {
		id := string(p)
		if id not_in index && id not_in heads && id not_in covered do return true
	}
	return false
}

/**
 * One edit across every rebased copy of it: object, author, timestamp and
 * ops. A rebase keeps those and replaces only the parents (hence the id) and
 * drops a legacy in-DAG snapshot, so copies share this key and nothing else does.
 */
edit_key :: proc(c: Change) -> [32]byte {
	bare := Change{object_id = c.object_id, ops = c.ops, timestamp = c.timestamp, author = c.author}
	return sha256(encode_change(bare, true, context.temp_allocator))
}

/** The changes of `deltas` classified `class`, input order kept. */
deltas_of :: proc(deltas: []Delta, cls: Classification, class: Delta_Class, allocator := context.allocator) -> []Change {
	out := make([dynamic]Change, 0, len(deltas), allocator)
	for d, i in deltas do if cls.classes[i] == class do append(&out, d.change)
	return out[:]
}

/**
 * state = base.state + Kahn replay of `live`, seeded with the base's heads
 * as already applied: a live delta whose parents are all outside `live` is a
 * root; roots and freed batches sort by hex id exactly like topo_sort.
 * Heads: live heads plus base heads no live delta built on.
 */
state_from_base :: proc(base: ^Checkpoint, live: []Change, allocator := context.allocator, hook: ^Replay_Hook = nil) -> (Object_State, bool) {
	state: Object_State
	state.id = base.object_id
	state.fields = make([dynamic]Value_Entry, allocator)
	state.heads = checkpoint_heads(live, base, allocator)
	sorted := topo_sort(live, context.temp_allocator)
	if len(sorted) != len(live) do return state, false
	ok := replay_apply(&state, &base.state, sorted[:], base.state.updated_at, allocator, hook)
	return state, ok
}

/** Heads of the live set: live ids no live change names as a parent; raw bytes. */
live_heads :: proc(live: []Change, allocator := context.allocator) -> [dynamic][]byte {
	referenced := make(map[string]bool, allocator = context.temp_allocator)
	for c in live do for p in c.parent_ids do referenced[string(p)] = true
	out := make([dynamic][]byte, allocator)
	for c in live do if string(c.id) not_in referenced do append(&out, c.id)
	return out
}

Rebased :: struct {
	orphan: []byte,
	change: Change,
}

/**
 * Rebase this device's own orphans among `deltas` (or only those in `only`,
 * raw ids, when non-empty; another device's orphan is never rebased here:
 * its writer does that) onto `base`. Each new change keeps object_id, ops,
 * author and timestamp; its parent_ids are the base heads ∪ the current live
 * heads ∪ the rebased ids of any orphan parents being rebased with it (so a
 * chain of orphans stays a chain), sorted and deduplicated. Orphans go in
 * Kahn order; the id is the content address. Same inputs → byte-identical
 * changes on every device.
 */
base_rebase :: proc(base: ^Checkpoint, deltas: []Delta, cls: Classification, only: map[string]bool, allocator := context.allocator) -> [dynamic]Rebased {
	live := deltas_of(deltas, cls, .Live, context.temp_allocator)
	common := make(map[string]bool, allocator = context.temp_allocator)
	for h in base.head_ids do common[string(h)] = true
	for h in live_heads(live, context.temp_allocator) do common[string(h)] = true

	orphans := make([dynamic]Change, context.temp_allocator)
	for d, i in deltas {
		if cls.classes[i] != .Orphan || !cls.own[i] do continue
		if len(only) > 0 && string(d.change.id) not_in only do continue
		append(&orphans, d.change)
	}
	renamed := make(map[string][]byte, allocator = context.temp_allocator)
	// Copies of one edit (each device's) rebase once; the rest map onto it.
	by_edit := make(map[[32]byte][]byte, allocator = context.temp_allocator)
	out := make([dynamic]Rebased, allocator)
	for o in topo_sort(orphans[:], context.temp_allocator) {
		key := edit_key(o^)
		if kept, dup := by_edit[key]; dup {
			renamed[string(o.id)] = kept
			continue
		}
		parents := make(map[string]bool, allocator = context.temp_allocator)
		for k in common do parents[k] = true
		for p in o.parent_ids do if id, ok := renamed[string(p)]; ok do parents[string(id)] = true
		keys := make([dynamic]string, 0, len(parents), context.temp_allocator)
		for k in parents do append(&keys, k)
		slice.sort(keys[:])
		c := Change{
			object_id = strings.clone(o.object_id, allocator),
			parent_ids = make([dynamic][]byte, 0, len(keys), allocator),
			ops = slice.clone_to_dynamic(o.ops[:], allocator),
			timestamp = o.timestamp,
			author = strings.clone(o.author, allocator),
		}
		for k in keys do append(&c.parent_ids, slice.clone(transmute([]byte)k, allocator))
		digest := sha256(encode_change(c, true, context.temp_allocator))
		c.id = slice.clone(digest[:], allocator)
		renamed[string(o.id)] = c.id
		by_edit[key] = c.id
		append(&out, Rebased{orphan = o.id, change = c})
	}
	return out
}

// ── JSON boundary ────────────────────────────────────────────────────

@(private = "file")
hex_list :: proc(ids: [][]byte) -> json.Value {
	out := make([dynamic]json.Value, 0, len(ids), context.temp_allocator)
	for id in ids do append(&out, json.String(hex_id(id, context.temp_allocator)))
	return json.Array(out)
}

@(private = "file")
State_Input :: struct {
	bases:   [dynamic]Checkpoint,
	deltas:  [dynamic]Delta,
	pending: map[string]bool,
	own:     map[string]bool,
}

// {bases?: [base64], changes?: [ChangeJSON & {b?: hex}], pending?: [hex], own?: [hex]}
@(private = "file")
state_input :: proc(payload: json.Value) -> (input: State_Input, err: string) {
	input.bases = make([dynamic]Checkpoint, context.temp_allocator)
	input.deltas = make([dynamic]Delta, context.temp_allocator)
	input.pending = make(map[string]bool, allocator = context.temp_allocator)
	input.own = make(map[string]bool, allocator = context.temp_allocator)
	object_id := ""
	same_object :: proc(object_id: ^string, id: string) -> bool {
		if object_id^ == "" do object_id^ = id
		return object_id^ == id
	}
	for item in json_array(payload, "bases") {
		text, is_text := item.(json.String)
		if !is_text do return input, "bases must be base64 strings"
		bytes, ok := bytes_from_base64(string(text), context.temp_allocator)
		if !ok do return input, "invalid base64 base"
		base, dok := decode_checkpoint(bytes, context.temp_allocator)
		if !dok do return input, "invalid protobuf base"
		if base.epoch < 1 do return input, "a base has epoch >= 1"
		if !same_object(&object_id, base.object_id) do return input, "bases and changes must belong to one object"
		append(&input.bases, base)
	}
	ids := make(map[string]bool, allocator = context.temp_allocator)
	for item in json_array(payload, "changes") {
		change, ok := change_from_json(item, context.temp_allocator)
		if !ok do return input, "invalid change JSON"
		if len(change.id) != 32 do return input, "change requires a 32-byte id"
		if change.object_id == "" || !same_object(&object_id, change.object_id) do return input, "bases and changes must belong to one object"
		if string(change.id) in ids do return input, "duplicate change id"
		ids[string(change.id)] = true
		d := Delta{change = change}
		if b := json_str(item, "b"); b != "" {
			raw, hok := hex_bytes(b)
			if !hok || len(raw) != 32 do return input, "change b must be a 32-byte hex base hash"
			copy(d.b[:], raw)
			d.tagged = true
		}
		append(&input.deltas, d)
	}
	for key in ([]string{"pending", "own"}) {
		into := key == "pending" ? &input.pending : &input.own
		for item in json_array(payload, key) {
			text, _ := item.(json.String)
			raw, ok := hex_bytes(string(text))
			if !ok || len(raw) != 32 do return input, key == "pending" ? "pending entries are 32-byte hex change ids" : "own entries are 32-byte hex change ids"
			into^[string(raw)] = true
		}
	}
	return input, ""
}

/**
 * The base actions of sync_dispatch. Bases travel as base64 Checkpoint
 * protobuf (epoch >= 1); changes as ChangeJSON plus `b` (hex hash of the base
 * each was written on, absent = none); `pending` lists change ids this
 * device has never published; `own` the ones it wrote that no base has
 * proven folded yet (pending ones count as own without repeating them).
 *
 *   classify  {bases, changes, pending?, own?} → {base: {hash, epoch} | null, live, covered,
 *             premigrationCovered, orphan, stale, liveHeads, rebase, discard, proven}
 *             (hex id lists; rebase = own orphans, discard = other devices' leftovers
 *             to drop, proven = own changes a held strict ancestor folded)
 *   rebase    {bases, changes, pending?, own?, orphans?: [hex]} → {base: hex, changes:
 *             [{orphan, id, change: ChangeJSON, bytes: base64}]} in Kahn order (own
 *             orphans only)
 */
base_dispatch :: proc(payload: json.Value) -> (json.Value, string) {
	input, err := state_input(payload)
	if err != "" do return nil, err
	bases, deltas := input.bases[:], input.deltas[:]
	switch json_str(payload, "action") {
	case "classify":
		cls := base_classify(bases, deltas, input.pending, input.own, context.temp_allocator)
		lists: [Delta_Class][dynamic]json.Value
		for &list in lists do list = make([dynamic]json.Value, context.temp_allocator)
		rebase := make([dynamic]json.Value, context.temp_allocator)
		discard := make([dynamic]json.Value, context.temp_allocator)
		proven := make([dynamic]json.Value, context.temp_allocator)
		for d, i in deltas {
			id := json.String(hex_id(d.change.id, context.temp_allocator))
			append(&lists[cls.classes[i]], id)
			if cls.classes[i] == .Orphan && cls.own[i] do append(&rebase, id)
			if cls.discard[i] do append(&discard, id)
			if cls.proven[i] do append(&proven, id)
		}
		out := jobj()
		out["base"] = json.Null{}
		if cls.current >= 0 {
			cur := jobj()
			cur["hash"] = json.String(hex_id(bases[cls.current].base_hash[:], context.temp_allocator))
			cur["epoch"] = json.Integer(bases[cls.current].epoch)
			out["base"] = json.Object(cur)
		}
		out["live"] = json.Array(lists[.Live])
		out["covered"] = json.Array(lists[.Covered])
		out["premigrationCovered"] = json.Array(lists[.Premigration_Covered])
		out["orphan"] = json.Array(lists[.Orphan])
		out["stale"] = json.Array(lists[.Stale])
		heads := live_heads(deltas_of(deltas, cls, .Live, context.temp_allocator), context.temp_allocator)
		slice.sort_by(heads[:], proc(a, b: []byte) -> bool { return string(a) < string(b) })
		out["liveHeads"] = hex_list(heads[:])
		out["rebase"] = json.Array(rebase)
		out["discard"] = json.Array(discard)
		out["proven"] = json.Array(proven)
		return json.Object(out), ""
	case "rebase":
		cls := base_classify(bases, deltas, input.pending, input.own, context.temp_allocator)
		if cls.current < 0 do return nil, "rebase needs a base"
		only := make(map[string]bool, allocator = context.temp_allocator)
		for item in json_array(payload, "orphans") {
			text, _ := item.(json.String)
			raw, ok := hex_bytes(string(text))
			if !ok || len(raw) != 32 do return nil, "orphans entries are 32-byte hex change ids"
			only[string(raw)] = true
		}
		base := &bases[cls.current]
		items := make([dynamic]json.Value, context.temp_allocator)
		for r in base_rebase(base, deltas, cls, only, context.temp_allocator) {
			item := jobj()
			item["orphan"] = json.String(hex_id(r.orphan, context.temp_allocator))
			item["id"] = json.String(hex_id(r.change.id, context.temp_allocator))
			item["change"] = change_to_json(r.change, ordered = true)
			item["bytes"] = json.String(base64.encode(encode_change(r.change, false, context.temp_allocator), allocator = context.temp_allocator))
			append(&items, json.Object(item))
		}
		out := jobj()
		out["base"] = json.String(hex_id(base.base_hash[:], context.temp_allocator))
		out["changes"] = json.Array(items)
		return json.Object(out), ""
	}
	return nil, "unknown sync action"
}
