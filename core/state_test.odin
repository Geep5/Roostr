#+build !js
package core

import "core:testing"

dag_test_block :: proc(id: string, children: ..string, allocator := context.allocator) -> Block {
	b: Block
	b.id = id
	b.children_ids = make([dynamic]string, allocator)
	for c in children do append(&b.children_ids, c)
	return b
}

// ROOSTR-TREE-001: repeated child refs used to re-emit a subtree per
// reference, expanding 2^N on chained duplicates and looping forever on
// self-references. Every block id is emitted at most once.
@(test)
tree_serialize_dedupes_duplicate_child_refs :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	blocks := []Block{
		dag_test_block("r", "a", "a"),
		dag_test_block("a", "b", "b"),
		dag_test_block("b", "c", "c"),
		dag_test_block("c"),
	}
	tree := tree_build(blocks, context.temp_allocator)
	out := tree_serialize(&tree, context.temp_allocator)
	testing.expect(t, len(out) == 4, "diamond of duplicates must emit N entries, not 2^N")
	seen := make(map[string]bool, context.temp_allocator)
	for b in out {
		testing.expect(t, b.id not_in seen, b.id)
		seen[b.id] = true
	}
}

@(test)
tree_serialize_terminates_on_self_reference :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	// s must stay reachable from a root; an orphaned self-loop is simply
	// unreachable and never serialized at all.
	blocks := []Block{
		dag_test_block("r", "s"),
		dag_test_block("s", "s"),
	}
	tree := tree_build(blocks, context.temp_allocator)
	out := tree_serialize(&tree, context.temp_allocator)
	testing.expect(t, len(out) == 2, "self-referencing block emitted once")
}

// ROOSTR-TREE-002b: tree_unlink stopped at the first matching child ref,
// leaving a moved block linked through its old parent.
@(test)
tree_unlink_removes_every_duplicate_ref :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	blocks := []Block{
		dag_test_block("p", "m", "m", "k"),
		dag_test_block("m"),
		dag_test_block("k"),
	}
	tree := tree_build(blocks, context.temp_allocator)
	tree_unlink(&tree, "m")
	p := tree.by_id["p"]
	testing.expect(t, len(p.children_ids) == 1, "both duplicate refs must be removed")
	for cid in p.children_ids do testing.expect(t, cid != "m", cid)
}

// ROOSTR-TREE-002: the POS_REPLACE absorb shape from the finding — the
// parent lists the moved block twice; absorbing the parent's children
// after a first-only unlink made the block its own child.
@(test)
move_replace_absorb_stays_acyclic :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	blocks := []Block{
		dag_test_block("p", "m", "m"),
		dag_test_block("m"),
	}
	tree := tree_build(blocks, context.temp_allocator)
	op := Operation{kind = .Block_Move, block_id = "m", target_id = "p", position = POS_REPLACE}
	apply_block_move(&tree, op, "test-key", context.temp_allocator)
	testing.expect(t, replay_tree_valid(&tree), "move must not make a block its own child")
	m := tree.by_id["m"]
	for cid in m.children_ids do testing.expect(t, cid != "m", cid)
}

// A move that closes a cycle (a -> b while b is also listed under c, hiding
// the a -> b edge from the parent map) is refused exactly like a corrupting
// add: ROOSTR-TREE-002a.
@(test)
a_move_that_closes_a_cycle_is_refused :: proc(t: ^testing.T) {
	context.allocator = context.temp_allocator
	seed: Snapshot
	append(&seed.blocks, dag_test_block("a", "b"), dag_test_block("b"), dag_test_block("c", "b"))
	move := Change{id = make([]byte, 32), object_id = "obj", timestamp = 2}
	append(&move.ops, Operation{kind = .Block_Move, block_id = "a", target_id = "b", position = POS_INNER})
	state := Object_State{id = "obj"}
	testing.expect(t, !replay_apply(&state, &seed, []^Change{&move}, 1))
}

/** An object as `changes`, in this order, leave it. */
applied :: proc(changes: []Change, allocator := context.allocator) -> (Object_State, bool) {
	if len(changes) == 0 do return {}, false
	state := Object_State{id = changes[0].object_id, heads = make([dynamic]string, allocator)}
	append(&state.heads, hex_id(changes[len(changes) - 1].id, allocator))
	in_order := make([]^Change, len(changes), context.temp_allocator)
	for &c, i in changes do in_order[i] = &c
	ok := replay_apply(&state, nil, in_order, 0, allocator)
	return state, ok
}
