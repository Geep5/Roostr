package core

import "core:encoding/json"
import "core:fmt"
import "core:slice"
import "core:strings"

// All returned memory belongs to the caller's request allocator.
Mutation_Input :: struct {
 states: map[string]^Object_State,
 timestamp: i64,
 author: string,
 id_seed: string,
 key_id: i64,
 // The writing install (payload `device`); "" = the author. Directory
 // counts are kept per device (directory.odin).
 device: string,
}
Mutation_Plan :: struct {
 changes: [dynamic]Change,
 result: map[string]json.Value,
 vanish_ids: [dynamic]string,
 next_id: int,
 // Directories a repair in this plan built from the vault after it;
 // directory_maintain leaves them alone.
 directories_built: [dynamic]string,
}
mutation_id :: proc(plan: ^Mutation_Plan, input: Mutation_Input) -> string {
 n := plan.next_id
 plan.next_id += 1
 if n == 0 do return input.id_seed
 return fmt.tprintf("%s-%d", input.id_seed, n)
}
mutation_add :: proc(plan: ^Mutation_Plan, input: Mutation_Input, object_id: string, ops: []Operation) {
 c := Change{object_id = object_id, timestamp = input.timestamp, author = input.author}
 c.ops = make([dynamic]Operation, context.temp_allocator)
 append(&c.ops, ..ops)
 append(&plan.changes, c)
}
mutation_with_states :: proc(states: map[string]^Object_State, visit: proc(map[string]^Object_State, rawptr), user: rawptr) {
 visit(states, user)
}

// Membership values may reference a native store generation that commits invalidate.
mutation_clone_value :: proc(value: Value) -> Value {
 out := value
 out.str = strings.clone(value.str, context.temp_allocator)
 out.link_target = strings.clone(value.link_target, context.temp_allocator)
 out.link_relation = strings.clone(value.link_relation, context.temp_allocator)
 out.bytes = make([]byte, len(value.bytes), context.temp_allocator)
 copy(out.bytes, value.bytes)
 out.strings = make([dynamic]string, context.temp_allocator)
 for s in value.strings do append(&out.strings, strings.clone(s, context.temp_allocator))
 out.entries = make([dynamic]Value_Entry, context.temp_allocator)
 for e in value.entries do append(&out.entries, Value_Entry{key = strings.clone(e.key, context.temp_allocator), value = mutation_clone_value(e.value)})
 out.items = make([dynamic]Value, context.temp_allocator)
 for item in value.items do append(&out.items, mutation_clone_value(item))
 return out
}

mutation_vanish_ops :: proc(ids: []string, timestamp: i64, ledger_exists: bool, prefix := VANISH_KEY_PREFIX) -> [dynamic]Operation {
 ops := make([dynamic]Operation, context.temp_allocator)
 if !ledger_exists {
  append(&ops, Operation{kind = .Object_Create, type_key = VANISH_LOG_TYPE})
  append(&ops, Operation{kind = .Field_Set, key = "name", value = string_value("Vanished objects")})
 }
 for id in ids do append(&ops, Operation{kind = .Field_Set, key = fmt.tprintf("%s%s", prefix, id), value = int_value(timestamp)})
 return ops
}

DISCUSSION_ID :: "__discussion__"
string_value :: proc(s: string) -> Value {
	return Value{kind = .String, str = s}
}

int_value :: proc(i: i64) -> Value {
	return Value{kind = .Int, i = i}
}

bool_value :: proc(b: bool) -> Value {
	return Value{kind = .Bool, b = b}
}

list_value :: proc(items: []Value, allocator := context.temp_allocator) -> Value {
	v := Value{kind = .List}
	v.items = make([dynamic]Value, allocator)
	append(&v.items, ..items)
	return v
}

/**
 * Plan one mutation, then hold it to the vanish ledger: nothing may be
 * written into a vanished object or space, whichever host asks. A device
 * that has not heard of a deletion yet can still write; the ledger and the
 * space rule drop that write everywhere once it arrives.
 */
mutation_plan :: proc(parsed: json.Value, input: Mutation_Input) -> (Mutation_Plan, string) {
 plan, err := mutation_plan_action(parsed, input)
 if err != "" do return plan, err
 if links_err := mutation_sync_links(&plan, input); links_err != "" do return plan, links_err
 // Every action, seeding and bootstrap included, keeps the directories in step.
 directory_maintain(&plan, input)
 vanished := vanished_from_ledger(input.states[VANISH_LOG_ID])
 for &change in plan.changes {
  gone := change_vanished_by(vanished, &change, input.states[change.object_id])
  if gone == "" do continue
  if gone == change.object_id do return plan, fmt.tprintf("object %q was deleted - nothing can be written to it", gone)
  return plan, fmt.tprintf("space %q was deleted - nothing can be written into it", gone)
 }
 return plan, ""
}

/**
 * An object's hidden `links` property mirrors its body: the targets of its
 * link blocks (custom "link", meta.target) and file blocks (custom "file",
 * meta.fileId), in block-tree order, each once. Backlinks and the graph read
 * it, so every change that touches blocks carries the matching Field_Set
 * (or Field_Delete when the body links nothing) - whichever host or
 * importer wrote the blocks. A change whose result already matches gains
 * nothing.
 */
LINKS_KEY :: "links"

block_link_target :: proc(b: Block) -> string {
	if !block_links(b.content) do return ""
	key := b.content.custom.content_type == "link" ? "target" : "fileId"
	for p in b.content.custom.meta do if p.key == key do return p.value
	return ""
}

body_link_targets :: proc(blocks: []Block) -> [dynamic]string {
	out := make([dynamic]string, context.temp_allocator)
	for b in blocks {
		target := block_link_target(b)
		if target != "" && !slice.contains(out[:], target) do append(&out, target)
	}
	return out
}

@(private = "file")
links_field_targets :: proc(fields: []Value_Entry) -> (targets: [dynamic]string, present: bool) {
	targets = make([dynamic]string, context.temp_allocator)
	for e in fields {
		if e.key != LINKS_KEY do continue
		present = true
		if e.value.kind == .Link && e.value.link_target != "" do append(&targets, e.value.link_target)
		for item in e.value.items do if item.kind == .Link && item.link_target != "" do append(&targets, item.link_target)
	}
	return
}

@(private = "file")
block_links :: proc(b: Block_Content) -> bool {
	return b.kind == .Custom && (b.custom.content_type == "link" || b.custom.content_type == "file")
}

mutation_sync_links :: proc(plan: ^Mutation_Plan, input: Mutation_Input) -> string {
	for i in 0 ..< len(plan.changes) {
		change := &plan.changes[i]
		touches := false
		// Adds of plain blocks and updates between plain contents keep the
		// body's targets as they are: compare against the stored body
		// without replaying it (chat posts land here on long threads).
		neutral := true
		for op in change.ops {
			#partial switch op.kind {
			case .Block_Add:
				touches = true
				if block_links(op.block.content) do neutral = false
			case .Block_Update:
				touches = true
				if block_links(op.content) do neutral = false
			case .Block_Remove, .Block_Move:
				touches = true
				neutral = false
			}
		}
		if !touches do continue
		for prev in plan.changes[:i] do if prev.object_id == change.object_id do neutral = false
		stored := input.states[change.object_id]
		if neutral && stored != nil {
			for op in change.ops do if op.kind == .Block_Update {
				for b in stored.blocks do if b.id == op.block_id && block_links(b.content) do neutral = false
			}
		}

		body: [dynamic]string
		current: [dynamic]string
		present: bool
		if neutral {
			if stored != nil do body = body_link_targets(stored.blocks[:])
			else do body = make([dynamic]string, context.temp_allocator)
			fields := make([dynamic]Value_Entry, context.temp_allocator)
			if stored != nil do for e in stored.fields do if e.key == LINKS_KEY do append(&fields, e)
			for op in change.ops {
				#partial switch op.kind {
				case .Field_Set: if op.key == LINKS_KEY do fields_set(&fields, op.key, op.value)
				case .Field_Delete: if op.key == LINKS_KEY do fields_delete(&fields, op.key)
				}
			}
			current, present = links_field_targets(fields[:])
		} else {
			seed: ^Snapshot
			snapshot: Snapshot
			if stored != nil {
				snapshot = Snapshot{id = stored.id, type_key = stored.type_key, fields = stored.fields, blocks = stored.blocks, deleted = stored.deleted, created_at = stored.created_at, updated_at = stored.updated_at}
				seed = &snapshot
			}
			sorted := make([dynamic]^Change, context.temp_allocator)
			for &prev in plan.changes[:i + 1] do if prev.object_id == change.object_id do append(&sorted, &prev)
			state := Object_State{id = change.object_id}
			// A plan that makes the tree cyclic is refused at commit; leave it alone.
			if !replay_apply(&state, seed, sorted[:], 0, context.temp_allocator) do continue
			body = body_link_targets(state.blocks[:])
			current, present = links_field_targets(state.fields[:])
		}
		if slice.equal(body[:], current[:]) && (len(body) > 0 || !present) do continue
		if len(body) == 0 {
			append(&change.ops, Operation{kind = .Field_Delete, key = LINKS_KEY})
		} else {
			items := make([dynamic]Value, context.temp_allocator)
			for target in body do append(&items, Value{kind = .Link, link_target = target, link_relation = LINKS_KEY})
			append(&change.ops, Operation{kind = .Field_Set, key = LINKS_KEY, value = list_value(items[:])})
		}
		if err := mutation_size_guard(change^); err != "" do return err
	}
	return ""
}

mutation_plan_action :: proc(parsed: json.Value, input: Mutation_Input) -> (Mutation_Plan, string) {
 plan := Mutation_Plan{changes = make([dynamic]Change, context.temp_allocator), result = jobj(), vanish_ids = make([dynamic]string, context.temp_allocator), directories_built = make([dynamic]string, context.temp_allocator)}
 if _, ok := parsed.(json.Object); !ok do return plan, "mutation params must be an object"
 action := json_str(parsed, "action")
 if input.author == "" do return plan, "author required"
 if input.id_seed == "" do return plan, "id_seed required"
 for key in ([]string{"block", "content", "value"}) {
  if value, present := json_field(parsed, key); present {
   if _, valid := value.(json.Object); !valid do return plan, fmt.tprintf("%s must be an object", key)
  }
 }
 if fields, present := json_field(parsed, "fields"); present {
  _, object_ok := fields.(json.Object)
  _, array_ok := fields.(json.Array)
  if !object_ok && !array_ok do return plan, "fields must be an object or ordered pairs"
 }
	switch action {
	case "message_send", "message_deliver", "message_delivery_error", "message_processing", "message_retry":
		err := message_mutation(&plan, parsed, input)
		return plan, err
	case "create":
		type_key := json_str(parsed, "type_key")
		if type_key == "" do type_key = "note"
		// A caller-chosen id makes creation idempotent across machines: an
		// importer that derives the id from its source (a Gmail thread) and
		// runs on two computers at once writes ONE object - concurrent
		// creates merge in the object's DAG, and blocks added under fixed
		// ids are skipped on replay when already there. Create-if-absent:
		// an id this replica already holds (live or binned) changes nothing
		// and answers `existed`, so a late create never resets its fields.
		id := json_str(parsed, "id")
		if id != "" {
			if len(id) > 128 do return plan, "id longer than 128 characters"
			for c in id {
				if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_' || c == '.' || c == ':') do return plan, "id may hold only letters, digits and - _ . :"
			}
			Ctx :: struct {
				id:    string,
				found: ^bool,
			}
			found := false
			ctx := Ctx{id, &found}
			mutation_with_states(input.states, proc(states: map[string]^Object_State, user: rawptr) {
				c := cast(^Ctx)user
				_, c.found^ = states[c.id]
			}, &ctx)
			if found {
				extra := jobj()
				extra["id"] = json.String(strings.clone(id, context.temp_allocator))
				extra["existed"] = json.Boolean(true)
				plan.result = extra
				return plan, ""
			}
		} else {
			id = mutation_id(&plan, input)
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		append(&ops, Operation{kind = .Object_Create, type_key = type_key})
		name := json_str(parsed, "name")
		// An empty name stays empty: the title input shows an "Untitled"
		// placeholder instead, so typing needs no delete-first.
		append(&ops, Operation{kind = .Field_Set, key = "name", value = string_value(name)})
		has_channel := false
		if fields, ok := json_field(parsed, "fields"); ok {
			for e in fields_from_json(fields, context.temp_allocator) {
				if e.key == "channel" do has_channel = true
				append(&ops, Operation{kind = .Field_Set, key = e.key, value = e.value})
			}
		}
		// Every object belongs to a space (Anytype invariant): unassigned
		// creations land in the oldest channel instead of floating into
		// whichever space happens to be the display default.
		// A Finder session (harness finder.ts) is the one exception: a person's private
		// scratch chat, it stays out of every space - in their own stream.
		if !has_channel && type_key != "channel" && type_key != "finder_session" {
			ch := oldest_channel_id(input.states)
			if ch != "" do append(&ops, Operation{kind = .Field_Set, key = "channel", value = string_value(ch)})
		}
		// Its type's agents are on it from the start (after any it was given).
		if object_has_own_agent(type_key) {
			channel := ""
			agent_op := -1
			for op, i in ops {
				if op.kind != .Field_Set do continue
				if op.key == "channel" && op.value.kind == .String do channel = op.value.str
				if op.key == "agent" do agent_op = i
			}
			if def := type_def_in(input.states, type_key, channel); def != nil {
				from_type := object_agents(def.fields)
				if len(from_type) > 0 {
					given := agent_op >= 0 ? agents_in_value(ops[agent_op].value) : make([dynamic]string, context.temp_allocator)
					merged := make([dynamic]string, context.temp_allocator)
					append(&merged, ..given[:])
					for a in from_type {
						seen := false
						for m in merged do if m == a do seen = true
						if !seen do append(&merged, a)
					}
					if agent_op >= 0 do ops[agent_op].value = agent_list_value(merged[:])
					else do append(&ops, Operation{kind = .Field_Set, key = "agent", value = agent_list_value(merged[:])})
				}
			}
		}
		if type_key == "agent" {
			created := make([dynamic]Value_Entry, context.temp_allocator)
			for op in ops do if op.kind == .Field_Set do append(&created, Value_Entry{key = op.key, value = op.value})
			if op, needed := agent_error_op(created); needed do append(&ops, op)
		}
		// The body rides in the same Change: one event creates the whole object.
		blocks_json, has_blocks := json_field(parsed, "blocks")
		if has_blocks {
			_, _, berr := append_batch_blocks(&plan, input, &ops, blocks_json, map[string]bool{})
			if berr != "" do return plan, berr
		}
		mutation_add(&plan, input, id, ops[:])
		// Back-dating: an imported object keeps its source's creation time.
		// createdAt is the timestamp of the Change holding Object_Create
		// (dag.odin replay_apply), so only a caller-chosen id - an import -
		// may set it, and never into the future.
		if created_at, has_created := json_int(parsed, "created_at"); has_created {
			if json_str(parsed, "id") == "" do return plan, "created_at needs a caller-chosen id"
			if created_at <= 0 || created_at > input.timestamp do return plan, "created_at must be a past unix-ms time"
			plan.changes[len(plan.changes) - 1].timestamp = created_at
		}
		if has_blocks {
			if err := mutation_size_guard(plan.changes[len(plan.changes) - 1]); err != "" do return plan, err
		}
		extra := jobj()
		extra["id"] = json.String(strings.clone(id, context.temp_allocator))
		plan.result = extra
		return plan, ""

	// Append a block tree (and set fields) on an existing object as ONE
	// Change - an importer's merge, or the continuation of a create whose
	// body did not fit one change. Blocks the object already holds are
	// skipped, so a resumed append writes only what is missing and a fully
	// applied one commits nothing.
	case "blocks_append":
		object_id := json_str(parsed, "object_id")
		if object_id == "" do return plan, "object_id required"
		Probe :: struct {
			id:    string,
			found: bool,
		}
		probe := Probe{id = object_id}
		mutation_with_states(input.states, proc(states: map[string]^Object_State, user: rawptr) {
			p := cast(^Probe)user
			st, ok := states[p.id]
			p.found = ok && !st.deleted
		}, &probe)
		if !probe.found do return plan, "object not found"
		ops := make([dynamic]Operation, context.temp_allocator)
		if fields, ok := json_field(parsed, "fields"); ok {
			for e in fields_from_json(fields, context.temp_allocator) do append(&ops, Operation{kind = .Field_Set, key = e.key, value = e.value})
		}
		added, skipped := 0, 0
		if blocks_json, ok := json_field(parsed, "blocks"); ok {
			berr: string
			added, skipped, berr = append_batch_blocks(&plan, input, &ops, blocks_json, object_block_ids(input.states, object_id))
			if berr != "" do return plan, berr
		}
		extra := jobj()
		extra["id"] = json.String(strings.clone(object_id, context.temp_allocator))
		extra["added"] = json.Integer(i64(added))
		extra["skipped"] = json.Integer(i64(skipped))
		plan.result = extra
		if len(ops) == 0 do return plan, ""
		mutation_add(&plan, input, object_id, ops[:])
		if err := mutation_size_guard(plan.changes[len(plan.changes) - 1]); err != "" do return plan, err
		return plan, ""

	case "block_add":
		object_id := json_str(parsed, "object_id")
		block_json, has_block := json_field(parsed, "block")
		if object_id == "" || !has_block {
			return plan, "object_id and block required"
		}
		block := block_from_json(block_json, context.temp_allocator)
		if block.id == "" do block.id = mutation_id(&plan, input)
		position, _ := json_int(parsed, "position")
		target_id := json_str(parsed, "target_id")
		ops := make([dynamic]Operation, context.temp_allocator)
		// insert_to degrades an unknown target to a root block rather than
		// losing it, so adding into a discussion that doesn't exist yet
		// silently orphans the block: present in the object, absent from
		// the thread. chat_post has always guarded this by prepending an
		// idempotent root add (replay skips it when the id exists); do the
		// same here so the agent harness's first write to a fresh chat
		// lands in the thread instead of beside it.
		if target_id == DISCUSSION_ID {
			root_meta := make([dynamic]Str_Pair, context.temp_allocator)
			append(&ops, Operation {
				kind      = .Block_Add,
				block     = Block{id = DISCUSSION_ID, content = {kind = .Custom, custom = {content_type = "discussion", meta = root_meta}}},
				target_id = "",
				position  = 0,
			})
		}
		append(&ops, Operation{kind = .Block_Add, block = block, target_id = target_id, position = position})
		mutation_add(&plan, input, object_id, ops[:])
		return plan, ""

	case "block_update":
		object_id := json_str(parsed, "object_id")
		content_json, has_content := json_field(parsed, "content")
		block_id := json_str(parsed, "block_id")
		if object_id == "" || block_id == "" || !has_content {
			return plan, "object_id, block_id, content required"
		}
		op := Operation {
			kind     = .Block_Update,
			block_id = block_id,
			content  = content_from_json(content_json, context.temp_allocator),
		}
		mutation_add(&plan, input, object_id, {op})
		return plan, ""

	case "block_move":
		object_id := json_str(parsed, "object_id")
		position, _ := json_int(parsed, "position")
		op := Operation {
			kind      = .Block_Move,
			block_id  = json_str(parsed, "block_id"),
			target_id = json_str(parsed, "target_id"),
			position  = position,
		}
		if object_id == "" || op.block_id == "" {
			return plan, "object_id and block_id required"
		}
		mutation_add(&plan, input, object_id, {op})
		return plan, ""

	case "block_remove":
		object_id := json_str(parsed, "object_id")
		op := Operation{kind = .Block_Remove, block_id = json_str(parsed, "block_id")}
		if object_id == "" || op.block_id == "" {
			return plan, "object_id and block_id required"
		}
		mutation_add(&plan, input, object_id, {op})
		return plan, ""

	// -- Tables (Anytype BlockTableCreate + row/column ops) --------
	//
	// A table is an ordinary block subtree (see glon.proto TableContent),
	// so every action below is just Block_Adds/Removes bundled into ONE
	// Change - atomic, and replays like any other block edit.

	case "table_create":
		object_id := json_str(parsed, "object_id")
		if object_id == "" {
			return plan, "object_id required"
		}
		rows, has_rows := json_int(parsed, "rows")
		cols, has_cols := json_int(parsed, "cols")
		if !has_rows || rows < 1 do rows = 3
		if !has_cols || cols < 1 do cols = 3
		if rows > 65536 || cols > 65536 || rows > 65536 / cols do return plan, "table exceeds 65536 cells"
		position, _ := json_int(parsed, "position")
		ops := make([dynamic]Operation, context.temp_allocator)
		tid := mutation_id(&plan, input)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = tid, content = {kind = .Table}},
			target_id = json_str(parsed, "target_id"),
			position  = position,
		})
		cols_layout := mutation_id(&plan, input)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = cols_layout, content = {kind = .Layout, layout_style = LAYOUT_TABLE_COLUMNS}},
			target_id = tid,
			position  = POS_INNER,
		})
		col_ids := make([dynamic]string, context.temp_allocator)
		for _ in 0 ..< cols {
			cid := mutation_id(&plan, input)
			append(&col_ids, cid)
			append(&ops, Operation {
				kind      = .Block_Add,
				block     = Block{id = cid, content = {kind = .Table_Column}},
				target_id = cols_layout,
				position  = POS_INNER,
			})
		}
		rows_layout := mutation_id(&plan, input)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = rows_layout, content = {kind = .Layout, layout_style = LAYOUT_TABLE_ROWS}},
			target_id = tid,
			position  = POS_INNER,
		})
		for _ in 0 ..< rows {
			rid := mutation_id(&plan, input)
			append(&ops, Operation {
				kind      = .Block_Add,
				block     = Block{id = rid, content = {kind = .Table_Row}},
				target_id = rows_layout,
				position  = POS_INNER,
			})
			append_cell_ops(&ops, rid, col_ids[:])
		}
		mutation_add(&plan, input, object_id, ops[:])
		extra := jobj()
		extra["id"] = json.String(tid)
		plan.result = extra
		return plan, ""

	case "table_row_add":
		object_id := json_str(parsed, "object_id")
		table_id := json_str(parsed, "table_id")
		shape := table_shape(input.states, object_id, table_id)
		if !shape.found {
			return plan, "table not found"
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		rid := mutation_id(&plan, input)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = rid, content = {kind = .Table_Row}},
			target_id = shape.rows_layout,
			position  = POS_INNER,
		})
		append_cell_ops(&ops, rid, shape.col_ids[:])
		mutation_add(&plan, input, object_id, ops[:])
		return plan, ""

	case "table_col_add":
		object_id := json_str(parsed, "object_id")
		table_id := json_str(parsed, "table_id")
		shape := table_shape(input.states, object_id, table_id)
		if !shape.found {
			return plan, "table not found"
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		cid := mutation_id(&plan, input)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = cid, content = {kind = .Table_Column}},
			target_id = shape.cols_layout,
			position  = POS_INNER,
		})
		for rid in shape.row_ids {
			append(&ops, Operation {
				kind      = .Block_Add,
				block     = Block{id = fmt.tprintf("%s-%s", rid, cid), content = {kind = .Text}},
				target_id = rid,
				position  = POS_INNER,
			})
		}
		mutation_add(&plan, input, object_id, ops[:])
		return plan, ""

	case "table_col_remove":
		object_id := json_str(parsed, "object_id")
		table_id := json_str(parsed, "table_id")
		column_id := json_str(parsed, "column_id")
		shape := table_shape(input.states, object_id, table_id)
		if !shape.found || column_id == "" {
			return plan, "table not found"
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		append(&ops, Operation{kind = .Block_Remove, block_id = column_id})
		for rid in shape.row_ids {
			append(&ops, Operation{kind = .Block_Remove, block_id = fmt.tprintf("%s-%s", rid, column_id)})
		}
		mutation_add(&plan, input, object_id, ops[:])
		return plan, ""

	// -- Discussion (Anytype object chat: reply + emoji reactions) --
	//
	// Messages are blocks under a "__discussion__" root: custom content
	// {contentType:"chat", meta:{author, ts, text, replyTo, reactions}}.
	// reactions is a JSON object emoji -> [author ids]. Block adds merge
	// cleanly across devices; a reaction toggle is a whole-message LWW.
	// (Clients now post reactions as lines instead: chat_post `reaction`.)

	case "chat_post":
		object_id := json_str(parsed, "object_id")
		text := json_str(parsed, "text")
		// `files`: File object ids attached to the message (pasted images).
		// Stored comma-joined in the message meta; a message may be only files.
		files := make([dynamic]string, context.temp_allocator)
		if files_value, ok := json_field(parsed, "files"); ok {
			if arr, is_array := files_value.(json.Array); is_array {
				for item in arr {
					if s, is_string := item.(json.String); is_string && s != "" do append(&files, string(s))
				}
			}
		}
		// `reaction`: an emoji reaction to the message `reply_to`, stored as
		// its own chat line (kind "reaction"); `removed` takes it back. The
		// latest line per (author, emoji, replyTo) wins. Text may be empty.
		reaction := json_str(parsed, "reaction")
		if object_id == "" do return plan, "object_id and text required"
		if reaction != "" {
			if json_str(parsed, "reply_to") == "" do return plan, "reaction needs reply_to"
			if len(files) > 0 do return plan, "reaction cannot carry files"
		} else if text == "" && len(files) == 0 {
			return plan, "object_id and text required"
		}
		// An object holds many conversations: the human thread plus the
		// agent-to-agent ones. Absent `thread_id` means the human thread,
		// which is what every existing caller wants.
		thread_id := json_str(parsed, "thread_id")
		if thread_id == "" do thread_id = DISCUSSION_ID
		if thread_id != DISCUSSION_ID && !conversation_exists(input.states, object_id, thread_id) {
			// A typo must not mint a ghost thread with no metadata: threads
			// are opened explicitly by `conversation_open`. The legacy human
			// root is the sole exception, auto-created below as it always was.
			return plan, "conversation not found"
		}
		if conversation, found := conversation_load(input.states, object_id, thread_id); found && conversation.kind == .Agent_To_Agent {
			return plan, "a2a exchanges are read-only to chat_post; use message_send"
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		if thread_id == DISCUSSION_ID {
			// Idempotent: replay skips the add when the id already exists.
			root_meta := make([dynamic]Str_Pair, context.temp_allocator)
			append(&ops, Operation {
				kind      = .Block_Add,
				block     = Block{id = DISCUSSION_ID, content = {kind = .Custom, custom = {content_type = "discussion", meta = root_meta}}},
				target_id = "",
				position  = 0,
			})
		}
		meta := make([dynamic]Str_Pair, context.temp_allocator)
		// `as_author` lets the local agent harness post as the agent
		// identity; default is this device's key-derived author id.
		author := json_str(parsed, "as_author")
		if author == "" do author = input.author
		append(&meta, Str_Pair{key = "author", value = author})
		append(&meta, Str_Pair{key = "ts", value = fmt.tprintf("%d", input.timestamp)})
		append(&meta, Str_Pair{key = "text", value = text})
		if len(files) > 0 {
			append(&meta, Str_Pair{key = "files", value = strings.join(files[:], ",", context.temp_allocator)})
		}
		if reply := json_str(parsed, "reply_to"); reply != "" {
			append(&meta, Str_Pair{key = "replyTo", value = reply})
		}
		// `context`: what the message is about that the person didn't write (the page their
		// browser shows): for the agents answering it, never part of the text shown. 4 KB at most.
		if about := json_str(parsed, "context"); about != "" {
			if len(about) > 4096 do return plan, "context is too long"
			append(&meta, Str_Pair{key = "context", value = about})
		}
		// `tags`: agent ids the message is addressed to without an @Name in its text,
		// stored comma-joined (the harness wakes them as it wakes a mention).
		if tags_value, has_tags := json_field(parsed, "tags"); has_tags {
			tag_list, is_array := tags_value.(json.Array)
			if !is_array do return plan, "tags must be a list of agent ids"
			tags := make([dynamic]string, context.temp_allocator)
			for item in tag_list {
				tag, is_string := item.(json.String)
				if !is_string || tag == "" || strings.contains(string(tag), ",") do return plan, "tags must be a list of agent ids"
				append(&tags, string(tag))
			}
			if len(tags) > 0 do append(&meta, Str_Pair{key = "tags", value = strings.join(tags[:], ",", context.temp_allocator)})
		}
		if reaction != "" {
			append(&meta, Str_Pair{key = "kind", value = "reaction"})
			append(&meta, Str_Pair{key = "emoji", value = reaction})
			if removed, _ := json_bool(parsed, "removed"); removed {
				append(&meta, Str_Pair{key = "removed", value = "1"})
			}
		}
		// The agent's work behind its reply (live progress, core/live.odin):
		// `thinking` a JSON array of {kind, text, ts}, `thought_ms` how long it worked.
		if value, present := json_field(parsed, "thinking"); present && value != nil {
			thinking, is_string := value.(json.String)
			if !is_string do return plan, "thinking must be a string (a JSON array)"
			if thinking != "" {
				if !json_depth_ok(transmute([]byte)string(thinking)) do return plan, "thinking must be a JSON array"
				steps, perr := json.parse(transmute([]byte)string(thinking), allocator = context.temp_allocator)
				if _, is_array := steps.(json.Array); perr != nil || !is_array do return plan, "thinking must be a JSON array"
				append(&meta, Str_Pair{key = "thinking", value = string(thinking)})
			}
		}
		if _, present := json_field(parsed, "thought_ms"); present {
			ms, ok := json_int(parsed, "thought_ms")
			if !ok || ms < 0 do return plan, "thought_ms must be an integer >= 0"
			append(&meta, Str_Pair{key = "thought_ms", value = fmt.tprintf("%d", ms)})
		}
		mid := mutation_id(&plan, input)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = mid, content = {kind = .Custom, custom = {content_type = "chat", meta = meta}}},
			target_id = thread_id,
			position  = POS_INNER,
		})
		// A quiet-timer repeat (repeat.odin `after`): a message in the human
		// chat restarts its clock, in the same change as the message.
		if thread_id == DISCUSSION_ID {
			if current, recurring := repeat_state_value(input, object_id); recurring {
				offset, has_offset := json_int(parsed, "tz_offset_min")
				if _, present := json_field(parsed, "tz_offset_min"); !present || !has_offset do offset, _ = repeat_entry_int(current, "tz_offset")
				if restarted, moved := repeat_after_message(current, input.timestamp, offset); moved {
					append(&ops, Operation{kind = .Field_Set, key = REPEAT_KEY, value = restarted})
				}
			}
		}
		mutation_add(&plan, input, object_id, ops[:])
		extra := jobj()
		extra["id"] = json.String(mid)
		extra["threadId"] = json.String(thread_id)
		plan.result = extra
		return plan, ""

	case "live_publish":
		// Live progress (core/live.odin): validated and handed to the host's
		// stream and relays; no change, nothing persisted.
		value, _ := json_field(parsed, "event")
		live, err := live_event_normalize(value)
		if err != "" do return plan, err
		origin, origin_error := live_origin(parsed)
		if origin_error != "" do return plan, origin_error
		relay, relay_error := live_relay(parsed)
		if relay_error != "" do return plan, relay_error
		plan.result["live"] = live
		plan.result["origin"] = json.String(origin)
		if !relay do plan.result["relay"] = json.Boolean(false)
		return plan, ""

	case "signal_publish":
		// Live-line signalling (core/signal.odin): validated and handed to the
		// host's stream and relays; no change, nothing persisted.
		value, _ := json_field(parsed, "event")
		signal, err := signal_event_normalize(value)
		if err != "" do return plan, err
		origin, origin_error := live_origin(parsed)
		if origin_error != "" do return plan, origin_error
		space, space_error := signal_space(parsed)
		if space_error != "" do return plan, space_error
		plan.result["signal"] = signal
		plan.result["origin"] = json.String(origin)
		if space != "" do plan.result["space"] = json.String(space)
		return plan, ""

	case "conversation_open":
		// Mints a new conversation root in the object. The Conversation
		// message rides in the root block's `custom.data`, so the object's
		// protobuf carries what the thread IS - kind, participants, title -
		// not just its messages.
		object_id := json_str(parsed, "object_id")
		if object_id == "" do return plan, "object_id required"
		kind := conversation_kind_from_key(json_str(parsed, "kind"))
		if kind == .Unspecified do return plan, "kind must be human, a2a, or agent_private"
		mid := mutation_id(&plan, input)
		root_id := conversation_root_id(mid, context.temp_allocator)
		conversation := Conversation {
			id           = root_id,
			kind         = kind,
			title        = json_str(parsed, "title"),
			created_at   = input.timestamp,
			opened_by    = input.author,
			closed       = false,
			participants = make([dynamic]string, context.temp_allocator),
		}
		if opener := json_str(parsed, "as_author"); opener != "" do conversation.opened_by = opener
		if about := json_str(parsed, "about_message_id"); about != "" do conversation.about_message_id = about
		if list_value, ok := json_field(parsed, "participants"); ok {
			if arr, is_array := list_value.(json.Array); is_array {
				for item in arr {
					if s, is_string := item.(json.String); is_string do append(&conversation.participants, string(s))
				}
			}
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		append(&ops, Operation {
			kind      = .Block_Add,
			block     = Block {
				id = root_id,
				content = {
					kind = .Custom,
					custom = {
						content_type = "discussion",
						data = encode_conversation(conversation, context.temp_allocator),
						meta = make([dynamic]Str_Pair, context.temp_allocator),
					},
				},
			},
			target_id = "",
			position  = 0,
		})
		mutation_add(&plan, input, object_id, ops[:])
		extra := jobj()
		extra["id"] = json.String(root_id)
		plan.result = extra
		return plan, ""

	case "conversation_update":
		// Whole-message LWW on the root, same discipline as a reaction
		// toggle: the fields a caller omits keep their current values, and
		// unknown fields written by a newer client survive the rewrite.
		object_id := json_str(parsed, "object_id")
		thread_id := json_str(parsed, "thread_id")
		if object_id == "" || thread_id == "" do return plan, "object_id and thread_id required"
		current, found := conversation_load(input.states, object_id, thread_id)
		if !found do return plan, "conversation not found"
		if title, has := json_field(parsed, "title"); has {
			if s, is_string := title.(json.String); is_string do current.title = string(s)
		}
		if closed, has := json_field(parsed, "closed"); has {
			if b, is_bool := closed.(json.Boolean); is_bool do current.closed = bool(b)
		}
		if list_value, has := json_field(parsed, "participants"); has {
			if arr, is_array := list_value.(json.Array); is_array {
				replacement := make([dynamic]string, context.temp_allocator)
				for item in arr {
					if s, is_string := item.(json.String); is_string do append(&replacement, string(s))
				}
				current.participants = replacement
			}
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		// Block_Update replays `content`, not `block` - the op's block field
		// is for adds.
		append(&ops, Operation {
			kind     = .Block_Update,
			block_id = thread_id,
			content  = Block_Content {
				kind = .Custom,
				custom = {
					content_type = "discussion",
					data = encode_conversation(current, context.temp_allocator),
					meta = make([dynamic]Str_Pair, context.temp_allocator),
				},
			},
		})
		mutation_add(&plan, input, object_id, ops[:])
		extra := jobj()
		extra["id"] = json.String(thread_id)
		plan.result = extra
		return plan, ""

	case "chat_react":
		object_id := json_str(parsed, "object_id")
		message_id := json_str(parsed, "message_id")
		emoji := json_str(parsed, "emoji")
		if object_id == "" || message_id == "" || emoji == "" {
			return plan, "object_id, message_id, emoji required"
		}
		meta := block_custom_meta(input.states, object_id, message_id)
		if !meta.found {
			return plan, "message not found"
		}
		me := input.author
		// Reactions live in ONE meta pair: "reactions" -> "emoji|a1,a2;emoji|a1".
		// Odin's json marshal writes emoji object KEYS as \U escapes its own
		// parser (and every other consumer) rejects - so emoji stay in the
		// VALUE, which marshals as plain UTF-8.
		Entry :: struct {
			emoji:   string,
			authors: [dynamic]string,
		}
		entries := make([dynamic]Entry, context.temp_allocator)
		new_meta := make([dynamic]Str_Pair, context.temp_allocator)
		for p in meta.pairs {
			if p.key != "reactions" {
				append(&new_meta, p)
				continue
			}
			for chunk in strings.split(p.value, ";", context.temp_allocator) {
				bar := strings.index(chunk, "|")
				if bar <= 0 do continue
				e := Entry{emoji = chunk[:bar]}
				e.authors = make([dynamic]string, context.temp_allocator)
				for a in strings.split(chunk[bar + 1:], ",", context.temp_allocator) {
					if a != "" do append(&e.authors, a)
				}
				append(&entries, e)
			}
		}
		// Toggle me on the target emoji.
		found_entry := false
		for &e in entries {
			if e.emoji != emoji do continue
			found_entry = true
			had := false
			kept := make([dynamic]string, context.temp_allocator)
			for a in e.authors {
				if a == me {
					had = true
					continue
				}
				append(&kept, a)
			}
			if !had do append(&kept, me)
			e.authors = kept
		}
		if !found_entry {
			e := Entry{emoji = emoji}
			e.authors = make([dynamic]string, context.temp_allocator)
			append(&e.authors, me)
			append(&entries, e)
		}
		chunks := make([dynamic]string, context.temp_allocator)
		for e in entries {
			if len(e.authors) == 0 do continue
			append(&chunks, fmt.tprintf("%s|%s", e.emoji, strings.join(e.authors[:], ",", context.temp_allocator)))
		}
		if len(chunks) > 0 {
			append(&new_meta, Str_Pair{key = "reactions", value = strings.join(chunks[:], ";", context.temp_allocator)})
		}
		op := Operation {
			kind     = .Block_Update,
			block_id = message_id,
			content  = Block_Content{kind = .Custom, custom = {content_type = "chat", meta = new_meta}},
		}
		mutation_add(&plan, input, object_id, {op})
		return plan, ""

	case "block_set_attrs":
		object_id := json_str(parsed, "object_id")
		block_id := json_str(parsed, "block_id")
		ops := make([dynamic]Operation, context.temp_allocator)
		if align, ok := json_int(parsed, "align"); ok {
			append(&ops, Operation{kind = .Block_Set_Align, block_id = block_id, align = align})
		}
		if bg, ok := json_field(parsed, "background_color"); ok {
			if s, sok := bg.(json.String); sok {
				append(&ops, Operation{kind = .Block_Set_Background, block_id = block_id, color = string(s)})
			}
		}
		if object_id == "" || block_id == "" || len(ops) == 0 {
			return plan, "object_id, block_id and at least one attr required"
		}
		mutation_add(&plan, input, object_id, ops[:])
		return plan, ""

	case "set_field":
		object_id := json_str(parsed, "object_id")
		key := json_str(parsed, "key")
		value_json, has_value := json_field(parsed, "value")
		if object_id == "" || key == "" || !has_value {
			return plan, "object_id, key, value required"
		}
		value := value_from_json(value_json, context.temp_allocator)
		// A recurring object is never done: checking it completes the occurrence.
		if key == "done" && value.kind == .Bool && value.b {
			if current, recurring := repeat_state_value(input, object_id); recurring {
				now_ms, tz_offset_min := repeat_clock(parsed, input)
				advanced, err := repeat_advance_ops(current, now_ms, tz_offset_min)
				if err != "" do return plan, err
				mutation_add(&plan, input, object_id, {Operation{kind = .Field_Set, key = REPEAT_KEY, value = advanced}, Operation{kind = .Field_Set, key = "done", value = bool_value(false)}})
				repeat_result(&plan, advanced)
				return plan, ""
			}
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		append(&ops, Operation{kind = .Field_Set, key = key, value = value})
		if s, ok := input.states[object_id]; ok && !s.deleted && s.type_key == "agent" && agent_rule_key(key) {
			if op, needed := agent_error_op(agent_fields_after(s.fields, key, value, false)); needed do append(&ops, op)
		}
		mutation_add(&plan, input, object_id, ops[:])
		if s, ok := input.states[object_id]; ok && !s.deleted && s.type_key == "type" && key == "agent" {
			type_agent_spread(&plan, input, object_id, object_agents(s.fields)[:], agents_in_value(value)[:])
		}
		return plan, ""

	// ── Recurring objects (repeat.odin) ──
	case "repeat_set":
		object_id := json_str(parsed, "object_id")
		rule_json, has_rule := json_field(parsed, "rule")
		if object_id == "" || !has_rule do return plan, "object_id and rule required"
		if _, exists := input.states[object_id]; !exists do return plan, "unknown object"
		now_ms, tz_offset_min := repeat_clock(parsed, input)
		now_local := now_ms + tz_offset_min * REPEAT_MIN_MS
		rule, ok := repeat_rule_from_json(rule_json, tz_offset_min, now_local)
		if !ok do return plan, "invalid repeat rule"
		previous, has_previous := repeat_state_value(input, object_id)
		first: i64
		if rule.after {
			// The clock starts at the newest chat message, or now when that is older.
			from := max(repeat_last_message(input.states[object_id]), now_ms) + tz_offset_min * REPEAT_MIN_MS
			first = repeat_after_next(rule, floor_div(from, REPEAT_MIN_MS))
		} else {
			first = repeat_first(rule, now_local)
		}
		value := repeat_value(rule, first, tz_offset_min, previous, has_previous)
		ops := make([dynamic]Operation, context.temp_allocator)
		append(&ops, Operation{kind = .Field_Set, key = REPEAT_KEY, value = value})
		if done, present := fields_get(input.states[object_id].fields, "done"); present && done.kind == .Bool && done.b {
			append(&ops, Operation{kind = .Field_Set, key = "done", value = bool_value(false)})
		}
		mutation_add(&plan, input, object_id, ops[:])
		repeat_result(&plan, value)
		return plan, ""

	case "repeat_clear":
		object_id := json_str(parsed, "object_id")
		if object_id == "" do return plan, "object_id required"
		if _, recurring := repeat_state_value(input, object_id); !recurring do return plan, "object does not repeat"
		mutation_add(&plan, input, object_id, {Operation{kind = .Field_Delete, key = REPEAT_KEY}})
		return plan, ""

	case "occurrence_complete":
		object_id := json_str(parsed, "object_id")
		if object_id == "" do return plan, "object_id required"
		current, recurring := repeat_state_value(input, object_id)
		if !recurring do return plan, "object does not repeat"
		now_ms, tz_offset_min := repeat_clock(parsed, input)
		advanced, err := repeat_advance_ops(current, now_ms, tz_offset_min)
		if err != "" do return plan, err
		mutation_add(&plan, input, object_id, {Operation{kind = .Field_Set, key = REPEAT_KEY, value = advanced}})
		repeat_result(&plan, advanced)
		return plan, ""

	case "occurrence_move":
		// {object_id, date: "YYYY-MM-DD", by?, reason?}: the next run, once, on that day at the rule's time.
		object_id := json_str(parsed, "object_id")
		if object_id == "" do return plan, "object_id required"
		current, recurring := repeat_state_value(input, object_id)
		if !recurring do return plan, "object does not repeat"
		now_ms, tz_offset_min := repeat_clock(parsed, input)
		moved, err := repeat_move_ops(current, json_str(parsed, "date"), json_str(parsed, "by"), json_str(parsed, "reason"), now_ms, tz_offset_min)
		if err != "" do return plan, err
		mutation_add(&plan, input, object_id, {Operation{kind = .Field_Set, key = REPEAT_KEY, value = moved}})
		repeat_result(&plan, moved)
		return plan, ""

	case "occurrence_fire":
		// The scheduler's idempotency mark: only the current occurrence, only once.
		object_id := json_str(parsed, "object_id")
		for_ms, has_for := json_int(parsed, "for_ms")
		machine := json_str(parsed, "machine")
		if object_id == "" || !has_for || machine == "" do return plan, "object_id, for_ms, machine required"
		current, recurring := repeat_state_value(input, object_id)
		if !recurring do return plan, "object does not repeat"
		next_ms, _ := repeat_entry_int(current, "next")
		if next_ms != for_ms do return plan, "stale occurrence"
		if fired_for, fired := repeat_entry_int(current, "fired_for"); fired && fired_for == for_ms do return plan, "occurrence already fired"
		now_ms, _ := repeat_clock(parsed, input)
		marked := repeat_with(current, "fired_for", int_value(for_ms))
		marked = repeat_with(marked, "fired_at", int_value(now_ms))
		marked = repeat_with(marked, "fired_by", string_value(machine))
		mutation_add(&plan, input, object_id, {Operation{kind = .Field_Set, key = REPEAT_KEY, value = marked}})
		return plan, ""

	case "run_record":
		// Provenance of a run for the current occurrence: {at, machine, conversation?, error?, result?}
		// (`result`: what a run without a turn concluded, e.g. a check that found nothing new).
		object_id := json_str(parsed, "object_id")
		run_json, has_run := json_field(parsed, "run")
		if object_id == "" || !has_run do return plan, "object_id and run required"
		current, recurring := repeat_state_value(input, object_id)
		if !recurring do return plan, "object does not repeat"
		run := Value{kind = .Map}
		run.entries = make([dynamic]Value_Entry, context.temp_allocator)
		for key in ([]string{"machine", "conversation", "error", "result"}) {
			if s := json_str(run_json, key); s != "" do append(&run.entries, Value_Entry{key = key, value = string_value(s)})
		}
		at, has_at := json_int(run_json, "at")
		ran_at := has_at ? at : input.timestamp
		append(&run.entries, Value_Entry{key = "at", value = int_value(ran_at)})
		// Last run: the same moment as a date property, to show, sort and filter by.
		mutation_add(&plan, input, object_id, {Operation{kind = .Field_Set, key = REPEAT_KEY, value = repeat_with(current, "last_run", run)}, Operation{kind = .Field_Set, key = "last_run", value = int_value(ran_at)}})
		return plan, ""

	case "delete_field":
		object_id := json_str(parsed, "object_id")
		key := json_str(parsed, "key")
		if object_id == "" || key == "" {
			return plan, "object_id and key required"
		}
		ops := make([dynamic]Operation, context.temp_allocator)
		append(&ops, Operation{kind = .Field_Delete, key = key})
		if s, ok := input.states[object_id]; ok && !s.deleted && s.type_key == "agent" && agent_rule_key(key) {
			if op, needed := agent_error_op(agent_fields_after(s.fields, key, {}, true)); needed do append(&ops, op)
		}
		mutation_add(&plan, input, object_id, ops[:])
		if s, ok := input.states[object_id]; ok && !s.deleted && s.type_key == "type" && key == "agent" {
			type_agent_spread(&plan, input, object_id, object_agents(s.fields)[:], {})
		}
		return plan, ""

	case "restore":
		object_id := json_str(parsed, "object_id")
		if object_id == "" {
			return plan, "object_id required"
		}
		// Revival = re-create under the object's own type. Replay clears
		// the tombstone; fields, blocks, and history are all still there.
		tk := ""
		{
			Ctx :: struct {
				tk: ^string,
				id: string,
			}
			ctx := Ctx{&tk, object_id}
			mutation_with_states(input.states, proc(states: map[string]^Object_State, user: rawptr) {
				c := cast(^struct {
					tk: ^string,
					id: string,
				})user
				if s, ok := states[c.id]; ok do c.tk^ = strings.clone(s.type_key, context.temp_allocator)
			}, &ctx)
		}
		if tk == "" {
			return plan, "unknown object"
		}
		mutation_add(&plan, input, object_id, {Operation{kind = .Object_Create, type_key = tk}})
		return plan, ""

	case "set_type":
		object_id := json_str(parsed, "object_id")
		type_key := json_str(parsed, "type_key")
		if object_id == "" || type_key == "" {
			return plan, "object_id and type_key required"
		}
		// Replay treats a later Object_Create as "set typeKey" - the
		// object's history, blocks, and fields all survive a retype.
		mutation_add(&plan, input, object_id, {Operation{kind = .Object_Create, type_key = type_key}})
		return plan, ""

	case "delete":
		object_id := json_str(parsed, "object_id")
		if object_id == "" {
			return plan, "object_id required"
		}
		// A type definition takes its instances with it (computed before
		// the tombstone lands).
		instances := type_instance_cascade(input.states, object_id)
		// A property definition takes its values with it.
		rel_ids, rel_key := relation_value_cascade(input.states, object_id)
		mutation_add(&plan, input, object_id, {Operation{kind = .Object_Delete}})
		// The object's own agent (and its chat) go with it.
		cascade := object_agent_cascade(input.states, object_id)
		for cid in cascade do mutation_add(&plan, input, cid, {Operation{kind = .Object_Delete}})
		for iid in instances {
			mutation_add(&plan, input, iid, {Operation{kind = .Object_Delete}})
			icascade := object_agent_cascade(input.states, iid)
			for cid in icascade do mutation_add(&plan, input, cid, {Operation{kind = .Object_Delete}})
		}
		for oid in rel_ids do mutation_add(&plan, input, oid, {Operation{kind = .Field_Delete, key = rel_key}})
		return plan, ""

	// Real deletion: purge the change files and record it in the synced
	// ledger so no device republishes the object and no relay copy is
	// accepted back. `delete` only appends a tombstone.
	case "vanish":
		ids := make([dynamic]string, context.temp_allocator)
		if object_id := json_str(parsed, "object_id"); object_id != "" do append(&ids, object_id)
		if arr, ok := json_field(parsed, "object_ids"); ok {
			if items, aok := arr.(json.Array); aok {
				for item in items do if s, sok := item.(json.String); sok do append(&ids, string(s))
			}
		}
		if len(ids) == 0 {
			return plan, "object_id or object_ids required"
		}
		for id in ids do if id == "__vanished__" {
			return plan, "the vanish ledger cannot be vanished"
		}
		for id in ids {
			if id == "" || strings.contains(id, "/") || strings.contains(id, "..") do return plan, "invalid object id"
		}
		// A type definition takes its instances with it; then each object's
		// own agent (and its chats) vanishes with it. A property
		// definition wipes its values from the survivors first.
		expanded := make([dynamic]string, context.temp_allocator)
		for id in ids {
			append(&expanded, id)
			for iid in type_instance_cascade(input.states, id) do append(&expanded, iid)
			rel_ids, rel_key := relation_value_cascade(input.states, id)
			for oid in rel_ids do mutation_add(&plan, input, oid, {Operation{kind = .Field_Delete, key = rel_key}})
		}
		root_count := len(expanded)
		for i in 0 ..< root_count {
			cascade := object_agent_cascade(input.states, expanded[i])
			for cid in cascade do append(&expanded, cid)
		}
		plan.vanish_ids = expanded
        plan.result["vanished"] = json.Integer(i64(len(expanded)))
        return plan, ""


	// Sweep every tombstone. `delete` leaves the object's changes on disk and
	// on the relays forever; the bin in each space can only reach tombstones
	// whose space still exists, so objects orphaned by a deleted space were
	// unreclaimable by any surface. The daemon collects the set itself rather
	// than trusting a client's list, and reports before it destroys: no
	// `confirm: true`, no writes.
	case "purge_deleted":
		Sweep :: struct {
			ids: [dynamic]string,
		}
		sweep := Sweep{make([dynamic]string, context.temp_allocator)}
		mutation_with_states(input.states, proc(states: map[string]^Object_State, user: rawptr) {
			s := cast(^Sweep)user
			for id, st in states {
				if !st.deleted do continue
				if id == "__vanished__" do continue
				// A removed device record comes back when its device next
				// runs; vanished, it never could.
				if st.type_key == DEVICE_TYPE do continue
				// Cloned, per the convention the cascade helpers follow: these
				// keys belong to the store, and vanish_objects invalidates it
				// (freeing them) before its own broadcast loop reads them back.
				append(&s.ids, strings.clone(id, context.temp_allocator))
			}
			slice.sort(s.ids[:]) // deterministic report and cascade order
		}, &sweep)
		confirmed, _ := json_bool(parsed, "confirm")
		if !confirmed {
			sample := make([dynamic]json.Value, context.temp_allocator)
			for id in sweep.ids do append(&sample, json.String(id))
			extra := jobj()
			extra["wouldPurge"] = json.Integer(i64(len(sweep.ids)))
			extra["ids"] = json.Array(sample)
			plan.result = extra
		return plan, ""
		}
		if len(sweep.ids) == 0 {
			extra := jobj()
			extra["purged"] = json.Integer(0)
			plan.result = extra
		return plan, ""
		}
		plan.vanish_ids = sweep.ids
		purged := len(sweep.ids)
		extra := jobj()
		extra["purged"] = json.Integer(i64(purged))
		plan.result = extra
		return plan, ""

	case "channel_create":
		name := json_str(parsed, "name")
		if name == "" {
			return plan, "name required"
		}
		id := mutation_id(&plan, input)
		empty: []Value
		ops := []Operation{
			{kind = .Object_Create, type_key = "channel"},
			{kind = .Field_Set, key = "name", value = string_value(name)},
			{kind = .Field_Set, key = "iconEmoji", value = string_value(json_str(parsed, "icon"))},
			{kind = .Field_Set, key = "members", value = list_value(empty)},
			{kind = .Field_Set, key = "keyId", value = int_value(1)},
		}
		mutation_add(&plan, input, id, ops)
		mutation_seed_space_defaults(&plan, input, id)
		// A new space's objects are all in this plan: its directory is
		// complete from the start, even on a device that holds little else.
		directory_repair(&plan, input, only_space = id)
		extra := jobj()
		extra["id"] = json.String(strings.clone(id, context.temp_allocator))
		extra["key_id"] = json.Integer(1)
		plan.result = extra
		return plan, ""

	case "channel_member_add":
		channel_id := json_str(parsed, "channel_id")
		npub := json_str(parsed, "npub")
		if channel_id == "" || npub == "" {
			return plan, "channel_id and npub required"
		}
		role := json_str(parsed, "role")
		if role == "" do role = "writer"
		members := channel_members(input.states, channel_id)
		exists := false
		for m in members do if m.key == npub do exists = true
		if !exists {
			entry := Value{kind = .Map}
			entry.entries = make([dynamic]Value_Entry, context.temp_allocator)
			append(&entry.entries, Value_Entry{key = "npub", value = string_value(npub)})
			append(&entry.entries, Value_Entry{key = "role", value = string_value(role)})
			items := make([dynamic]Value, context.temp_allocator)
			for m in members do append(&items, m.value)
			append(&items, entry)
			op := Operation{kind = .Field_Set, key = "members", value = list_value(items[:])}
			mutation_add(&plan, input, channel_id, {op})
		}
		return plan, ""

	case "channel_member_remove":
		channel_id := json_str(parsed, "channel_id")
		npub := json_str(parsed, "npub")
		if channel_id == "" || npub == "" {
			return plan, "channel_id and npub required"
		}
		members := channel_members(input.states, channel_id)
		items := make([dynamic]Value, context.temp_allocator)
		for m in members do if m.key != npub do append(&items, m.value)
		key_id := input.key_id
		if key_id < 1 do return plan, "key_id required"
		ops := []Operation{
			{kind = .Field_Set, key = "members", value = list_value(items[:])},
			{kind = .Field_Set, key = "keyId", value = int_value(key_id)},
		}
		mutation_add(&plan, input, channel_id, ops)
		extra := jobj()
		extra["key_id"] = json.Integer(key_id)
		plan.result = extra
		return plan, ""

	case "channel_key_rotate":
		channel_id := json_str(parsed, "channel_id")
		if channel_id == "" {
			return plan, "channel_id required"
		}
		key_id := input.key_id
		if key_id < 1 do return plan, "key_id required"
		op := Operation{kind = .Field_Set, key = "keyId", value = int_value(key_id)}
		mutation_add(&plan, input, channel_id, {op})
		extra := jobj()
		extra["key_id"] = json.Integer(key_id)
		plan.result = extra
		return plan, ""

	// Leaving a shared space someone else owns: it goes from every replica of
	// this identity (the ledger syncs to its other devices) and nothing is
	// asked of the relays, so the owner and other members keep it. The host
	// drops the space key; only hosts know who owns a space.
	case "space_leave":
		channel_id := json_str(parsed, "channel_id")
		if channel_id == "" do return plan, "channel_id required"
		space, known := input.states[channel_id]
		if !known || space.type_key != "channel" do return plan, "unknown space"
		_, ledger_exists := input.states[VANISH_LOG_ID]
		ops := mutation_vanish_ops([]string{channel_id}, input.timestamp, ledger_exists, LEFT_KEY_PREFIX)
		mutation_add(&plan, input, VANISH_LOG_ID, ops[:])
		plan.result["left"] = json.String(strings.clone(channel_id, context.temp_allocator))
		return plan, ""


 case "seed_space_defaults":
  channel_id := json_str(parsed, "channel_id")
  if channel_id == "" do return plan, "channel_id required"
  mutation_seed_space_defaults(&plan, input, channel_id)
  return plan, ""
 case "bootstrap_space_defaults":
  mutation_bootstrap_space_defaults(&plan, input)
  return plan, ""
 // Rebuild the directories from the whole vault; only right where the whole vault is held.
 case "directories_repair":
  directory_repair(&plan, input)
  return plan, ""
 // This device's record (device.odin): written on start, when what it
 // holds changes, and every DEVICE_SEEN_MS while it runs; a renamed one.
 case "device_seen":
  err := device_seen_plan(&plan, input, parsed)
  return plan, err
 case "device_rename":
  err := device_rename_plan(&plan, input, parsed)
  return plan, err
 // Pin an object to its space's sidebar, last (as the app's Pin to space),
 // or take it off. Pinning a pinned object keeps its place.
 case "pin", "unpin":
  object_id := json_str(parsed, "object_id")
  if object_id == "" do return plan, "object_id required"
  obj, ok := input.states[object_id]
  if !ok || obj.deleted do return plan, "unknown object"
  pinned := field_string(obj.fields, PIN_KEY) != ""
  if action == "unpin" {
   if pinned do mutation_add(&plan, input, object_id, {Operation{kind = .Field_Delete, key = PIN_KEY}})
   return plan, ""
  }
  if pinned do return plan, ""
  default_space := pins_default_space(input.states)
  space := field_string(obj.fields, "channel")
  if space == "" do space = default_space
  key := pin_key_between(pins_last_key(input.states, space, default_space), "", false)
  mutation_add(&plan, input, object_id, {Operation{kind = .Field_Set, key = PIN_KEY, value = string_value(key)}})
  return plan, ""
 // Take every space's bundled All Objects query off the sidebar, once
 // (pins_unpin_all_once). `object_ids` limits it to those queries.
 case "unpin_all_objects_once":
  ids := make([dynamic]string, context.temp_allocator)
  if value, present := json_field(parsed, "object_ids"); present {
   items, ok := value.(json.Array)
   if !ok do return plan, "object_ids must be an array"
   for item in items {
    id, is_string := item.(json.String)
    if !is_string do return plan, "object_ids must be strings"
    append(&ids, string(id))
   }
  } else {
   for id in input.states do if strings.has_prefix(id, ALL_OBJECTS_PREFIX) do append(&ids, strings.clone(id, context.temp_allocator))
   slice.sort(ids[:])
  }
  pins_unpin_all_once(&plan, input, ids[:])
  return plan, ""
 case:
  return plan, fmt.tprintf("unknown action %q", action)
 }
}

channel_members :: proc(states: map[string]^Object_State, channel_id: string) -> [dynamic]Value_Entry {
	out := make([dynamic]Value_Entry, context.temp_allocator)
	Ctx :: struct {
		id:  string,
		out: ^[dynamic]Value_Entry,
	}
	ctx := Ctx{channel_id, &out}
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^struct {
			id:  string,
			out: ^[dynamic]Value_Entry,
		})user
		s, ok := states[c.id]
		if !ok do return
		v, vok := fields_get(s.fields, "members")
		if !vok || v.kind != .List do return
		for item in v.items {
			if item.kind != .Map do continue
			npub := ""
			for e in item.entries do if e.key == "npub" && e.value.kind == .String do npub = e.value.str
			append(c.out, Value_Entry{key = strings.clone(npub, context.temp_allocator), value = mutation_clone_value(item)})
		}
	}, &ctx)
	return out
}
type_instance_cascade :: proc(states: map[string]^Object_State, object_id: string) -> [dynamic]string {
	out := make([dynamic]string, context.temp_allocator)
	Ctx :: struct {
		out: ^[dynamic]string,
		id:  string,
	}
	ctx := Ctx{&out, object_id}
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^struct {
			out: ^[dynamic]string,
			id:  string,
		})user
		def, ok := states[c.id]
		if !ok || def.type_key != "type" do return
		key, kok := fields_get(def.fields, "key")
		if !kok || key.kind != .String || key.str == "" do return
		ch := ""
		if v, vok := fields_get(def.fields, "channel"); vok && v.kind == .String do ch = v.str
		for _, s in states {
			if s.deleted || s.id == c.id do continue
			if s.type_key != key.str do continue
			sch := ""
			if v, vok := fields_get(s.fields, "channel"); vok && v.kind == .String do sch = v.str
			if sch != ch do continue
			append(c.out, strings.clone(s.id, context.temp_allocator))
		}
	}, &ctx)
	slice.sort(out[:])
	return out
}

// ── Type agents ──────────────────────────────────────────────────────
//
// Agents on a type are on every object of it: adding one to the type adds
// it to each of the type's objects in its space (after their own agents),
// removing one takes it off them, and a new object of the type starts with
// them (`create`).

/** The guest list a value for `agent` holds (links or strings). */
agents_in_value :: proc(value: Value) -> [dynamic]string {
	fields := make([dynamic]Value_Entry, context.temp_allocator)
	append(&fields, Value_Entry{key = "agent", value = value})
	return object_agents(fields)
}

agent_list_value :: proc(ids: []string) -> Value {
	items := make([dynamic]Value, context.temp_allocator)
	for id in ids do append(&items, Value{kind = .Link, link_target = id, link_relation = "agent"})
	return list_value(items[:])
}

/** The type definition (`type` object) of `type_key` in space `channel`, if any. */
type_def_in :: proc(states: map[string]^Object_State, type_key, channel: string) -> ^Object_State {
	for _, s in states {
		if s.deleted || s.type_key != "type" do continue
		if field_string(s.fields, "key") == type_key && field_string(s.fields, "channel") == channel do return s
	}
	return nil
}

/** A type's guest list went `before` → `after`: the same change on each of its objects. */
type_agent_spread :: proc(plan: ^Mutation_Plan, input: Mutation_Input, type_id: string, before, after: []string) {
	has :: proc(xs: []string, x: string) -> bool {
		for y in xs do if y == x do return true
		return false
	}
	added := make([dynamic]string, context.temp_allocator)
	removed := make([dynamic]string, context.temp_allocator)
	for a in after do if !has(before, a) do append(&added, a)
	for b in before do if !has(after, b) do append(&removed, b)
	if len(added) == 0 && len(removed) == 0 do return
	for id in type_instance_cascade(input.states, type_id) {
		obj := input.states[id]
		if obj == nil || !object_has_own_agent(obj.type_key) do continue
		current := object_agents(obj.fields)
		next := make([dynamic]string, context.temp_allocator)
		for a in current do if !has(removed[:], a) && !has(next[:], a) do append(&next, a)
		for a in added do if !has(next[:], a) do append(&next, a)
		same := len(next) == len(current)
		if same do for a, i in next do if current[i] != a { same = false; break }
		if same do continue
		if len(next) == 0 do mutation_add(plan, input, id, {Operation{kind = .Field_Delete, key = "agent"}})
		else do mutation_add(plan, input, id, {Operation{kind = .Field_Set, key = "agent", value = agent_list_value(next[:])}})
	}
}

// ── Relation-value cascade ───────────────────────────────────────────
//
// Deleting a property definition wipes that field from every live
// object in the def's space: a value whose meaning is gone is noise
// that would silently resurrect if the key were ever reused.
relation_value_cascade :: proc(states: map[string]^Object_State, object_id: string) -> (ids: [dynamic]string, key: string) {
	ids = make([dynamic]string, context.temp_allocator)
	Ctx :: struct {
		ids: ^[dynamic]string,
		key: ^string,
		id:  string,
	}
	ctx := Ctx{&ids, &key, object_id}
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^struct {
			ids: ^[dynamic]string,
			key: ^string,
			id:  string,
		})user
		def, ok := states[c.id]
		if !ok || def.type_key != "relation" do return
		k, kok := fields_get(def.fields, "key")
		if !kok || k.kind != .String || k.str == "" do return
		c.key^ = strings.clone(k.str, context.temp_allocator)
		ch := ""
		if v, vok := fields_get(def.fields, "channel"); vok && v.kind == .String do ch = v.str
		for _, s in states {
			if s.deleted || s.id == c.id do continue
			sch := ""
			if v, vok := fields_get(s.fields, "channel"); vok && v.kind == .String do sch = v.str
			if sch != ch do continue
			if _, has := fields_get(s.fields, k.str); has {
				append(c.ids, strings.clone(s.id, context.temp_allocator))
			}
		}
	}, &ctx)
	slice.sort(ids[:])
	return
}
// ── Object-agent cascade ─────────────────────────────────────────────
//
// Deleting an object retires the agent it names (`object.agent`) and that
// agent's holistic chat - but only when no other live object still names
// the same agent: an agent is one mind many objects may point at, and a
// space default is never anyone's to retire. Pair chats survive - they
// are shared history with another agent.

// Types that never have an agent of their own; an `agent` field on them
// means something else (a chat's owner).
// Mirrors the harness's UNMINTABLE set (harness/src/index.ts).
AGENTLESS_TYPES :: []string{"agent", "channel", "relation", "skill", "tool", "credential", "program", "typescript", "json", "proto", "pinned_fact", "milestone", "chat", "machine"}

/** Agents on an object's guest list. `agent` was a single string before it became a link list; both shapes read. */
object_agents :: proc(fields: [dynamic]Value_Entry, allocator := context.temp_allocator) -> [dynamic]string {
	return field_strings(fields, "agent", allocator)
}

object_names_agent :: proc(fields: [dynamic]Value_Entry, agent_id: string) -> bool {
	for id in object_agents(fields) do if id == agent_id do return true
	return false
}

object_has_own_agent :: proc(type_key: string) -> bool {
	for t in AGENTLESS_TYPES do if t == type_key do return false
	return true
}
Cascade_Ctx :: struct {
	out:       ^[dynamic]string,
	object_id: string,
}

@(private = "file")
cascade_agent :: proc(c: ^Cascade_Ctx, states: map[string]^Object_State, aid: string) {
	// Deleted agents cascade too: vanishing a binned object must take
	// its binned agent along, not orphan the tombstone.
	agent := states[aid]
	if agent == nil || agent.type_key != "agent" do return
	// A space's own agent ("<Space> Space") belongs to its space, and an
	// agent on a live space's guest list works across that space: neither
	// goes with another object they were invited to (a page they tested
	// on). Vanishing the space itself still takes them.
	if strings.has_prefix(aid, "space-agent-") && aid != strings.concatenate({"space-agent-", c.object_id}, context.temp_allocator) do return
	for _, s in states {
		if s.deleted || s.id == c.object_id do continue
		if s.type_key == "channel" && object_names_agent(s.fields, aid) do return // on a space's guest list
		if !object_has_own_agent(s.type_key) do continue
		if object_names_agent(s.fields, aid) do return // still someone's mind
	}
	append(c.out, strings.clone(aid, context.temp_allocator))
	for _, s in states {
		if s.type_key != "chat" do continue
		// The agent's own holistic chat, not a shared pair chat.
		if p, pok := fields_get(s.fields, "a2a_pair"); pok && p.kind == .String && p.str != "" do continue
		if object_names_agent(s.fields, aid) do append(c.out, strings.clone(s.id, context.temp_allocator))
	}
}

object_agent_cascade :: proc(states: map[string]^Object_State, object_id: string) -> [dynamic]string {
	out := make([dynamic]string, context.temp_allocator)
	ctx := Cascade_Ctx{&out, object_id}
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^Cascade_Ctx)user
		self := states[c.object_id]
		if self == nil do return
		for aid in object_agents(self.fields) do cascade_agent(c, states, aid)
	}, &ctx)
	slice.sort(out[:])
	return out
}
Bundled_Relation :: struct {
	key:       string,
	format:    string,
	name:      string,
	emoji:     string,
	hidden:    bool,
	read_only: bool,
	max_count: i64,
	// Single-select (status) choices, seeded as {id,text,color,orderId} maps.
	options:   []string,
}

BUNDLED_RELATIONS :: []Bundled_Relation{
	{"name", "shorttext", "Name", "✏️", false, false, 0, {}},
	{"description", "longtext", "Description", "📝", false, false, 0, {}},
	{"iconEmoji", "emoji", "Icon", "🖼️", true, false, 0, {}},
	{"createdDate", "date", "Created date", "📅", false, true, 0, {}},
	{"modifiedDate", "date", "Modified date", "🗓️", false, true, 0, {}},
	{"dueDate", "date", "Due date", "⏰", false, false, 0, {}},
	{"tag", "tag", "Tag", "🏷️", false, false, 0, {}},
	{"status", "status", "Status", "🚦", false, false, 1, {}},
	{"done", "checkbox", "Done", "✅", false, false, 0, {}},
	// Rendered by the Repeat cell, not the generic property editor.
	{"repeat", "repeat", "Repeat", "↻", true, false, 0, {}},
	// Per-object serving: who runs this object, and the skills its work uses.
	// `served_by` links the machine object; `skills` links skill objects.
	// A skill is instructions an agent reads; one with a `key` is also
	// software a computer must have working (an active capability of that
	// key), so the work only runs on a computer that does.
	{"served_by", "object", "Served by", "🖥️", false, false, 1, {}},
	{"skills", "object", "Skills", "🛠️", false, false, 0, {}},
	// Tools an agent can call: Tool objects (name = what the model calls,
	// description, inputs, TypeScript in the body). Built-in tools are Tool
	// objects too, written by the harness (`tool_builtin`). The harness
	// numbers each new version of a Tool's code as it loads it (`tool_version`).
	{"tools", "object", "Tools", "🧰", false, false, 0, {}},
	{"tool_inputs", "longtext", "Inputs", "📥", false, false, 1, {}},
	{"tool_builtin", "checkbox", "Built-in", "🔒", false, true, 1, {}},
	// Ticked on everything that ships with Roostr (bundled types/properties,
	// built-in tools, seeded templates and skills): one filter, System is
	// unchecked, hides them all. The engine sets it; nobody edits it.
	{"system", "checkbox", "System", "⚙️", false, true, 1, {}},
	{"tool_version", "number", "Version", "🔢", false, true, 1, {}},
	// A repeating object's pre-check: a Tool run (no AI) before each turn;
	// an empty result ends the run there.
	{"check_first", "object", "Check first", "🔎", false, false, 1, {}},
	// What a repeating (or pushed) object's run asks of its agent, in words:
	// the scheduler sends this, not the page - a person's notes, an email or a
	// task's write-up are the object, not its run's instructions.
	{"repeat_instructions", "longtext", "Repeat instructions", "📋", false, false, 1, {}},
	// An agent's checkout on the machine that serves it: the harness works
	// in this folder.
	{"repo_path", "shorttext", "Project folder", "📁", false, false, 1, {}},
	// The color an agent's chat bubbles take (a #RRGGBB hex; blank = the
	// default grey). The chat picks readable text for it.
	{"chat_color", "shorttext", "Chat color", "🎨", false, false, 1, {}},
	// The object's agents (its Agent property): pre-tagged in its chat composer (a
	// template sets them for every object made from it), and the ones its
	// Repeat runs through. Every agent of the space can be @-asked on any
	// object; this only names who is asked when nobody else is tagged.
	// Rendered as a link badge; its picker is limited to the space's agent
	// type. Agent-related properties are hidden from query/collection views
	// by default (FeaturedProps shows them on the object page regardless).
	{"agent", "object", "Agent", "🤖", false, false, 0, {}},
	// Which logins an agent's work uses: Credential objects, each kept by the
	// computer its own Served by names (secrets stay on that computer).
	{"credentials", "object", "Credentials", "🔑", false, false, 0, {}},
	// An agent's configuration is a system_prompt object: standing prompt
	// and model. `prompt` links one; the harness reads it
	// through the link, not a hardcoded kind.
	{"prompt", "object", "System prompt", "🧠", false, false, 1, {}},
	// Per-agent overrides, set like any property (blank = follow the prompt).
	// One model per agent: a single-select status; the harness reads the
	// chosen string, so a status option stays compatible with a plain value.
	{"model", "status", "Model", "🧬", false, false, 1, {"kimi-k3", "claude-haiku-4-5", "claude-sonnet-5-5", "claude-opus-5-5"}},
	// The voice an agent speaks in (Finder's hold-to-talk voice layer): one of the Live API's voices.
	{"voice", "status", "Voice", "🗣️", false, false, 1, {"alloy", "ash", "ballad", "beacon", "bossa", "cedar", "cinder", "coral", "delta", "echo", "gleam", "marin", "meridian", "quartz", "ripple", "sage", "shida", "shimmer", "stone", "tempo", "verse", "vesper", "willow"}},
	// A "current problem" badge: the scheduler, a holdup, an agent, or a
	// human sets it; visible and editable like any property so views can
	// filter and sort by it. Automation prefixes its messages ("run failed:",
	// "needs <capability>:") and only ever clears what it wrote.
	{"error", "shorttext", "Error", "⚠️", false, false, 0, {}},
	// Waiting on a person (Grant reaching back out to someone): the agent
	// writes the action; it holds the object's open run - the scheduler fires
	// nothing more and flags nothing - until a person clears it, which
	// retries the run. Not an error: nothing is broken.
	{"stuck", "longtext", "Stuck", "🧱", false, false, 1, {}},
	// When a repeating object last ran (run_record writes it).
	{"last_run", "date", "Last run", "🕘", false, true, 1, {}},
	{"url", "url", "URL", "🔗", false, false, 0, {}},
	{"email", "email", "Email", "✉️", false, false, 0, {}},
	{"phone", "phone", "Phone", "📞", false, false, 0, {}},
	{"featuredRelations", "relations", "Featured relations", "⭐", true, false, 0, {}},
	{"setOf", "object", "Set of", "🗂️", true, false, 0, {}},
	// Ticked: this object alerts on phones (the iOS app) when something triggers it -
	// today each run of its Repeat. Shared like any property: one tick for everyone in
	// the space.
	{"mobile_alert", "checkbox", "Mobile alert", "📱", false, false, 1, {}},
	// An agent's job card, read by people picking an agent and by Finder: what it does (one
	// line), what to bring it, and what belongs to another agent.
	{"agent_role", "shorttext", "Role", "🎯", false, false, 1, {}},
	{"good_for", "longtext", "Good for", "👍", false, false, 1, {}},
	{"not_for", "longtext", "Not for", "🚫", false, false, 1, {}},
}

/**
 * Seed one space's default definitions (idempotent per key+space) and
 * converge their name/emoji onto the current catalog. There are no
 * global definitions: every space owns its OWN copies of the default
 * relations and types - spaces are fully self-contained.
 */
mutation_seed_space_defaults :: proc(plan: ^Mutation_Plan, input: Mutation_Input, channel_id: string) {
	Present :: struct {
		id:           string,
		name:         string,
		emoji:        string,
		format:       string,
		hidden:       bool,
		max_count:    i64,
		// .None when absent.
		options:      Value,
		object_types: Value,
	}
	rels := make(map[string]Present)
	defer delete(rels)
	types := make(map[string]Present)
	defer delete(types)
	Ctx :: struct {
		rels:    ^map[string]Present,
		types:   ^map[string]Present,
		chan_id: string,
	}
	ctx := Ctx{&rels, &types, channel_id}
	mutation_with_states(input.states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^struct {
			rels:    ^map[string]Present,
			types:   ^map[string]Present,
			chan_id: string,
		})user
		for _, s in states {
			if s.deleted do continue
			if s.type_key != "relation" && s.type_key != "type" do continue
			ch := ""
			if v, ok := fields_get(s.fields, "channel"); ok && v.kind == .String do ch = v.str
			if ch != c.chan_id do continue
			key, kok := fields_get(s.fields, "key")
			if !kok || key.kind != .String do continue
			e := Present{id = strings.clone(s.id, context.temp_allocator)}
			if v, ok := fields_get(s.fields, "name"); ok && v.kind == .String do e.name = strings.clone(v.str, context.temp_allocator)
			if v, ok := fields_get(s.fields, "iconEmoji"); ok && v.kind == .String do e.emoji = strings.clone(v.str, context.temp_allocator)
			if v, ok := fields_get(s.fields, "format"); ok && v.kind == .String do e.format = strings.clone(v.str, context.temp_allocator)
			if v, ok := fields_get(s.fields, "hidden"); ok && v.kind == .Bool do e.hidden = v.b
			if v, ok := fields_get(s.fields, "maxCount"); ok && v.kind == .Int do e.max_count = v.i
			if v, ok := fields_get(s.fields, "options"); ok do e.options = mutation_clone_value(v)
			if v, ok := fields_get(s.fields, "object_types"); ok do e.object_types = mutation_clone_value(v)
			if s.type_key == "relation" {
				if prior, exists := c.rels^[key.str]; !exists || e.id < prior.id do c.rels^[strings.clone(key.str, context.temp_allocator)] = e
			} else {
				if prior, exists := c.types^[key.str]; !exists || e.id < prior.id do c.types^[strings.clone(key.str, context.temp_allocator)] = e
			}
		}
	}, &ctx)

	// Deterministic per-space ids: every device's seeding of the same
	// space converges on the SAME objects, so multi-device sync unions
	// changes instead of duplicating definitions per install.
	prefix := len(channel_id) >= 8 ? channel_id[:8] : channel_id
	// A default someone vanished (a deleted property) stays gone: re-creating
	// it would be refused, and would sink every other default with it.
	vanished := vanished_from_ledger(input.states[VANISH_LOG_ID])


	for r in BUNDLED_RELATIONS {
		options_value := proc(texts: []string) -> Value {
			items := make([dynamic]Value, context.temp_allocator)
			for text, i in texts {
				entry := Value{kind = .Map}
				entry.entries = make([dynamic]Value_Entry, context.temp_allocator)
				append(&entry.entries, Value_Entry{key = "id", value = string_value(fmt.tprintf("opt-%d", i))})
				append(&entry.entries, Value_Entry{key = "text", value = string_value(text)})
				append(&entry.entries, Value_Entry{key = "color", value = string_value("")})
				append(&entry.entries, Value_Entry{key = "orderId", value = string_value(fmt.tprintf("%04d", i))})
				append(&items, entry)
			}
			return list_value(items[:])
		}
		if e, ok := rels[r.key]; ok {
			ops := make([dynamic]Operation, context.temp_allocator)
			if e.emoji != r.emoji do append(&ops, Operation{kind = .Field_Set, key = "iconEmoji", value = string_value(r.emoji)})
			if e.name != "" && e.name != r.name do append(&ops, Operation{kind = .Field_Set, key = "name", value = string_value(r.name)})
			if e.format != "" && e.format != r.format do append(&ops, Operation{kind = .Field_Set, key = "format", value = string_value(r.format)})
			if e.hidden != r.hidden do append(&ops, Operation{kind = .Field_Set, key = "hidden", value = bool_value(r.hidden)})
			if e.max_count != r.max_count do append(&ops, Operation{kind = .Field_Set, key = "maxCount", value = int_value(r.max_count)})
			// Like every field above, only when it differs: these used to be
			// set on every run, so each daemon boot and web load re-wrote and
			// re-published the same values on every space.
			if len(r.options) > 0 {
				want := options_value(r.options)
				if !values_equal(e.options, want) do append(&ops, Operation{kind = .Field_Set, key = "options", value = want})
			}
			// Agent, served_by, credentials... pickers are restricted to one
			// bundled type; older rows predate the restriction and get it here.
			if target, restricted := bundled_picker_type(r.key); restricted {
				want := list_value([]Value{string_value(fmt.tprintf("bundled-type-%s-%s", target, prefix))})
				if !values_equal(e.object_types, want) do mutation_add(plan, input, e.id, {Operation{kind = .Field_Set, key = "object_types", value = want}})
			}
			if len(ops) > 0 do mutation_add(plan, input, e.id, ops[:])
			continue
		}
		id := fmt.tprintf("bundled-rel-%s-%s", r.key, prefix)
		if id in vanished do continue
		ops := []Operation{
			{kind = .Object_Create, type_key = "relation"},
			{kind = .Field_Set, key = "channel", value = string_value(channel_id)},
			{kind = .Field_Set, key = "key", value = string_value(r.key)},
			{kind = .Field_Set, key = "format", value = string_value(r.format)},
			{kind = .Field_Set, key = "name", value = string_value(r.name)},
			{kind = .Field_Set, key = "iconEmoji", value = string_value(r.emoji)},
			{kind = .Field_Set, key = "hidden", value = bool_value(r.hidden)},
			{kind = .Field_Set, key = "readOnly", value = bool_value(r.read_only)},
			{kind = .Field_Set, key = "maxCount", value = int_value(r.max_count)},
			{kind = .Field_Set, key = "bundled", value = bool_value(true)},
			{kind = .Field_Set, key = "system", value = bool_value(true)},
			{kind = .Field_Set, key = "options", value = options_value(r.options)},
		}
		mutation_add(plan, input, id, ops)
		if target, restricted := bundled_picker_type(r.key); restricted {
			// Picker restriction: the space's own bundled type (deterministic id).
			types_list := []Value{string_value(fmt.tprintf("bundled-type-%s-%s", target, prefix))}
			mutation_add(plan, input, id, {Operation{kind = .Field_Set, key = "object_types", value = list_value(types_list)}})
		}
	}
	for key in RETIRED_BUNDLED_RELATIONS {
		if e, ok := rels[key]; ok do mutation_add(plan, input, e.id, {Operation{kind = .Object_Delete}})
	}
	for t in BUNDLED_TYPES {
		if e, ok := types[t.key]; ok {
			ops := make([dynamic]Operation, context.temp_allocator)
			if e.name != t.name do append(&ops, Operation{kind = .Field_Set, key = "name", value = string_value(t.name)})
			if e.emoji != t.emoji do append(&ops, Operation{kind = .Field_Set, key = "iconEmoji", value = string_value(t.emoji)})
			if len(ops) > 0 do mutation_add(plan, input, e.id, ops[:])
			continue
		}
		id := fmt.tprintf("bundled-type-%s-%s", t.key, prefix)
		if id in vanished do continue
		ops := []Operation{
			{kind = .Object_Create, type_key = "type"},
			{kind = .Field_Set, key = "channel", value = string_value(channel_id)},
			{kind = .Field_Set, key = "key", value = string_value(t.key)},
			{kind = .Field_Set, key = "name", value = string_value(t.name)},
			{kind = .Field_Set, key = "iconEmoji", value = string_value(t.emoji)},
			{kind = .Field_Set, key = "layout", value = string_value(t.layout)},
			{kind = .Field_Set, key = "bundled", value = bool_value(true)},
			{kind = .Field_Set, key = "system", value = bool_value(true)},
		}
		mutation_add(plan, input, id, ops)
	}
	for key in RETIRED_BUNDLED_TYPES {
		if e, ok := types[key]; ok do mutation_add(plan, input, e.id, {Operation{kind = .Object_Delete}})
	}
	// "All Objects": a query with no source type - every object in the space,
	// reachable from Types and search. Not pinned: a sidebar entry listing
	// the whole space is the one widget a device holding part of the vault
	// cannot draw without downloading the space. Made once: a binned copy is
	// still in the states and a vanished one is in the ledger, so deleting it
	// keeps it gone. It carries the unpin marker, so the migration
	// (pins_unpin_all_once) never touches it or a pin someone gives it.
	all_id := fmt.tprintf("%s%s", ALL_OBJECTS_PREFIX, prefix)
	_, held := input.states[all_id]
	if !held && all_id not_in vanished {
		mutation_add(plan, input, all_id, []Operation{
			{kind = .Object_Create, type_key = "query"},
			{kind = .Field_Set, key = "channel", value = string_value(channel_id)},
			{kind = .Field_Set, key = "name", value = string_value("All Objects")},
			{kind = .Field_Set, key = "iconEmoji", value = string_value("🌐")},
			{kind = .Field_Set, key = "setOf", value = list_value({})},
			{kind = .Field_Set, key = "bundled", value = bool_value(true)},
			{kind = .Field_Set, key = "system", value = bool_value(true)},
			{kind = .Field_Set, key = ALL_UNPINNED_KEY, value = bool_value(true)},
		})
	}
}
mutation_bootstrap_space_defaults :: proc(plan: ^Mutation_Plan, input: Mutation_Input) {
	chans := make([dynamic]string)
	defer delete(chans)
	legacy := make([dynamic]string)
	defer delete(legacy)
	Ctx :: struct {
		chans:  ^[dynamic]string,
		legacy: ^[dynamic]string,
	}
	ctx := Ctx{&chans, &legacy}
	mutation_with_states(input.states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^struct {
			chans:  ^[dynamic]string,
			legacy: ^[dynamic]string,
		})user
		for _, s in states {
			if s.deleted do continue
			if s.type_key == "channel" {
				append(c.chans, strings.clone(s.id, context.temp_allocator))
				continue
			}
			if s.type_key != "relation" && s.type_key != "type" do continue
			bundled, bok := fields_get(s.fields, "bundled")
			if !bok || bundled.kind != .Bool || !bundled.b do continue
			ch := ""
			if v, ok := fields_get(s.fields, "channel"); ok && v.kind == .String do ch = v.str
			if ch == "" do append(c.legacy, strings.clone(s.id, context.temp_allocator))
		}
	}, &ctx)

	slice.sort(chans[:])
	slice.sort(legacy[:])
	for c in chans do mutation_seed_space_defaults(plan, input, c)
	for id in legacy {
		ops := []Operation{{kind = .Object_Delete}}
		mutation_add(plan, input, id, ops)
	}
	// A property the engine no longer ships (its key left BUNDLED_RELATIONS)
	// retires from every space, taking its values with it, so nothing keeps
	// offering or reading a paradigm that is gone.
	retired := make([dynamic]string, context.temp_allocator)
	for id, s in input.states {
		if s.deleted || s.type_key != "relation" || field_string(s.fields, "channel") == "" do continue
		if bundled, ok := fields_get(s.fields, "bundled"); !ok || bundled.kind != .Bool || !bundled.b do continue
		if !bundled_relation_shipped(field_string(s.fields, "key")) do append(&retired, id)
	}
	slice.sort(retired[:])
	for id in retired {
		rel_ids, rel_key := relation_value_cascade(input.states, id)
		for oid in rel_ids do mutation_add(plan, input, oid, {Operation{kind = .Field_Delete, key = rel_key}})
		mutation_add(plan, input, id, {Operation{kind = .Object_Delete}})
	}
	// System: every built-in that ships with Roostr is ticked, once - engine
	// types and properties (bundled), built-in tools (tool_builtin), seeded
	// templates and skills (seed_key). Older rows predate the property.
	unticked := make([dynamic]string, context.temp_allocator)
	for id, s in input.states {
		if s.deleted || !ships_with_roostr(s.fields) do continue
		if v, ok := fields_get(s.fields, "system"); ok && v.kind == .Bool && v.b do continue
		append(&unticked, id)
	}
	slice.sort(unticked[:])
	for id in unticked do mutation_add(plan, input, id, {Operation{kind = .Field_Set, key = "system", value = bool_value(true)}})
	// Agents written before the served_by rule get its error (or lose a
	// stale one) once; after that every write keeps it in line.
	agents := make([dynamic]string, context.temp_allocator)
	for id, s in input.states do if !s.deleted && s.type_key == "agent" do append(&agents, id)
	slice.sort(agents[:])
	for id in agents {
		if op, needed := agent_error_op(input.states[id].fields); needed do mutation_add(plan, input, id, {op})
	}
	// A space's retired whole pin list becomes per-object positions (an
	// older client writing the list again adds only what it newly pinned).
	default_space := pins_default_space(input.states)
	for c in chans do pins_from_list(plan, input, c, default_space)
	// Each space's All Objects leaves the sidebar, once.
	all_ids := make([dynamic]string, context.temp_allocator)
	for c in chans do append(&all_ids, fmt.tprintf("%s%s", ALL_OBJECTS_PREFIX, len(c) >= 8 ? c[:8] : c))
	pins_unpin_all_once(plan, input, all_ids[:])
	// Last: the directories as the vault stands after everything above.
	directory_repair(plan, input)
}

bundled_relation_shipped :: proc(key: string) -> bool {
	for r in BUNDLED_RELATIONS do if r.key == key do return true
	return false
}

/** Built in and shipped with Roostr, by the marker each kind carries. */
ships_with_roostr :: proc(fields: [dynamic]Value_Entry) -> bool {
	for key in ([]string{"bundled", "tool_builtin"}) {
		if v, ok := fields_get(fields, key); ok && v.kind == .Bool && v.b do return true
	}
	return field_string(fields, "seed_key") != ""
}

// The bundled type a relation's picker is restricted to, when it is.
BUNDLED_PICKER_TYPES := [?][2]string {
	{"agent", "agent"},
	{"skills", "skill"},
	{"tools", "tool"},
	{"check_first", "tool"},
	{"served_by", "machine"},
	{"prompt", "system_prompt"},
	{"credentials", "credential"},
}

// Bundled relations that were replaced: seeding deletes a space's copy.
// `requires` (links to per-machine capability objects) became `skills`;
// `install` (a capability's link to its install row) went with the row.
RETIRED_BUNDLED_RELATIONS :: []string{"requires", "install"}

// Bundled types that were replaced: seeding deletes a space's copy.
// `install` rows folded into capability objects; `descriptor` cards became
// Skill objects and agent templates; `chat` objects became conversations
// on the objects themselves (the Chat tab), so no space needs the type.
RETIRED_BUNDLED_TYPES :: []string{"install", "descriptor", "chat"}

bundled_picker_type :: proc(key: string) -> (string, bool) {
	for pair in BUNDLED_PICKER_TYPES do if pair[0] == key do return pair[1], true
	return "", false
}

Bundled_Type :: struct {
	key:    string,
	name:   string,
	emoji:  string,
	layout: string,
}

// Anytype's default library (heart bundle/types.json), emoji equivalents
// of their iconNames: page/document, note/create, task/checkbox,
// profile("Human")/man, project/hammer, bookmark/bookmark. `person` keeps
// its key so existing objects stay typed.
BUNDLED_TYPES :: []Bundled_Type{
	{"page", "Page", "📄", "page"},
	{"note", "Note", "📝", "page"},
	{"task", "Task", "✅", "task"},
	{"person", "Human", "👤", "page"},
	{"project", "Project", "🔨", "page"},
	{"bookmark", "Bookmark", "🔖", "page"},
	// Bytes named by their sha256; each computer keeps its own copy and
	// fetches missing ones peer-to-peer. Metadata rides plain fields (not
	// bundled relations) so an older engine never retires them.
	{"file", "File", "📎", "page"},
	// Every harness registers its host at boot; without a type object the
	// objects existed but had no definition, no sidebar row, and no way in.
	{"machine", "Computer", "🖥️", "page"},
	// A login for a service (X, LinkedIn, a bot token...) kept by the computer
	// its Served by names; the object holds everything but the secret.
	{"credential", "Credential", "🔑", "page"},
	// A capability: one skill on one machine, written only by that machine.
	// Its status says whether the software works there; active means usable.
	{"capability", "Capability", "🧩", "page"},
	// Instructions an agent reads; the ones an agent (or object) lists in
	// Skills. A skill with a `key` is catalog software computers install.
	{"skill", "Skill", "🛠️", "page"},
	// Something an agent can call: TypeScript in the body, run by the
	// harness on the computer serving the agent.
	{"tool", "Tool", "🧰", "page"},
	// An agent's configuration: standing prompt and model.
	// An agent links one with `prompt`; there is no hardcoded kind.
	{"system_prompt", "System prompt", "🧠", "page"},
	// Minds are objects like everything else: a type row so they list in
	// the sidebar and a bare "+ New" is a real agent the harness can adopt.
	{"agent", "Agent", "🤖", "page"},
}
Table_Shape :: struct {
	object_id:   string,
	table_id:    string,
	cols_layout: string,
	rows_layout: string,
	col_ids:     [dynamic]string,
	row_ids:     [dynamic]string,
	found:       bool,
}

/**
 * Read a table's live structure (column/row ids in order) from computed
 * state. Ids are cloned to the temp allocator - store strings die when
 * the generation arena is invalidated by our own commit.
 */
table_shape :: proc(states: map[string]^Object_State, object_id, table_id: string) -> Table_Shape {
	shape := Table_Shape {
		object_id = object_id,
		table_id  = table_id,
	}
	shape.col_ids = make([dynamic]string, context.temp_allocator)
	shape.row_ids = make([dynamic]string, context.temp_allocator)
	if object_id == "" || table_id == "" do return shape
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		s := (^Table_Shape)(user)
		st, ok := states[s.object_id]
		if !ok do return
		by_id := make(map[string]^Block, context.temp_allocator)
		for &b in st.blocks do by_id[b.id] = &b
		t, tok := by_id[s.table_id]
		if !tok || t.content.kind != .Table do return
		// Early browser versions wrote the two layout styles reversed. Child
		// content identifies that persisted encoding, including an empty sibling.
		legacy_styles := false
		for cid in t.children_ids {
			layout, exists := by_id[cid]
			if !exists || layout.content.kind != .Layout do continue
			for child_id in layout.children_ids {
				child, child_exists := by_id[child_id]
				if !child_exists do continue
				if child.content.kind == .Table_Column && layout.content.layout_style == LAYOUT_TABLE_ROWS do legacy_styles = true
				if child.content.kind == .Table_Row && layout.content.layout_style == LAYOUT_TABLE_COLUMNS do legacy_styles = true
			}
		}
		for cid in t.children_ids {
			c, cok := by_id[cid]
			if !cok || c.content.kind != .Layout do continue
			style := c.content.layout_style
			if legacy_styles {
				if style == LAYOUT_TABLE_COLUMNS {
					style = LAYOUT_TABLE_ROWS
				} else if style == LAYOUT_TABLE_ROWS {
					style = LAYOUT_TABLE_COLUMNS
				}
			}
			switch style {
			case LAYOUT_TABLE_COLUMNS:
				s.cols_layout = strings.clone(cid, context.temp_allocator)
				for k in c.children_ids do append(&s.col_ids, strings.clone(k, context.temp_allocator))
			case LAYOUT_TABLE_ROWS:
				s.rows_layout = strings.clone(cid, context.temp_allocator)
				for k in c.children_ids do append(&s.row_ids, strings.clone(k, context.temp_allocator))
			}
		}
		s.found = s.cols_layout != "" && s.rows_layout != ""
	}, &shape)
	return shape
}

/** Append one empty text-cell Block_Add per column, id "<row>-<col>". */
append_cell_ops :: proc(ops: ^[dynamic]Operation, row_id: string, col_ids: []string) {
	for cid in col_ids {
		append(ops, Operation {
			kind      = .Block_Add,
			block     = Block{id = fmt.tprintf("%s-%s", row_id, cid), content = {kind = .Text}},
			target_id = row_id,
			position  = POS_INNER,
		})
	}
}

/**
 * One relay part holds WIRE_CHUNK_CHARS of base64, so a Change that must
 * travel as a single event encodes to at most 3/4 of that. The host adds
 * the content address and parent ids after planning; MUTATION_HOST_HEADROOM
 * keeps room for them (34 bytes each, a handful of heads).
 */
MUTATION_HOST_HEADROOM :: 512
MUTATION_CHANGE_MAX_BYTES :: WIRE_CHUNK_CHARS / 4 * 3 - MUTATION_HOST_HEADROOM

/** Error when `change` would not fit one relay part; "" when it does. */
mutation_size_guard :: proc(change: Change) -> string {
	size := len(encode_change(change, false, context.temp_allocator))
	if size <= MUTATION_CHANGE_MAX_BYTES do return ""
	return fmt.tprintf("change too large: %d bytes encoded, one change holds at most %d - split the blocks: create with the first part, then blocks_append the rest", size, MUTATION_CHANGE_MAX_BYTES)
}

/**
 * `blocks` of `create` / `blocks_append`: an ordered array of BlockJSON, each
 * with an optional `parent` (the id of an earlier block in the array, or of a
 * block the object already holds). The tree comes from `parent` alone, so
 * `childrenIds` must be empty. Each entry becomes one Block_Add in the same
 * Change: under its parent as the last child (POS_INNER), or appended to the
 * root. Ids are caller-chosen (a block without one gets a planner id), so a
 * replayed or concurrent write adds each block once. `existing` holds the
 * object's block ids: those blocks are skipped, not re-added.
 */
append_batch_blocks :: proc(plan: ^Mutation_Plan, input: Mutation_Input, ops: ^[dynamic]Operation, blocks_json: json.Value, existing: map[string]bool) -> (added: int, skipped: int, err: string) {
	arr, ok := blocks_json.(json.Array)
	if !ok do return 0, 0, "blocks must be an array"
	batch := make(map[string]bool, allocator = context.temp_allocator)
	for item, index in arr {
		if _, is_obj := item.(json.Object); !is_obj do return added, skipped, fmt.tprintf("blocks[%d] must be an object", index)
		block := block_from_json(item, context.temp_allocator)
		if len(block.children_ids) > 0 do return added, skipped, fmt.tprintf("blocks[%d]: give children a parent instead of childrenIds", index)
		if block.id == "" do block.id = mutation_id(plan, input)
		if block.id in batch do return added, skipped, fmt.tprintf("blocks[%d]: duplicate block id %q", index, block.id)
		parent := json_str(item, "parent")
		if parent != "" && parent not_in batch && parent not_in existing {
			return added, skipped, fmt.tprintf("blocks[%d]: parent %q is neither an earlier block nor in the object", index, parent)
		}
		batch[block.id] = true
		if block.id in existing {
			skipped += 1
			continue
		}
		if parent != "" {
			append(ops, Operation{kind = .Block_Add, block = block, target_id = parent, position = POS_INNER})
		} else {
			append(ops, Operation{kind = .Block_Add, block = block})
		}
		added += 1
	}
	return added, skipped, ""
}

/** Block ids an object holds now (empty for an unknown object), temp-cloned. */
object_block_ids :: proc(states: map[string]^Object_State, object_id: string) -> map[string]bool {
	Ctx :: struct {
		id:  string,
		ids: ^map[string]bool,
	}
	ids := make(map[string]bool, allocator = context.temp_allocator)
	ctx := Ctx{object_id, &ids}
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^Ctx)user
		st, ok := states[c.id]
		if !ok do return
		for b in st.blocks do c.ids[strings.clone(b.id, context.temp_allocator)] = true
	}, &ctx)
	return ids
}

Block_Meta :: struct {
	object_id: string,
	block_id:  string,
	pairs:     [dynamic]Str_Pair,
	found:     bool,
}

/** Read a custom block's meta pairs from computed state (temp-cloned). */
block_custom_meta :: proc(states: map[string]^Object_State, object_id, block_id: string) -> Block_Meta {
	m := Block_Meta {
		object_id = object_id,
		block_id  = block_id,
	}
	m.pairs = make([dynamic]Str_Pair, context.temp_allocator)
	if object_id == "" || block_id == "" do return m
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		m := (^Block_Meta)(user)
		st, ok := states[m.object_id]
		if !ok do return
		for &b in st.blocks {
			if b.id != m.block_id || b.content.kind != .Custom do continue
			for p in b.content.custom.meta {
				append(&m.pairs, Str_Pair {
					key   = strings.clone(p.key, context.temp_allocator),
					value = strings.clone(p.value, context.temp_allocator),
				})
			}
			m.found = true
			return
		}
	}, &m)
	return m
}

/** The oldest live channel's id - the stable home for unassigned objects. */
oldest_channel_id :: proc(states: map[string]^Object_State) -> string {
	Ctx :: struct {
		id:      string,
		created: i64,
	}
	ctx := Ctx{"", 0}
	mutation_with_states(states, proc(states: map[string]^Object_State, user: rawptr) {
		c := cast(^Ctx)user
		for _, s in states {
			if s.type_key != "channel" || s.deleted do continue
			if c.id == "" || s.created_at < c.created || (s.created_at == c.created && s.id < c.id) {
				c.created = s.created_at
				c.id = strings.clone(s.id, context.temp_allocator)
			}
		}
	}, &ctx)
	return ctx.id
}


/**
 * The states a mutation plans over.
 *
 * `objects` present: the caller's complete snapshot, authoritative (native
 * harnesses and fixtures). Otherwise the persistent query cache - kept
 * complete by the host's corpus pushes and query upserts - under an optional
 * `overlay` of states the host supplies. A request no longer ships the vault:
 * a one-block edit on a 20k-object vault used to carry every object.
 *
 * Every object the params name must resolve. One in neither the overlay nor
 * the cache, and not in `absent` (ids the host looked up and does not hold),
 * comes back in `missing` and nothing is planned: the host fetches those
 * states and retries once with them as overlay, so a stale cache can never
 * plan a write against a live object as if it did not exist.
 */
mutation_states :: proc(payload: json.Value, request: json.Object) -> (states: map[string]^Object_State, err: string, missing: [dynamic]string) {
	if objects, has_objects := json_field(payload, "objects"); has_objects {
		array, ok := objects.(json.Array)
		if !ok do return nil, "objects must be an array", nil
		states = make(map[string]^Object_State, len(array), context.temp_allocator)
		err = mutation_parse_states(array, &states)
		return
	}
	states = query_cached_states
	if overlay_value, has_overlay := json_field(payload, "overlay"); has_overlay {
		overlay, ok := overlay_value.(json.Array)
		if !ok do return nil, "overlay must be an array", nil
		if len(overlay) > 0 {
			parsed := make(map[string]^Object_State, len(overlay), context.temp_allocator)
			if err = mutation_parse_states(overlay, &parsed); err != "" do return nil, err, nil
			// Pointer copies: the cached states themselves are only read.
			states = make(map[string]^Object_State, len(query_cached_states) + len(parsed), context.temp_allocator)
			for id, state in query_cached_states do states[id] = state
			for id, state in parsed do states[id] = state
		}
	}
	absent := make(map[string]bool, context.temp_allocator)
	if absent_value, has_absent := json_field(payload, "absent"); has_absent {
		array, ok := absent_value.(json.Array)
		if !ok do return nil, "absent must be an array", nil
		for value in array {
			id, is_string := value.(json.String)
			if !is_string do return nil, "absent ids must be strings", nil
			absent[string(id)] = true
		}
	}
	missing = make([dynamic]string, context.temp_allocator)
	for id in mutation_named_ids(request) {
		if _, found := states[id]; found || absent[id] || slice.contains(missing[:], id) do continue
		append(&missing, id)
	}
	slice.sort(missing[:])
	return
}

@(private = "file")
mutation_parse_states :: proc(array: json.Array, states: ^map[string]^Object_State) -> string {
	for item in array {
		state, valid := object_from_json(item, context.temp_allocator)
		if !valid do return "invalid object state"
		if _, exists := states^[state.id]; exists do return "duplicate object state"
		ptr := new(Object_State, context.temp_allocator)
		ptr^ = state
		states^[state.id] = ptr
	}
	return ""
}

/**
 * Ids of existing objects a request names: its targets, a caller-chosen
 * create id (whose existence decides `existed`), and a message's endpoints.
 * Block, table, thread and message ids live inside a named object and are
 * not object ids.
 */
mutation_named_ids :: proc(request: json.Object) -> [dynamic]string {
	out := make([dynamic]string, context.temp_allocator)
	for key in ([]string{"id", "object_id", "channel_id", "sender_object_id", "recipient_object_id"}) {
		if id := json_str(request, key); id != "" do append(&out, id)
	}
	if ids, ok := request["object_ids"].(json.Array); ok {
		for value in ids do if id, is_string := value.(json.String); is_string && id != "" do append(&out, string(id))
	}
	walk :: proc(value: json.Value, out: ^[dynamic]string) {
		#partial switch v in value {
		case json.Object:
			for key, child in v {
				if id, is_string := child.(json.String); is_string && id != "" && (key == "objectId" || key == "agentId") do append(out, string(id))
				else do walk(child, out)
			}
		case json.Array:
			for child in v do walk(child, out)
		}
	}
	if message, ok := request["message"]; ok do walk(message, &out)
	return out
}

// JSON ABI: entropy is explicit; state is the request's or the query cache's
// (mutation_states). No store or host calls occur here.
mutation_dispatch :: proc(payload: json.Value) -> (json.Value, string) {
 if _, ok := payload.(json.Object); !ok do return nil, "mutation payload must be an object"
 if json_str(payload, "action") == "heads" {
  value, present := json_field(payload, "changes")
  array, valid := value.(json.Array)
  if !present || !valid do return nil, "changes must be an array"
  changes := make([dynamic]Change, context.temp_allocator)
  for item in array {
   change, ok := change_from_json(item, context.temp_allocator)
   if !ok do return nil, "invalid change"
   append(&changes, change)
  }
  checkpoint, checkpoint_error := optional_checkpoint(payload)
  if checkpoint_error != "" do return nil, checkpoint_error
  heads: [dynamic]string
  if checkpoint != nil {
   heads = checkpoint_heads(checkpoint_tail(changes[:], checkpoint, context.temp_allocator), checkpoint, context.temp_allocator)
  } else {
   heads = find_heads(changes[:], context.temp_allocator)
  }
  result := make([dynamic]json.Value, context.temp_allocator)
  for id in heads do append(&result, json.String(id))
  return json.Array(result), ""
 }
 // A host's committed changes, applied to the query cache in order instead
 // of re-sending their objects' states (query_cache_apply). A refused change
 // leaves its object as cached: the host upserts that state instead.
 if json_str(payload, "action") == "apply" {
  value, present := json_field(payload, "changes")
  array, valid := value.(json.Array)
  if !present || !valid do return nil, "changes must be an array"
  applied := make([dynamic]json.Value, context.temp_allocator)
  refused := make([dynamic]json.Value, context.temp_allocator)
  for item in array {
   change, ok := change_from_json(item, context.temp_allocator)
   if !ok do return nil, "invalid change"
   id := json.String(hex_id(change.id, context.temp_allocator))
   append(query_cache_apply(change) ? &applied : &refused, id)
  }
  result := jobj()
  result["applied"] = json.Array(applied)
  result["refused"] = json.Array(refused)
  return json.Object(result), ""
 }
 params, has_params := json_field(payload, "params")
 if !has_params do return nil, "params required"
 obj, ok := params.(json.Object)
 if !ok do return nil, "params must be an object"
 request := jobj()
 for k, v in obj do request[k] = v
 request["action"] = json.String(json_str(payload, "action"))
 states, states_error, missing := mutation_states(payload, json.Object(request))
 if states_error != "" do return nil, states_error
 if len(missing) > 0 {
  ids := make([dynamic]json.Value, 0, len(missing), context.temp_allocator)
  for id in missing do append(&ids, json.String(id))
  out := jobj()
  out["missing"] = json.Array(ids)
  return json.Object(out), ""
 }
 timestamp, has_timestamp := json_int(payload, "timestamp")
 if !has_timestamp do return nil, "timestamp required"
 key_id, _ := json_int(payload, "key_id")
 input := Mutation_Input{states = states, timestamp = timestamp, author = json_str(payload, "author"), id_seed = json_str(payload, "id_seed"), key_id = key_id, device = json_str(payload, "device")}
 plan, err := mutation_plan(json.Object(request), input)
 if err != "" do return nil, err
 changes := make([dynamic]json.Value, context.temp_allocator)
 for change in plan.changes do append(&changes, change_to_json(change, context.temp_allocator, ordered = true))
 vanished := make([dynamic]json.Value, context.temp_allocator)
 for id in plan.vanish_ids do append(&vanished, json.String(id))
 vanish_changes := make([dynamic]json.Value, context.temp_allocator)
 if len(plan.vanish_ids) > 0 {
  vanished_plan := Mutation_Plan{changes = make([dynamic]Change, context.temp_allocator)}
  for id in plan.vanish_ids do mutation_add(&vanished_plan, input, id, {Operation{kind = .Object_Delete}})
  _, ledger_exists := input.states["__vanished__"]
  ops := mutation_vanish_ops(plan.vanish_ids[:], timestamp, ledger_exists)
  mutation_add(&vanished_plan, input, "__vanished__", ops[:])
  for change in vanished_plan.changes do append(&vanish_changes, change_to_json(change, context.temp_allocator, ordered = true))
 }
 result := jobj()
 result["changes"] = json.Array(changes)
 result["result"] = json.Object(plan.result)
 result["vanish_ids"] = json.Array(vanished)
 result["vanish_changes"] = json.Array(vanish_changes)
 return json.Object(result), ""
}
