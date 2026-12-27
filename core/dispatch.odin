package core

import "core:encoding/json"

// Shared JSON boundary used by the WASM ABI and native parity harness.
// All request-owned values die at the caller's arena reset. Only the query
// dispatcher owns persistent storage, with its own bounded allocator.
dispatch :: proc(method: string, payload: json.Value) -> (json.Value, string) {
	switch method {
	// Changes, conversations and agent messages: one codec, reached by every host.
	case "codec": return codec_dispatch(payload)
	// State records (docs/state-objects.md): the patch a change writes, and conversion.
	case "record": return record_dispatch(payload)
	case "query": return query_dispatch(payload)
	case "mutation": return mutation_dispatch(payload)
	// The vanish ledger, and what a device still holds from before records.
	case "sync": return sync_dispatch(payload)
	case "serving": return serving_dispatch(payload)
	case: return nil, "unknown core method"
	}
}
