#+build !js
package core

import "core:encoding/json"
import "core:testing"

// core/authority_fixtures.json: how every replica reads the vanish ledger.
// Expectations follow the documented rules, not any one implementation.
@(test)
vanished_fixture_contract :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	root, err := json.parse(#load("authority_fixtures.json"), parse_integers = true)
	testing.expect(t, err == nil)
	if err != nil do return

	ledgers, _ := json_field(root, "vanished")
	for fixture in ledgers.(json.Array) {
		name := json_str(fixture, "name")
		payload := fixture.(json.Object)
		payload["action"] = json.String("vanished")
		result, derr := sync_dispatch(json.Object(payload))
		testing.expectf(t, derr == "", "%s: %s", name, derr)
		expected, _ := json_field(fixture, "expected")
		// Map iteration order is unspecified; compare as sorted canonical text.
		testing.expectf(t, sorted_items(result) == sorted_items(expected), "%s: %s", name, string(marshal(result)))
	}
}

@(private = "file")
sorted_items :: proc(v: json.Value) -> string {
	items, ok := v.(json.Array)
	if !ok do return "<not array>"
	texts := make([dynamic]string, context.temp_allocator)
	for item in items do append(&texts, string(marshal(item)))
	for i in 0 ..< len(texts) do for j in i + 1 ..< len(texts) do if texts[j] < texts[i] do texts[i], texts[j] = texts[j], texts[i]
	out := make([dynamic]byte, context.temp_allocator)
	for text in texts { append(&out, ..transmute([]byte)text); append(&out, '\n') }
	return string(out[:])
}
