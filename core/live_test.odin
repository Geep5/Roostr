#+build !js
package core

import "core:encoding/json"
import "core:testing"

@(private = "file")
PK :: "abababababababababababababababababababababababababababababababab"
@(private = "file")
CONV :: "0202020202020202020202020202020202020202020202020202020202020202"
@(private = "file")
SPACE_KEY :: "0303030303030303030303030303030303030303030303030303030303030303"

@(private = "file")
plan :: proc(action: string, params: map[string]json.Value) -> (json.Value, string) {
	params := params
	params["action"] = json.String(action)
	payload := jobj()
	payload["action"] = json.String(action)
	payload["params"] = json.Object(params)
	payload["timestamp"] = json.Integer(1_000)
	payload["author"] = json.String("device-a")
	payload["id_seed"] = json.String("seed-1")
	payload["objects"] = json.Array(make([dynamic]json.Value, context.temp_allocator))
	return mutation_dispatch(json.Object(payload))
}

// The meta of the chat message a chat_post plan adds.
@(private = "file")
posted_meta :: proc(t: ^testing.T, out: json.Value) -> map[string]string {
	meta := make(map[string]string, allocator = context.temp_allocator)
	changes, _ := json_field(out, "changes")
	for item in changes.(json.Array) {
		change, ok := change_from_json(item, context.temp_allocator)
		testing.expect(t, ok, "planned change decodes")
		for op in change.ops {
			if op.kind != .Block_Add || op.block.content.custom.content_type != "chat" do continue
			for p in op.block.content.custom.meta do meta[p.key] = p.value
		}
	}
	return meta
}

@(private = "file")
live_event :: proc() -> map[string]json.Value {
	event := jobj()
	event["v"] = json.Integer(1)
	event["run"] = json.String("run-1")
	event["agent"] = json.String("agent-1")
	event["object"] = json.String("object-1")
	event["thread"] = json.String(DISCUSSION_ID)
	event["seq"] = json.Integer(3)
	event["kind"] = json.String("thinking")
	event["text"] = json.String("weighing the options")
	event["ts"] = json.Integer(1_700_000_000_000)
	return event
}

@(test)
chat_post_reaction_is_its_own_line :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	// Empty text is fine: the emoji is the message.
	p := jobj()
	p["object_id"] = json.String("object-1")
	p["reaction"] = json.String("✅")
	p["reply_to"] = json.String("m1")
	out, err := plan("chat_post", p)
	testing.expect(t, err == "", err)
	meta := posted_meta(t, out)
	testing.expect_value(t, meta["kind"], "reaction")
	testing.expect_value(t, meta["emoji"], "✅")
	testing.expect_value(t, meta["replyTo"], "m1")
	testing.expect_value(t, meta["text"], "")
	testing.expect(t, "removed" not_in meta, "a live reaction carries no removed key")

	// Taking it back is another line with removed = "1".
	p["removed"] = json.Boolean(true)
	removed_out, removed_err := plan("chat_post", p)
	testing.expect(t, removed_err == "", removed_err)
	testing.expect_value(t, posted_meta(t, removed_out)["removed"], "1")

	// A reaction must name the message it reacts to.
	orphan := jobj()
	orphan["object_id"] = json.String("object-1")
	orphan["reaction"] = json.String("✅")
	_, orphan_err := plan("chat_post", orphan)
	testing.expect_value(t, orphan_err, "reaction needs reply_to")
}

@(test)
chat_post_keeps_the_work_behind_a_reply :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	thinking := `[{"kind":"thinking","text":"check the repo","ts":1},{"kind":"step","text":"shell_exec: git status","ts":2}]`
	params := jobj()
	params["object_id"] = json.String("object-1")
	params["text"] = json.String("All clean.")
	params["as_author"] = json.String("agent-1")
	params["thinking"] = json.String(thinking)
	params["thought_ms"] = json.Integer(4_250)
	out, err := plan("chat_post", params)
	testing.expect(t, err == "", err)
	meta := posted_meta(t, out)
	testing.expect_value(t, meta["thinking"], thinking)
	testing.expect_value(t, meta["thought_ms"], "4250")
	testing.expect_value(t, meta["text"], "All clean.")

	// Without them the message carries neither key.
	plain := jobj()
	plain["object_id"] = json.String("object-1")
	plain["text"] = json.String("hi")
	plain_out, plain_err := plan("chat_post", plain)
	testing.expect(t, plain_err == "", plain_err)
	plain_meta := posted_meta(t, plain_out)
	testing.expect(t, "thinking" not_in plain_meta && "thought_ms" not_in plain_meta, "a plain message has no work record")

	// Malformed records are refused, not stored.
	bad := []struct { key: string, value: json.Value } {
		{"thinking", json.String("not json")},
		{"thinking", json.String(`{"kind":"step"}`)},
		{"thinking", json.Integer(1)},
		{"thought_ms", json.Integer(-1)},
		{"thought_ms", json.String("12")},
	}
	for c in bad {
		p := jobj()
		p["object_id"] = json.String("object-1")
		p["text"] = json.String("x")
		p[c.key] = c.value
		_, bad_err := plan("chat_post", p)
		testing.expectf(t, bad_err != "", "%s %v is refused", c.key, c.value)
	}
}

@(test)
live_publish_validates_and_persists_nothing :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	event := live_event()
	event["extra"] = json.String("dropped")
	params := jobj()
	params["event"] = json.Object(event)
	out, err := plan("live_publish", params)
	testing.expect(t, err == "", err)
	changes, _ := json_field(out, "changes")
	testing.expect_value(t, len(changes.(json.Array)), 0)
	result, _ := json_field(out, "result")
	testing.expect_value(t, json_str(result, "origin"), "local")
	live, _ := json_field(result, "live")
	testing.expect_value(t, string(marshal(live)), `{"agent":"agent-1","kind":"thinking","object":"object-1","run":"run-1","seq":3,"text":"weighing the options","thread":"__discussion__","ts":1700000000000,"v":1}`)

	relayed := jobj()
	relayed["event"] = json.Object(live_event())
	relayed["origin"] = json.String("relay")
	relay_out, relay_err := plan("live_publish", relayed)
	testing.expect(t, relay_err == "", relay_err)
	relay_result, _ := json_field(relay_out, "result")
	testing.expect_value(t, json_str(relay_result, "origin"), "relay")

	Case :: struct { key: string, value: json.Value }
	bad := []Case {
		{"v", json.Integer(2)},
		{"run", json.String("")},
		{"object", json.Integer(1)},
		{"seq", json.Integer(-1)},
		{"seq", json.Float(1.5)},
		{"kind", json.String("chatter")},
		{"text", json.Integer(5)},
		{"ts", json.String("now")},
	}
	for c in bad {
		e := live_event()
		e[c.key] = c.value
		p := jobj()
		p["event"] = json.Object(e)
		_, bad_err := plan("live_publish", p)
		testing.expectf(t, bad_err != "", "%s %v is refused", c.key, c.value)
	}
	missing := live_event()
	delete_key(&missing, "thread")
	p := jobj()
	p["event"] = json.Object(missing)
	_, missing_err := plan("live_publish", p)
	testing.expect(t, missing_err != "", "an event names its thread")
	big := live_event()
	text := make([]byte, LIVE_TEXT_LIMIT + 1, context.temp_allocator)
	for &b in text do b = 'a'
	big["text"] = json.String(string(text))
	p = jobj()
	p["event"] = json.Object(big)
	_, big_err := plan("live_publish", p)
	testing.expect(t, big_err != "", "an oversized delta is refused")
	p = jobj()
	p["event"] = json.Object(live_event())
	p["origin"] = json.String("elsewhere")
	_, origin_err := plan("live_publish", p)
	testing.expect(t, origin_err != "", "origin is local or relay")

	// Reached every viewer directly: kept off the relays, still a local event.
	direct := jobj()
	direct["event"] = json.Object(live_event())
	direct["relay"] = json.Boolean(false)
	direct_out, direct_err := plan("live_publish", direct)
	testing.expect(t, direct_err == "", direct_err)
	direct_result, _ := json_field(direct_out, "result")
	relay_flag, has_flag := json_bool(direct_result, "relay")
	testing.expect(t, has_flag && !relay_flag, "relay:false is kept")
	_, plain_flag := json_field(result, "relay")
	testing.expect(t, !plain_flag, "relaying is the default")
	direct["relay"] = json.String("no")
	_, flag_err := plan("live_publish", direct)
	testing.expect(t, flag_err != "", "relay is a boolean")
}

@(private = "file")
signal_event :: proc(type := "offer") -> map[string]json.Value {
	event := jobj()
	event["v"] = json.Integer(1)
	event["type"] = json.String(type)
	event["from"] = json.String("machine-1")
	event["to"] = json.String("device-1")
	event["session"] = json.String("session-1")
	event["role"] = json.String("host")
	event["sdp"] = json.String("v=0\r\n")
	event["ts"] = json.Integer(1_700_000_000_000)
	return event
}

@(test)
signal_publish_validates_and_persists_nothing :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	event := signal_event()
	event["extra"] = json.String("dropped")
	params := jobj()
	params["event"] = json.Object(event)
	out, err := plan("signal_publish", params)
	testing.expect(t, err == "", err)
	changes, _ := json_field(out, "changes")
	testing.expect_value(t, len(changes.(json.Array)), 0)
	result, _ := json_field(out, "result")
	testing.expect_value(t, json_str(result, "origin"), "local")
	signal, _ := json_field(result, "signal")
	testing.expect_value(t, string(marshal(signal)), `{"candidate":"","from":"machine-1","mid":"","role":"host","sdp":"v=0\r\n","session":"session-1","to":"device-1","ts":1700000000000,"type":"offer","v":1}`)
	_, has_space := json_field(result, "space")
	testing.expect(t, !has_space, "no space unless one is named")

	// What the sync daemon brought in, through a shared space.
	relayed := jobj()
	relayed["event"] = json.Object(signal_event())
	relayed["origin"] = json.String("relay")
	relayed["space"] = json.String("space-1")
	relay_out, relay_err := plan("signal_publish", relayed)
	testing.expect(t, relay_err == "", relay_err)
	relay_result, _ := json_field(relay_out, "result")
	testing.expect_value(t, json_str(relay_result, "origin"), "relay")
	testing.expect_value(t, json_str(relay_result, "space"), "space-1")

	// A hello names nobody and no session.
	hello := signal_event("hello")
	hello["to"] = json.String("")
	hello["role"] = json.String("viewer")
	delete_key(&hello, "session")
	delete_key(&hello, "sdp")
	p := jobj()
	p["event"] = json.Object(hello)
	_, hello_err := plan("signal_publish", p)
	testing.expect(t, hello_err == "", hello_err)

	sdp := make([]byte, SIGNAL_SDP_LIMIT + 1, context.temp_allocator)
	for &b in sdp do b = 'a'
	Case :: struct {
		type:  string,
		key:   string,
		value: json.Value,
	}
	bad := []Case {
		{"offer", "v", json.Integer(2)},
		{"offer", "type", json.String("shout")},
		{"offer", "from", json.String("")},
		{"offer", "to", json.String("")},
		{"answer", "session", json.String("")},
		{"offer", "role", json.String("admin")},
		{"offer", "sdp", json.String("")},
		{"offer", "sdp", json.String(string(sdp))},
		{"offer", "sdp", json.Integer(5)},
		{"ice", "candidate", json.String("")},
		{"offer", "ts", json.String("now")},
		{"offer", "ts", json.Integer(-1)},
	}
	for c in bad {
		e := signal_event(c.type)
		e[c.key] = c.value
		p = jobj()
		p["event"] = json.Object(e)
		_, bad_err := plan("signal_publish", p)
		testing.expectf(t, bad_err != "", "%s %s %v is refused", c.type, c.key, c.value)
	}
	p = jobj()
	p["event"] = json.Object(signal_event())
	p["origin"] = json.String("elsewhere")
	_, origin_err := plan("signal_publish", p)
	testing.expect(t, origin_err != "", "origin is local or relay")
	p["origin"] = json.String("relay")
	p["space"] = json.Integer(1)
	_, space_err := plan("signal_publish", p)
	testing.expect(t, space_err != "", "space is a space id")
}
