package core

// Query engine — port of glon/src/query.ts (Anytype database.Query
// semantics): 17 conditions, and/or nesting, date quickOptions,
// hierarchical sorts with emptyPlacement, text search, paging.

import "core:strings"
import "core:slice"
import "core:fmt"
import "core:encoding/json"
import "core:mem"
import "base:runtime"

Plain_Kind :: enum u8 {
	Null,
	String,
	Number,
	Bool,
	List,
	// A map value (a repeat rule, a judged note): present or empty, never compared or sorted on.
	Map,
}

Plain :: struct {
	kind:    Plain_Kind,
	str:     string,
	num:     f64,
	b:       bool,
	// Map: how many entries it holds.
	entries: int,
	list:    [dynamic]Plain,
}

plain_null :: proc() -> Plain {
	return Plain{kind = .Null}
}

value_to_plain :: proc(v: Value, allocator := context.temp_allocator) -> Plain {
	switch v.kind {
	case .None:
		return plain_null()
	case .String:
		return Plain{kind = .String, str = v.str}
	case .Int:
		return Plain{kind = .Number, num = f64(v.i)}
	case .Float:
		return Plain{kind = .Number, num = v.f}
	case .Bool:
		return Plain{kind = .Bool, b = v.b}
	case .Bytes:
		return plain_null()
	case .String_List:
		out := Plain{kind = .List}
		out.list = make([dynamic]Plain, allocator)
		for s in v.strings do append(&out.list, Plain{kind = .String, str = s})
		return out
	case .Map:
		// Maps aren't comparable, but "is it set" is a fair question (Repeat is empty / not empty).
		return Plain{kind = .Map, entries = len(v.entries)}
	case .List:
		out := Plain{kind = .List}
		out.list = make([dynamic]Plain, allocator)
		for item in v.items do append(&out.list, value_to_plain(item, allocator))
		return out
	case .Link:
		return Plain{kind = .String, str = v.link_target}
	}
	return plain_null()
}

json_to_plain :: proc(v: json.Value, allocator := context.temp_allocator) -> Plain {
	#partial switch x in v {
	case json.String:
		return Plain{kind = .String, str = string(x)}
	case json.Integer:
		return Plain{kind = .Number, num = f64(x)}
	case json.Float:
		return Plain{kind = .Number, num = f64(x)}
	case json.Boolean:
		return Plain{kind = .Bool, b = bool(x)}
	case json.Array:
		out := Plain{kind = .List}
		out.list = make([dynamic]Plain, allocator)
		for item in x do append(&out.list, json_to_plain(item, allocator))
		return out
	case json.Object:
		// ValueJSON-shaped filter values arrive from stored viewFilters.
		return value_to_plain(value_from_json(v, allocator), allocator)
	}
	return plain_null()
}

// A record's virtual "$links" value: every object its fields link to (links,
// lists of links, and a collection's members), the channel aside. A query
// for `{"key": "$links", "condition": "in", "value": [id]}` lists an
// object's backlinks without the caller reading the whole vault.
RECORD_LINKS_KEY :: "$links"

record_links :: proc(s: ^Object_State, allocator := context.temp_allocator) -> Plain {
	out := Plain{kind = .List}
	out.list = make([dynamic]Plain, allocator)
	for e in s.fields {
		if e.key == "channel" do continue
		members := e.key == "collectionIds"
		switch e.value.kind {
		case .Link:
			append(&out.list, Plain{kind = .String, str = e.value.link_target})
		case .List:
			for item in e.value.items {
				if item.kind == .Link do append(&out.list, Plain{kind = .String, str = item.link_target})
				else if members && item.kind == .String do append(&out.list, Plain{kind = .String, str = item.str})
			}
		case .String_List:
			if members do for m in e.value.strings do append(&out.list, Plain{kind = .String, str = m})
		case .None, .String, .Int, .Float, .Bool, .Bytes, .Map:
		}
	}
	return out
}

read_record_value :: proc(s: ^Object_State, key: string, allocator := context.temp_allocator) -> Plain {
	switch key {
	case RECORD_LINKS_KEY:
		return record_links(s, allocator)
	case "id":
		return Plain{kind = .String, str = s.id}
	case "type", "typeKey":
		return Plain{kind = .String, str = s.type_key}
	case "createdAt":
		return Plain{kind = .Number, num = f64(s.created_at)}
	case "updatedAt":
		return Plain{kind = .Number, num = f64(s.updated_at)}
	case "deleted":
		return Plain{kind = .Bool, b = s.deleted}
	}
	if v, ok := fields_get(s.fields, key); ok do return value_to_plain(v, allocator)
	return plain_null()
}

is_empty_plain :: proc(p: Plain) -> bool {
	switch p.kind {
	case .Null:
		return true
	case .String:
		return p.str == ""
	case .Number:
		return p.num == 0
	case .Bool:
		return !p.b
	case .List:
		return len(p.list) == 0
	case .Map:
		return p.entries == 0
	}
	return false
}

plain_equal :: proc(a, b: Plain) -> bool {
	if a.kind != b.kind {
		return false
	}
	switch a.kind {
	case .Null:
		return true
	case .String:
		return a.str == b.str
	case .Number:
		return a.num == b.num
	case .Bool:
		return a.b == b.b
	case .List:
		if len(a.list) != len(b.list) do return false
		for x, i in a.list do if !plain_equal(x, b.list[i]) do return false
		return true
	case .Map:
		// Not comparable: no filter value equals a map.
		return false
	}
	return false
}

compare_plain :: proc(a, b: Plain) -> int {
	if a.kind == .Number && b.kind == .Number {
		if a.num < b.num do return -1
		if a.num > b.num do return 1
		return 0
	}
	if a.kind == .Bool && b.kind == .Bool {
		return int(a.b ? 1 : 0) - int(b.b ? 1 : 0)
	}
	// Tags and other multi-value properties: item by item, then the shorter
	// first. As plain strings every list read "", so a sort by one left the
	// rows unordered and equal values never grouped.
	if a.kind == .List || b.kind == .List {
		la, lb := as_list(a), as_list(b)
		for i in 0 ..< min(len(la), len(lb)) {
			if c := compare_plain(la[i], lb[i]); c != 0 do return c
		}
		return len(la) - len(lb)
	}
	sa := plain_string(a)
	sb := plain_string(b)
	return strings.compare(sa, sb)
}

plain_string :: proc(p: Plain) -> string {
	#partial switch p.kind {
	case .String:
		return p.str
	case .Number:
		if p.num >= -9_223_372_036_854_775_808.0 && p.num < 9_223_372_036_854_775_808.0 {
			if p.num == f64(i64(p.num)) do return fmt.tprintf("%d", i64(p.num))
		}
		return fmt.tprintf("%v", p.num)
	case .Bool:
		return p.b ? "true" : "false"
	}
	return ""
}

as_list :: proc(p: Plain, allocator := context.temp_allocator) -> [dynamic]Plain {
	out := make([dynamic]Plain, allocator)
	if p.kind == .Null do return out
	if p.kind == .List {
		append(&out, ..p.list[:])
		return out
	}
	append(&out, p)
	return out
}

list_contains :: proc(haystack: [dynamic]Plain, needle: Plain) -> bool {
	for h in haystack do if plain_equal(h, needle) do return true
	return false
}

// ── Filters ──────────────────────────────────────────────────────────

DAY_MS :: 86_400_000.0

Quick_Range :: struct {
	start: f64,
	end:   f64,
}

/** From `from` (ms) on, the asker's clock is `offset` ms ahead of UTC. */
Zone_Step :: struct {
	from:   f64,
	offset: f64,
}

/**
 * The asker's clock: the query's `zone`, `[[from_ms, offset_min], ...]`, oldest
 * first; the first offset holds before it too. Dates are stored as the start of
 * a day where they were picked, so days, weeks and months are cut there, and a
 * range over a change of the clocks needs both offsets. None: UTC.
 */
zone_of :: proc(body: json.Value, allocator := context.temp_allocator) -> []Zone_Step {
	raw, _ := json_field(body, "zone")
	list, _ := raw.(json.Array)
	steps := make([dynamic]Zone_Step, 0, len(list), allocator)
	for item in list {
		pair, ok := item.(json.Array)
		if !ok || len(pair) != 2 do continue
		from, offset := json_to_plain(pair[0]), json_to_plain(pair[1])
		if from.kind == .Number && offset.kind == .Number do append(&steps, Zone_Step{from.num, offset.num * 60_000})
	}
	return steps[:]
}

/** What the asker's clock shows at `at`, as if it were UTC. */
@(private = "file")
zone_wall :: proc(zone: []Zone_Step, at: f64) -> f64 {
	if len(zone) == 0 do return at
	offset := zone[0].offset
	for step in zone do if step.from <= at do offset = step.offset
	return at + offset
}

/** When the asker's clock first shows `wall`; the change itself when the clocks skip it. */
@(private = "file")
zone_instant :: proc(zone: []Zone_Step, wall: f64) -> f64 {
	at := wall
	for step, i in zone {
		at = wall - step.offset
		if i > 0 do at = max(at, step.from)
		if i + 1 < len(zone) && at >= zone[i + 1].from do continue
		break
	}
	return at
}

/** The days `option` names, counted from now on the asker's clock (`zone_of`). */
quick_option_range :: proc(option: string, value: Plain, now_unix_ms: f64, zone: []Zone_Step = nil) -> (Quick_Range, bool) {
	value := value
	if option == "exactDate" do value.num = zone_wall(zone, value.num)
	range, ok := wall_range(option, value, zone_wall(zone, now_unix_ms))
	if !ok do return {}, false
	return {zone_instant(zone, range.start), zone_instant(zone, range.end + 1) - 1}, true
}

@(private = "file")
wall_range :: proc(option: string, value: Plain, now_wall_ms: f64) -> (Quick_Range, bool) {
	// Shared native/browser contract: Monday-start weeks.
	day_start := now_wall_ms - mod_f64(now_wall_ms, DAY_MS)
	// Week starts Monday: unix epoch (1970-01-01) was a Thursday (weekday 3).
	days_since_epoch := day_start / DAY_MS
	weekday := mod_f64(days_since_epoch + 3, 7)
	week_start := day_start - weekday * DAY_MS
	days := value.kind == .Number ? value.num : 0

	switch option {
	case "today":
		return {day_start, day_start + DAY_MS - 1}, true
	case "yesterday":
		return {day_start - DAY_MS, day_start - 1}, true
	case "tomorrow":
		return {day_start + DAY_MS, day_start + 2 * DAY_MS - 1}, true
	case "currentWeek":
		return {week_start, week_start + 7 * DAY_MS - 1}, true
	case "lastWeek":
		return {week_start - 7 * DAY_MS, week_start - 1}, true
	case "nextWeek":
		return {week_start + 7 * DAY_MS, week_start + 14 * DAY_MS - 1}, true
	case "lastMonth":
		return quick_months(day_start, -1, 1), true
	case "currentMonth":
		return quick_months(day_start, 0, 1), true
	case "nextMonth":
		return quick_months(day_start, 1, 1), true
	case "lastYear":
		return quick_months(day_start, -12, 12), true
	case "currentYear":
		return quick_months(day_start, 0, 12), true
	case "nextYear":
		return quick_months(day_start, 12, 12), true
	// That one day, as Anytype's getDateRange: "on or after 7 days ago" starts with it,
	// "on or before 7 days from now" ends with it.
	case "numberOfDaysAgo":
		s := day_start - days * DAY_MS
		return {s, s + DAY_MS - 1}, true
	case "numberOfDaysNow":
		s := day_start + days * DAY_MS
		return {s, s + DAY_MS - 1}, true
	case "exactDate":
		ts := value.num
		s := ts - mod_f64(ts, DAY_MS)
		return {s, s + DAY_MS - 1}, true
	}
	return {}, false
}

/** `length` whole months, `offset` months from the one `day_start` is in; a length of 12 is that calendar year. */
@(private = "file")
quick_months :: proc(day_start: f64, offset, length: i64) -> Quick_Range {
	y, m, _ := civil_from_days(i64(day_start / DAY_MS))
	first := y * 12 + (length == 12 ? 0 : m - 1) + offset
	start :: proc(month: i64) -> f64 {
		return f64(days_from_civil(floor_div(month, 12), month - floor_div(month, 12) * 12 + 1, 1)) * DAY_MS
	}
	return {start(first), start(first + length) - 1}
}

mod_f64 :: proc(a, b: f64) -> f64 {
	m := a - b * f64(i64(a / b))
	if m < 0 do m += b
	return m
}

eval_condition :: proc(v: Plain, condition: string, filter_value: Plain) -> bool {
	switch condition {
	case "equal", "":
		if v.kind == .List || filter_value.kind == .List {
			a := as_list(v)
			b := as_list(filter_value)
			if len(a) != len(b) do return false
			for x, i in a do if !plain_equal(x, b[i]) do return false
			return true
		}
		return plain_equal(v, filter_value)
	case "notEqual":
		return !eval_condition(v, "equal", filter_value)
	case "greater", "less", "greaterOrEqual", "lessOrEqual":
		if v.kind == .Null || filter_value.kind == .Null || v.kind == .List || filter_value.kind == .List do return false
		c := compare_plain(v, filter_value)
		switch condition {
		case "greater":
			return c > 0
		case "less":
			return c < 0
		case "greaterOrEqual":
			return c >= 0
		}
		return c <= 0
	case "like", "notLike":
		hit := false
		if v.kind != .Null {
			hv := strings.to_lower(plain_string(v), context.temp_allocator)
			nv := strings.to_lower(plain_string(filter_value), context.temp_allocator)
			hit = strings.contains(hv, nv)
		}
		return condition == "like" ? hit : !hit
	case "in", "notIn":
		fset := as_list(filter_value)
		vset := as_list(v)
		hit := false
		for x in vset do if list_contains(fset, x) {
			hit = true
			break
		}
		return condition == "in" ? hit : !hit
	case "allIn", "notAllIn":
		fset := as_list(filter_value)
		vset := as_list(v)
		hit := len(fset) > 0
		for x in fset do if !list_contains(vset, x) {
			hit = false
			break
		}
		return condition == "allIn" ? hit : !hit
	case "exactIn", "notExactIn":
		fset := as_list(filter_value)
		vset := as_list(v)
		hit := len(fset) == len(vset)
		if hit {
			for x in fset do if !list_contains(vset, x) {
				hit = false
				break
			}
		}
		return condition == "exactIn" ? hit : !hit
	case "empty":
		return is_empty_plain(v)
	case "notEmpty":
		return !is_empty_plain(v)
	case "exists":
		return v.kind != .Null
	}
	return false
}

eval_date_window :: proc(v: Plain, condition: string, window: Quick_Range) -> bool {
	if v.kind != .Number do return condition == "notEqual" || condition == "notIn"
	x := v.num
	switch condition {
	// "Is within last week" is `in` with the window as its value.
	case "equal", "in", "":
		return x >= window.start && x <= window.end
	case "notEqual", "notIn":
		return x < window.start || x > window.end
	case "greater":
		return x > window.end
	case "greaterOrEqual":
		return x >= window.start
	case "less":
		return x < window.start
	case "lessOrEqual":
		return x <= window.end
	}
	return eval_condition(v, condition, plain_null())
}

/** One filter (possibly a nested and/or group) against a state. */
matches_filter :: proc(s: ^Object_State, filter: json.Value, now_ms: f64, zone: []Zone_Step = nil) -> bool {
	if nested, ok := json_field(filter, "nested"); ok {
		if arr, aok := nested.(json.Array); aok && len(arr) > 0 {
			op := json_str(filter, "operator")
			if op == "or" {
				for f in arr do if matches_filter(s, f, now_ms, zone) do return true
				return false
			}
			for f in arr do if !matches_filter(s, f, now_ms, zone) do return false
			return true
		}
	}
	key := json_str(filter, "key")
	condition := json_str(filter, "condition")
	if condition == "exists" {
		switch key {
		case "id", "type", "typeKey", "deleted":
			return true
		case "createdAt", "updatedAt":
			return true
		}
		_, ok := fields_get(s.fields, key)
		return ok
	}
	v := read_record_value(s, key)
	raw_value, _ := json_field(filter, "value")
	fv := json_to_plain(raw_value)
	quick := json_str(filter, "quickOption")
	if quick != "" {
		if window, ok := quick_option_range(quick, fv, now_ms, zone); ok {
			return eval_date_window(v, condition, window)
		}
	}
	return eval_condition(v, condition, fv)
}

// ── Text search ──────────────────────────────────────────────────────

text_matches :: proc(s: ^Object_State, needle: string) -> bool {
	n := strings.to_lower(needle, context.temp_allocator)
	if strings.contains(strings.to_lower(s.id, context.temp_allocator), n) do return true
	if strings.contains(strings.to_lower(s.type_key, context.temp_allocator), n) do return true
	for e in s.fields {
		p := value_to_plain(e.value)
		flat := as_list(p)
		for x in flat {
			if x.kind == .String && strings.contains(strings.to_lower(x.str, context.temp_allocator), n) do return true
		}
	}
	// Fulltext over block content (Anytype's ObjectSearchWithMeta scope).
	for b in s.blocks {
		if b.content.kind != .Text do continue
		if strings.contains(strings.to_lower(b.content.text.text, context.temp_allocator), n) do return true
	}
	return false
}

/** First block whose text matches, trimmed around the hit — the result
 * row's snippet line (Anytype's search meta). */
text_snippet :: proc(s: ^Object_State, needle: string) -> string {
	n := strings.to_lower(needle, context.temp_allocator)
	for b in s.blocks {
		if b.content.kind != .Text do continue
		text := b.content.text.text
		lower := strings.to_lower(text, context.temp_allocator)
		idx := strings.index(lower, n)
		if idx < 0 do continue
		// idx is an offset into the LOWERED copy: to_lower can expand
		// invalid UTF-8 (each bad byte becomes a 3-byte replacement
		// char), so idx may land past len(text). Clamp both ends to the
		// original before slicing.
		start := clamp(idx - 40, 0, len(text))
		end := clamp(idx + len(n) + 60, 0, len(text))
		// Never through a character: a byte of one alone makes the reply unreadable.
		for start < end && text[start] & 0xC0 == 0x80 do start += 1
		for end < len(text) && text[end] & 0xC0 == 0x80 do end += 1
		if start >= end do return ""
		out := text[start:end]
		if start > 0 do out = strings.concatenate({"…", out}, context.temp_allocator)
		if end < len(text) do out = strings.concatenate({out, "…"}, context.temp_allocator)
		return out
	}
	return ""
}

// ── Entry point ──────────────────────────────────────────────────────

Sort_Spec :: struct {
	key:             string,
	desc:            bool,
	empty_placement: string,
	// `customOrder`: where each value stands (a select's options, in their own order).
	order:           map[string]int,
}

// `matched` is the number of objects the filters selected, before paging:
// a caller that asked for one page still learns how many exist, which is
// what lets a client page to exhaustion instead of silently truncating.
run_query :: proc(
	states: map[string]^Object_State,
	body: json.Value,
	now_ms: f64,
	extra_filter: json.Value = nil,
	allocator := context.temp_allocator,
	matched: ^int = nil,
) -> [dynamic]^Object_State {
	include_deleted, _ := json_bool(body, "includeDeleted")
	text := json_str(body, "textQuery")
	type_eq := json_str(body, "type")

	filters: json.Array
	if f, ok := json_field(body, "filters"); ok {
		if arr, aok := f.(json.Array); aok do filters = arr
	}

	zone := zone_of(body)
	out := make([dynamic]^Object_State, allocator)
	loop: for _, s in states {
		if s.deleted && !include_deleted do continue
		if type_eq != "" && s.type_key != type_eq do continue
		// The vanish ledger, the directories and the device records are
		// bookkeeping, not content: the first two are singletons whose
		// fields are one key per deleted object / listed entry. An untyped
		// query returned the ledger, so any query-driven list showed a
		// nameless row that opened an empty object page. Asking for them by
		// type still works, which is how the sync daemon, the replicas and
		// Settings ("Your devices") read them.
		if type_eq == "" && (s.type_key == VANISH_LOG_TYPE || s.type_key == DIRECTORY_TYPE || s.type_key == DEVICE_TYPE) do continue
		for f in filters {
			if !matches_filter(s, f, now_ms, zone) do continue loop
		}
		if extra_filter != nil && !matches_filter(s, extra_filter, now_ms, zone) do continue
		if text != "" && !text_matches(s, text) do continue
		append(&out, s)
	}

	// Sorts (hierarchical, empties per placement, id tiebreak).
	sorts := make([dynamic]Sort_Spec, context.temp_allocator)
	if sv, ok := json_field(body, "sorts"); ok {
		if arr, aok := sv.(json.Array); aok {
			for sspec in arr {
				spec := Sort_Spec{
					key = json_str(sspec, "key"),
					desc = json_str(sspec, "type") == "desc",
					empty_placement = json_str(sspec, "emptyPlacement"),
				}
				if custom := json_array(sspec, "customOrder"); len(custom) > 0 {
					spec.order = make(map[string]int, context.temp_allocator)
					for item, i in custom {
						if name, is_string := item.(json.String); is_string && !(string(name) in spec.order) do spec.order[string(name)] = i
					}
				}
				append(&sorts, spec)
			}
		}
	}
	if len(sorts) > 0 {
		slice.sort_by_with_data(out[:], sort_less, &sorts)
	} else if text != "" {
		rank_text_matches(out[:], text)
	}

	// Paging. The full match count goes out before the slice.
	if matched != nil do matched^ = len(out)
	offset, has_offset := json_int(body, "offset")
	limit, has_limit := json_int(body, "limit")
	// A page is only meaningful over a total order. Sorted queries already
	// tiebreak on id; an unsorted one is in map order, which rehashes on
	// insert — so consecutive pages could repeat or skip a record. Order
	// by id when paging, and only then: full reads pay nothing.
	if len(sorts) == 0 && text == "" && (has_offset || has_limit) {
		slice.sort_by(out[:], proc(a, b: ^Object_State) -> bool {return a.id < b.id})
	}
	start := has_offset ? int(clamp(offset, 0, i64(len(out)))) : 0
	count := has_limit ? int(clamp(limit, 0, i64(len(out) - start))) : len(out) - start
	// Retain the allocation and capacity; paging needs no second row array.
	copy(out[:count], out[start:start + count])
	resize(&out, count)
	return out
}

/**
 * How well an object's title answers a text query: 0 the whole title, 1 its
 * start, 2 the start of a word in it, 3 anywhere in it, 4 only elsewhere
 * (other properties, the page's text). Case-insensitive.
 */
text_rank :: proc(s: ^Object_State, needle: string) -> int {
	n := strings.to_lower(needle, context.temp_allocator)
	v, ok := fields_get(s.fields, "name")
	if !ok do return 4
	p := value_to_plain(v)
	if p.kind != .String do return 4
	name := strings.to_lower(strings.trim_space(p.str), context.temp_allocator)
	if name == n do return 0
	if strings.has_prefix(name, n) do return 1
	at := strings.index(name, n)
	if at < 0 do return 4
	for at >= 0 {
		before := name[at - 1] if at > 0 else ' '
		if !(before >= 'a' && before <= 'z') && !(before >= '0' && before <= '9') do return 2
		next := strings.index(name[at + 1:], n)
		at = next < 0 ? -1 : at + 1 + next
	}
	return 3
}

/** An unsorted text query's order: title matches first (`text_rank`), then the most recently updated, then id. */
rank_text_matches :: proc(out: []^Object_State, text: string) {
	Ranked :: struct {
		s:    ^Object_State,
		rank: int,
	}
	ranked := make([]Ranked, len(out), context.temp_allocator)
	for s, i in out do ranked[i] = Ranked{s, text_rank(s, text)}
	slice.sort_by(ranked, proc(a, b: Ranked) -> bool {
		if a.rank != b.rank do return a.rank < b.rank
		if a.s.updated_at != b.s.updated_at do return a.s.updated_at > b.s.updated_at
		return a.s.id < b.s.id
	})
	for r, i in ranked do out[i] = r.s
}

sort_less :: proc(a, b: ^Object_State, user_data: rawptr) -> bool {
	sorts := (^([dynamic]Sort_Spec))(user_data)
	for s in sorts^ {
		va := read_record_value(a, s.key)
		vb := read_record_value(b, s.key)
		ea := is_empty_plain(va)
		eb := is_empty_plain(vb)
		if ea || eb {
			if ea && eb do continue
			empty_first := s.empty_placement == "start"
			return ea ? empty_first : !empty_first
		}
		c := len(s.order) > 0 ? compare_ordered(va, vb, s.order) : compare_plain(va, vb)
		if c != 0 do return s.desc ? c > 0 : c < 0
	}
	return strings.compare(a.id, b.id) < 0
}

/** Item by item by their place in `order`; what it doesn't name comes after, by itself. */
compare_ordered :: proc(a, b: Plain, order: map[string]int) -> int {
	la, lb := as_list(a), as_list(b)
	for i in 0 ..< min(len(la), len(lb)) {
		pa, a_named := order[plain_string(la[i])]
		pb, b_named := order[plain_string(lb[i])]
		if a_named != b_named do return a_named ? -1 : 1
		if a_named && pa != pb do return pa - pb
		if !a_named do if c := compare_plain(la[i], lb[i]); c != 0 do return c
	}
	return len(la) - len(lb)
}

// A query's sources (`setOf`) are object types, OR'd: it selects objects of
// those types, and its view filters narrow them by property. A source is
// never a property - `agent` is both a type and the guest-list property,
// and a query of Agents must return agents.
resolve_set_filter :: proc(set_obj: ^Object_State) -> json.Value {
	type_values := make([dynamic]json.Value, context.temp_allocator)
	if v, ok := fields_get(set_obj.fields, "setOf"); ok && v.kind == .List {
		for item in v.items do if item.kind == .String do append(&type_values, json.String(item.str))
	}
	if len(type_values) == 0 do return nil
	f := jobj()
	f["key"] = json.String("type")
	f["condition"] = json.String("in")
	f["value"] = json.Array(type_values)
	return json.Object(f)
}

/**
 * A record's fields as a query returns them: every field, or - when the query
 * lists `fields` (property keys) - only those. Filters and sorts always run
 * over every field; this only trims what is sent, so a table asks for the
 * columns it shows and a big view stops shipping, say, every row's icon image.
 */
query_fields_json :: proc(fields: [dynamic]Value_Entry, body: json.Value, allocator := context.temp_allocator) -> json.Value {
	want, listed := json_field(body, "fields")
	if !listed do return fields_to_json(fields, allocator)
	keys, is_list := want.(json.Array)
	if !is_list do return fields_to_json(fields, allocator)
	o := jobj(allocator)
	for e in fields {
		for k in keys {
			if ks, ok := k.(json.String); ok && string(ks) == e.key {
				o[e.key] = value_to_json(e.value, allocator)
				break
			}
		}
	}
	return json.Object(o)
}

query_result :: proc(states: map[string]^Object_State, body: json.Value, now_ms: f64) -> json.Value {
	extra: json.Value
	if set_obj, ok := states[json_str(body, "setId")]; ok do extra = resolve_set_filter(set_obj)
	total := 0
	matched := run_query(states, body, now_ms, extra, context.temp_allocator, &total)
	text := json_str(body, "textQuery")
	records := make([dynamic]json.Value, 0, len(matched), context.temp_allocator)
	for s in matched {
		row := jobj()
		row["id"] = json.String(s.id)
		row["typeKey"] = json.String(s.type_key)
		name := ""
		if v, ok := fields_get(s.fields, "name"); ok && v.kind == .String do name = v.str
		row["name"] = json.String(name)
		row["fields"] = query_fields_json(s.fields, body)
		row["createdAt"] = json.Integer(s.created_at)
		row["updatedAt"] = json.Integer(s.updated_at)
		if s.deleted do row["deleted"] = json.Boolean(true)
		if text != "" {
			if snippet := text_snippet(s, text); snippet != "" do row["snippet"] = json.String(snippet)
		}
		append(&records, json.Object(row))
	}
	out := jobj()
	out["total"] = json.Integer(total)
	out["records"] = json.Array(records)
	return json.Object(out)
}

// Each cached object owns a region; no dispatch-arena reference survives.
//
// A region holds ONLY the object's typed state, as the checkpoint snapshot
// encoding plus what decoding it allocates: every string borrows the one
// buffer. Measured on a real vault (1,548 objects, 8.19 MB of state JSON):
// keeping the parsed JSON tree the typed state borrowed from cost 112 MB of
// cache (~600 bytes per small JSON object in Odin maps), and the corpus kept
// every decoded change beside the state (87 MB for 35 objects' 8,808
// changes). `heads`, which a snapshot does not carry, is copied beside it.
// A ceiling, not an allocation. 128 MB stopped a phone holding a whole 9,400-object vault
// (110 MB of state JSON; chat-heavy agents and run records) - "query cache memory limit
// exceeded" on every write. The browser's engine is 32-bit wasm (4 GB at most): half a GB.
when size_of(rawptr) == 4 {
	QUERY_CACHE_MAX_BYTES :: 512 * 1024 * 1024
} else {
	QUERY_CACHE_MAX_BYTES :: 1024 * 1024 * 1024
}
QUERY_CACHE_MAX_OBJECTS :: 100_000
Query_Allocation :: struct {
	prev, next: ^Query_Allocation,
	size:       int,
}
Query_Cached_Object :: struct {
	state: Object_State,
	allocations: ^Query_Allocation,
	failed: bool,
}
query_cached_objects: map[string]^Query_Cached_Object
query_cached_states: map[string]^Object_State
query_cache_bytes: int
query_pending_objects: [dynamic]^Query_Cached_Object

query_pending_reset :: proc() {
	for owner in query_pending_objects {
		// A committed owner is now reachable through the snapshot map.
		if cached, ok := query_cached_objects[owner.state.id]; !ok || cached != owner {
			query_cached_object_destroy(owner)
		}
	}
	delete(query_pending_objects)
	query_pending_objects = nil
}

query_region_allocator :: proc(owner: ^Query_Cached_Object) -> mem.Allocator {
	return {procedure = query_region_allocate, data = owner}
}

// Every allocation is its own heap block, linked into the owner's list so the
// whole region dies with the object; a free (and so every resize, which is
// alloc + copy + free) unlinks and returns its block at once. Growing arrays
// otherwise left every outgrown buffer counted against the cache: a
// 2,000-block object held its blocks about twice over.
query_region_allocate :: proc(
	data: rawptr, mode: mem.Allocator_Mode, size, alignment: int,
	old_memory: rawptr, old_size: int, loc := #caller_location,
) -> ([]byte, mem.Allocator_Error) {
	owner := (^Query_Cached_Object)(data)
	switch mode {
	case .Alloc, .Alloc_Non_Zeroed:
		if size == 0 do return nil, nil
		// [node][padding][back pointer][data], data aligned to at least 16.
		align := max(alignment, 16)
		total := size + size_of(Query_Allocation) + size_of(rawptr) + align
		if total < size || total > QUERY_CACHE_MAX_BYTES - query_cache_bytes {
			owner.failed = true
			return nil, .Out_Of_Memory
		}
		heap := runtime.default_allocator()
		bytes, err := heap.procedure(heap.data, .Alloc, total, align_of(Query_Allocation), nil, 0, loc)
		if err != nil {
			owner.failed = true
			return nil, err
		}
		node := (^Query_Allocation)(raw_data(bytes))
		node^ = {next = owner.allocations, size = total}
		if owner.allocations != nil do owner.allocations.prev = node
		owner.allocations = node
		query_cache_bytes += total
		start := mem.align_forward(rawptr(([^]byte)(node)[size_of(Query_Allocation) + size_of(rawptr):]), uintptr(align))
		(^^Query_Allocation)(uintptr(start) - size_of(rawptr))^ = node
		return ([^]byte)(start)[:size], nil
	case .Resize, .Resize_Non_Zeroed:
		return mem.default_resize_bytes_align(mem.byte_slice(old_memory, old_size), size, alignment, query_region_allocator(owner), loc)
	case .Free:
		if old_memory == nil do return nil, nil
		query_region_free(owner, (^^Query_Allocation)(uintptr(old_memory) - size_of(rawptr))^)
		return nil, nil
	case .Query_Features:
		if set := (^mem.Allocator_Mode_Set)(old_memory); set != nil {
			set^ = {.Alloc, .Alloc_Non_Zeroed, .Resize, .Resize_Non_Zeroed, .Free, .Query_Features}
		}
		return nil, nil
	case .Free_All, .Query_Info:
		return nil, .Mode_Not_Implemented
	}
	return nil, nil
}

@(private = "file")
query_region_free :: proc(owner: ^Query_Cached_Object, node: ^Query_Allocation) {
	if node.prev != nil do node.prev.next = node.next
	else do owner.allocations = node.next
	if node.next != nil do node.next.prev = node.prev
	query_cache_bytes -= node.size
	mem.free(node, runtime.default_allocator())
}

query_cached_object_destroy :: proc(owner: ^Query_Cached_Object) {
	for owner.allocations != nil do query_region_free(owner, owner.allocations)
	free(owner, runtime.default_allocator())
}

/** Stores `state`, built in any shorter-lived allocator, as `owner`'s compact copy. */
query_cache_own :: proc(owner: ^Query_Cached_Object, state: Object_State) -> bool {
	w := Writer{buf = make([dynamic]byte, context.temp_allocator)}
	{
		context.allocator = context.temp_allocator
		encode_snapshot(Snapshot{
			id = state.id, type_key = state.type_key, fields = state.fields, blocks = state.blocks,
			deleted = state.deleted, created_at = state.created_at, updated_at = state.updated_at,
		}, &w)
	}
	region := query_region_allocator(owner)
	bytes := make([]byte, len(w.buf), region)
	if owner.failed do return false
	copy(bytes, w.buf[:])
	snapshot := decode_snapshot(bytes, region)
	heads := make([dynamic]string, 0, len(state.heads), region)
	for head in state.heads do append(&heads, strings.clone(head, region))
	if owner.failed do return false
	owner.state = Object_State{
		id = snapshot.id, type_key = snapshot.type_key, fields = snapshot.fields, blocks = snapshot.blocks,
		deleted = snapshot.deleted, created_at = snapshot.created_at, updated_at = snapshot.updated_at,
		heads = heads,
	}
	return true
}

/**
 * Applies one committed change to its object's cached state in place of the
 * host re-sending that state. It is the next step of the object's replay only
 * when it builds on exactly the cached heads (none for a genesis change on an
 * object the cache lacks): then a new change sorts last in Kahn order, and
 * replay_apply over the cached state equals a full replay of the history.
 * Anything else - a remote change the cache has not seen, a newer full upsert,
 * a legacy in-DAG snapshot, a change not content-addressed - is refused and
 * the cache left untouched: the host falls back to upserting the state.
 */
query_cache_apply :: proc(change: Change) -> bool {
	if change.object_id == "" || change.has_snapshot do return false
	digest := sha256(encode_change(change, true, context.temp_allocator))
	if string(change.id) != string(digest[:]) do return false
	cached, has_cached := query_cached_objects[change.object_id]
	parents := make(map[string]bool, allocator = context.temp_allocator)
	for p in change.parent_ids do parents[hex_id(p, context.temp_allocator)] = true
	if has_cached {
		if len(parents) != len(cached.state.heads) do return false
		for head in cached.state.heads do if !parents[head] do return false
	} else {
		if len(parents) > 0 || len(query_cached_objects) >= QUERY_CACHE_MAX_OBJECTS do return false
	}
	owner, alloc_error := new(Query_Cached_Object, runtime.default_allocator())
	if alloc_error != nil do return false
	owned: bool
	{
		scratch: mem.Dynamic_Arena
		mem.dynamic_arena_init(&scratch, runtime.default_allocator(), runtime.default_allocator())
		defer mem.dynamic_arena_destroy(&scratch)
		context.temp_allocator = mem.dynamic_arena_allocator(&scratch)
		state := Object_State{id = change.object_id, heads = make([dynamic]string, context.temp_allocator)}
		append(&state.heads, hex_id(change.id, context.temp_allocator))
		seed: ^Snapshot
		max_ts: i64 = 0
		if has_cached {
			c := &cached.state
			seed = new_clone(Snapshot{
				id = c.id, type_key = c.type_key, fields = c.fields, blocks = c.blocks,
				deleted = c.deleted, created_at = c.created_at, updated_at = c.updated_at,
			}, context.temp_allocator)
			max_ts = c.updated_at
		}
		applied := change
		owned = replay_apply(&state, seed, []^Change{&applied}, max_ts, context.temp_allocator) && query_cache_own(owner, state)
	}
	if !owned {
		query_cached_object_destroy(owner)
		return false
	}
	if has_cached {
		delete_key(&query_cached_objects, change.object_id)
		delete_key(&query_cached_states, change.object_id)
		query_cached_object_destroy(cached)
	}
	if query_cached_objects == nil do query_cached_objects = make(map[string]^Query_Cached_Object, allocator = runtime.default_allocator())
	if query_cached_states == nil do query_cached_states = make(map[string]^Object_State, allocator = runtime.default_allocator())
	query_cached_objects[owner.state.id] = owner
	query_cached_states[owner.state.id] = &owner.state
	return true
}

query_cache_reset :: proc() {
	query_pending_reset()
	query_cache_clear()
}

/** Frees every committed cached object; pending (uncommitted) ones are untouched. */
query_cache_clear :: proc() {
	for _, owner in query_cached_objects do query_cached_object_destroy(owner)
	delete(query_cached_objects)
	query_cached_objects = nil
	delete(query_cached_states)
	query_cached_states = nil
}

// Unknown conditions and quickOptions retain historical false/fallback behavior.
query_json_depth_ok :: proc(value: json.Value, depth := 0) -> bool {
	if depth > 64 do return false
	#partial switch v in value {
	case json.Object:
		for _, child in v do if !query_json_depth_ok(child, depth + 1) do return false
	case json.Array:
		for child in v do if !query_json_depth_ok(child, depth + 1) do return false
	case json.Float:
		// Model integer fields truncate floats; reject values that would trap
		// the WASM f64-to-i64 conversion before invoking those decoders.
		n := f64(v)
		if n != n || n < -9_223_372_036_854_775_808.0 || n >= 9_223_372_036_854_775_808.0 do return false
	}
	return true
}

query_dispatch :: proc(payload: json.Value) -> (json.Value, string) {
	if _, ok := payload.(json.Object); !ok do return nil, "query payload must be an object"
	if !query_json_depth_ok(payload) do return nil, "query exceeds nesting or numeric limits"
	// No body: a cache update only (a mutation flushing the host's delta
	// before it plans over the cache), with no query run over the vault.
	body, has_body := json_field(payload, "body")
	if _, ok := body.(json.Object); has_body && !ok do return nil, "query body must be an object"
	now, has_now := json_int(payload, "nowMs")
	if !has_now || now < -8_640_000_000_000_000 || now > 8_640_000_000_000_000 do return nil, "query nowMs must be a valid timestamp"
	if raw, present := json_field(payload, "objects"); present {
		if !has_body do return nil, "query body must be an object"
		states := make(map[string]^Object_State, allocator = context.temp_allocator)
		objects, ok := raw.(json.Array)
		if !ok || len(objects) > QUERY_CACHE_MAX_OBJECTS do return nil, "query objects must be a bounded array"
		for value in objects {
			state, valid := object_from_json(value, context.temp_allocator, clone_json = false)
			if !valid do return nil, "invalid query object"
			stored := new(Object_State, context.temp_allocator)
			stored^ = state
			states[state.id] = stored
		}
		return query_result(states, body, f64(now)), ""
	}
	upserts_value, _ := json_field(payload, "upserts")
	removed_value, _ := json_field(payload, "removed")
	upserts, upserts_ok := upserts_value.(json.Array)
	removed, removed_ok := removed_value.(json.Array)
	if !upserts_ok || !removed_ok || len(upserts) > QUERY_CACHE_MAX_OBJECTS || len(removed) > QUERY_CACHE_MAX_OBJECTS do return nil, "query cache updates must be bounded arrays"
	for id in removed do if _, ok := id.(json.String); !ok do return nil, "query removed ids must be strings"
	reset, _ := json_bool(payload, "reset")
	// A reset frees the old snapshot BEFORE building the new one, so a host
	// re-opening its vault peaks at one snapshot, not two. A reset refused
	// below leaves the cache empty; the host's next query must reset again.
	// Any other refused update leaves the cache exactly as it was.
	if reset do query_cache_clear()
	pending := make(map[string]^Query_Cached_Object, allocator = context.temp_allocator)
	query_pending_objects = make([dynamic]^Query_Cached_Object, 0, len(upserts), runtime.default_allocator())
	defer query_pending_reset()
	// Each object's typed state is built in a scratch arena emptied after it:
	// the request arena already holds the whole parsed request.
	scratch: mem.Dynamic_Arena
	mem.dynamic_arena_init(&scratch, runtime.default_allocator(), runtime.default_allocator())
	defer mem.dynamic_arena_destroy(&scratch)
	for value in upserts {
		if id := json_str(value, "id"); id == "" do return nil, "query object id is required"
		owner, alloc_error := new(Query_Cached_Object, runtime.default_allocator())
		if alloc_error != nil do return nil, "query cache allocation failed"
		append(&query_pending_objects, owner)
		owned: bool
		{
			defer mem.dynamic_arena_free_all(&scratch)
			context.temp_allocator = mem.dynamic_arena_allocator(&scratch)
			state, valid := object_from_json(value, context.temp_allocator, clone_json = false)
			if !valid do return nil, "invalid query object"
			owned = query_cache_own(owner, state)
		}
		if !owned do return nil, "query cache memory limit exceeded"
		delete_key(&pending, owner.state.id)
		pending[owner.state.id] = owner
	}
	// Validate the prospective snapshot before changing persistent state.
	removed_ids := make(map[string]bool, allocator = context.temp_allocator)
	for id in removed do removed_ids[string(id.(json.String))] = true
	count := reset ? 0 : len(query_cached_objects)
	if !reset {
		for id in removed_ids do if _, ok := query_cached_objects[id]; ok do count -= 1
	}
	for id in pending {
		_, exists := query_cached_objects[id]
		if reset || !exists || removed_ids[id] do count += 1
	}
	if count > QUERY_CACHE_MAX_OBJECTS do return nil, "query cache object limit exceeded"
	if query_cached_objects == nil do query_cached_objects = make(map[string]^Query_Cached_Object, allocator = runtime.default_allocator())
	if query_cached_states == nil do query_cached_states = make(map[string]^Object_State, allocator = runtime.default_allocator())
	for id_value in removed {
		id := string(id_value.(json.String))
		if owner, ok := query_cached_objects[id]; ok {
			delete_key(&query_cached_objects, id)
			delete_key(&query_cached_states, id)
			query_cached_object_destroy(owner)
		}
	}
	for id, owner in pending {
		if previous, ok := query_cached_objects[id]; ok {
			delete_key(&query_cached_objects, id)
			delete_key(&query_cached_states, id)
			query_cached_object_destroy(previous)
		}
		query_cached_objects[owner.state.id] = owner
		query_cached_states[owner.state.id] = &owner.state
	}
	if !has_body {
		out := jobj()
		out["cached"] = json.Integer(len(query_cached_states))
		return json.Object(out), ""
	}
	return query_result(query_cached_states, body, f64(now)), ""
}
