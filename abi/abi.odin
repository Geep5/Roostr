package abi

// Bounded byte/JSON ABI shared by every host build of the engine: the browser
// WASM module (wasm/) and the static library the app's native builds link (native/).
// The host writes one UTF-8 JSON request {method, payload} into the reserved
// buffer, executes it, reads the {result} or {error} envelope, then resets.

import "base:runtime"
import "core:mem"
import "core:encoding/json"
import "../core"

ABI_VERSION :: 3
REQUEST_LIMIT :: 16 * 1024 * 1024
SCRATCH_LIMIT :: 128 * 1024 * 1024
IS_WASM :: ODIN_ARCH == .wasm32 || ODIN_ARCH == .wasm64p32

request_bytes: [REQUEST_LIMIT]byte
response: []byte
reserved_length: int
busy: bool

when IS_WASM {
	// WASM has no virtual memory to grow into: one static scratch block. The
	// JS host catches the trap an exhausted request raises and resets.
	scratch_bytes: [SCRATCH_LIMIT]byte
	scratch: mem.Arena
} else {
	// Native hosts (iOS, macOS) cannot catch a trap: an exhausted fixed block
	// killed the app on every launch once one object's history outgrew 128 MiB
	// of request memory. Here the arena grows from the heap, every block is
	// handed back after each request, and only a request past
	// NATIVE_SCRATCH_CAP - far beyond what REQUEST_LIMIT of input can
	// need - still stops.
	NATIVE_SCRATCH_CAP :: 1536 * 1024 * 1024
	scratch: mem.Dynamic_Arena
	scratch_used: int
}

// Each host entry point calls this exactly once before any other export.
init :: proc() {
	when IS_WASM {
		mem.arena_init(&scratch, scratch_bytes[:])
	} else {
		heap := runtime.default_allocator()
		mem.dynamic_arena_init(&scratch, heap, heap, block_size = 4 * 1024 * 1024, out_band_size = 1024 * 1024)
	}
}

/** Empties the request arena; on native also returns its blocks to the heap. */
scratch_free_all :: proc() {
	when IS_WASM {
		mem.arena_free_all(&scratch)
	} else {
		mem.dynamic_arena_free_all(&scratch)
		scratch_used = 0
	}
}

// A failed allocator operation must not let ignored append errors return a
// partial successful result: an exhausted request stops here.
request_allocator :: proc(data: rawptr, mode: mem.Allocator_Mode, size, alignment: int,
	old_memory: rawptr, old_size: int, loc := #caller_location) -> ([]byte, mem.Allocator_Error) {
	when IS_WASM {
		bytes, err := mem.arena_allocator_proc(data, mode, size, alignment, old_memory, old_size, loc)
	} else {
		#partial switch mode {
		case .Alloc, .Alloc_Non_Zeroed, .Resize, .Resize_Non_Zeroed:
			scratch_used += size
			if scratch_used > NATIVE_SCRATCH_CAP do panic("core request memory limit exceeded")
		}
		bytes, err := mem.dynamic_arena_allocator_proc(data, mode, size, alignment, old_memory, old_size, loc)
	}
	if err == .Out_Of_Memory do panic("core request memory limit exceeded")
	return bytes, err
}

// Bound recursive JSON parsing independently of the byte and arena limits.
request_depth_ok :: proc(bytes: []byte) -> bool {
	depth := 0
	in_string, escaped := false, false
	for b in bytes {
		if in_string {
			if escaped { escaped = false } else if b == '\\' { escaped = true } else if b == '"' { in_string = false }
			continue
		}
		switch b {
		case '"': in_string = true
		case '{', '[':
			depth += 1
			if depth > 128 do return false
		case '}', ']': depth -= 1
		}
	}
	return true
}

@(export)
core_abi_version :: proc "c" () -> u32 {
	return ABI_VERSION
}

// One host call owns the request buffer until reset. No host pointer is ever
// dereferenced: the host writes only into this fixed exported reservation.
@(export)
core_reserve :: proc "c" (length: u32) -> rawptr {
	context = runtime.default_context()
	if busy || length == 0 || length > REQUEST_LIMIT do return nil
	busy = true
	reserved_length = int(length)
	response = nil
	scratch_free_all()
	return raw_data(request_bytes[:])
}

@(export)
core_execute :: proc "c" () -> u32 {
	context = runtime.default_context()
	if !busy || reserved_length == 0 do return 1
	allocator := mem.Allocator{procedure = request_allocator, data = &scratch}
	context.allocator = allocator
	context.temp_allocator = allocator
	envelope := core.jobj()
	if !request_depth_ok(request_bytes[:reserved_length]) {
		envelope["error"] = json.String("request JSON nesting exceeds 128 levels")
		response = core.marshal(json.Object(envelope))
		return 0
	}
	request, parse_error := json.parse(request_bytes[:reserved_length], parse_integers = true, allocator = allocator)
	if parse_error != nil {
		envelope["error"] = json.String("invalid request JSON")
	} else {
		method := core.json_str(request, "method")
		payload, present := core.json_field(request, "payload")
		if !present {
			envelope["error"] = json.String("missing request payload")
		} else {
			result, err := core.dispatch(method, payload)
			if err != "" {
				envelope["error"] = json.String(err)
			} else {
				envelope["result"] = result
			}
		}
	}
	response = core.marshal(json.Object(envelope))
	return 0
}

@(export)
core_response_pointer :: proc "c" () -> rawptr {
	return raw_data(response)
}

@(export)
core_response_length :: proc "c" () -> u32 {
	return u32(len(response))
}

// Safe after either success or a trapped execution. Response pointers become
// invalid immediately. reset_all additionally releases the persistent cache.
@(export)
core_reset :: proc "c" (reset_all: u32) {
	context = runtime.default_context()
	response = nil
	reserved_length = 0
	busy = false
	scratch_free_all()
	if reset_all != 0 do core.query_cache_reset()
}
