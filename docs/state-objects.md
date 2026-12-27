# State objects: stamped records, packs and a relay cursor

How Roostr stores and syncs objects: the store on a computer
(`src/records*.odin`, synced by `harness/src/recordsync.ts`) and the app's
replica (`RoostrWebsite/app/crates/roostr-replica`) hold the same records,
speak the same wire format and reach the same state. The last section says
what happens to a store from before records.

## In one paragraph

An object is stored as its **current state**, where every property, block
and chat message carries a **stamp** (hybrid clock time + device). Two
copies of an object merge entry by entry - the newer stamp wins - so order
and repetition do not matter and there is no history to keep. An edit is a
**patch**: just the changed entries. The relay numbers each space's events
with a **cursor**. Every few hours a full copy folds the space into a
**pack** - all records, compressed and encrypted on Blossom - "as of cursor
N", and patches older than the pack (plus a margin) are deleted. A new device
downloads the pack, then asks for "everything after N". An online device asks
for "everything after my cursor". A **fingerprint** of the space tells any
device whether it is exactly in step.

```mermaid
flowchart LR
    E[Edit on any device] -->|patch: changed entries| R[Relay: numbered patches, last ~day]
    R -->|everything after my cursor| D[Online device]
    M[A full copy, e.g. the Mac] -->|every few hours: fold into pack as of #N| P[Pack on Blossom]
    N[New device] -->|1. download| P
    N -->|2. everything after #N| R
    R -.->|patches older than the pack + margin: deleted| R
```

## Goals

- A new device loads any space with **one download plus one query**.
- An online device catches up with **one query per reconnect**.
- **No edit history** to maintain.
- End-to-end encrypted, signed by members, works
  offline, every device converges to the same state.
- Lite devices (web, iPhone) can still fetch one object without the whole
  space.

## Non-goals

- Character-level co-editing of one paragraph (no text CRDT; a paragraph is
  one entry - newer wins).
- Edit history or undo of other people's changes.
- Files: they travel on their own ("Files on Blossom" below).

## Object records

```proto
message Stamp {
  uint64 time   = 1;   // hybrid logical clock: unix ms << 16 | counter
  uint32 device = 2;   // index into the space's device table (below)
}

message Entry {
  string key    = 1;   // property key, block id, message id
  Stamp  stamp  = 2;   // always written, even when zero
  bool   gone   = 3;   // tombstone: the entry was removed at `stamp`
  oneof body {         // a tombstone keeps an empty body of its kind
    Value       value   = 4;   // a property (existing Value message)
    BlockBody   block   = 5;
    MessageBody message = 6;
  }
}

message BlockBody {
  string   parent           = 1;   // "" = top level
  string   position         = 2;   // fractional key, sorts siblings (as pin_order)
  BlockContent content      = 3;   // existing block content (text, style, marks, ...)
  ValueMap fields           = 4;   // existing Block.fields (column width, ...)
  BlockAlign align          = 5;   // existing Block.align
  string   background_color = 6;   // existing Block.background_color
}

// Same fields as BlockBody; `content` is the existing chat block content
// (custom "chat", meta {author, ts, text, ...}).
message MessageBody { /* fields 1-6 as BlockBody */ }

message Record {
  string object_id   = 1;
  Entry  type        = 2;   // key "type": value {string_value: typeKey}
  Entry  deleted     = 3;   // key "deleted": value {bool_value}, object-level
  repeated Entry fields   = 4;
  repeated Entry blocks   = 5;
  repeated Entry messages = 6;
  int64 created_at   = 7;   // informational; merge keeps the smallest non-zero
}
```

Implemented in `core/record.odin` (and `roostr-engine`), checked against the
shared vectors in `core/testdata/record_vectors/`. Details both engines fix:

- **Canonical encoding** (hashing, packs): proto3 rules (defaults omitted,
  fields in number order); entries sorted by key; every map (Value maps at
  any depth, block `fields`, custom `meta`) sorted by key, a repeated key
  keeps its last value; a tombstone's body encoded empty.
- **Merge tie**: equal stamps (never written on purpose) - the larger
  canonical Entry bytes win, so merge stays commutative.
- **View** (record → object JSON): live fields; blocks and messages
  form one tree, children ordered by `(position, id)`, entries whose parent
  is gone are hidden; `created_at` = the record's, else the oldest stamp;
  `updated_at` = the newest stamp, tombstones included.
- **Participants** (both engines, `record_participants_split` in
  `core/record.odin`, `participants_split` in `roostr-engine`): a record
  stores a live discussion root's (custom `"discussion"`, data a
  Conversation) participants as one field entry each,
  `participant:<thread block id>:<participant>` = Int list index, stamped
  as the block, and the root keeps the rest of the Conversation with an
  empty participant list. The view joins them back - live Int entries
  under the root's prefix, ordered by `(index, id)`, re-encoded into the
  root - and hides every `participant:` field (their stamps still count for
  `updated_at`). A root whose bytes would not survive the split exactly
  (not decodable, not re-encoding to the same bytes, a participant listed
  twice or not UTF-8) stays whole. Vectors: `participants.json`.

- **Properties**: one entry per key. `name`, `channel`, `iconEmoji`, ... are
  properties.
- **Page text**: one entry per block. Order comes from `(parent, position)`;
  `position` is a fractional key (`core` already has `key_between`, used for
  pins), so two devices inserting at the same place both keep their blocks.
  Moving a block = new `parent`/`position` with a new stamp.
- **Chat**: one entry per message, keyed by message id. Messages from
  different devices never collide; editing one is a new stamp.
- **Removal** of a property, block or message is a tombstone entry
  (`gone`), so an older copy arriving later cannot bring it back.
- **Deleting the object** stamps `deleted`; restoring stamps it again.

### One entry per thing

Where two devices could overwrite each other, the record keeps one entry per
thing:

- **`updated_at` / `created_at`** = the newest / oldest stamp in the record.
- **Conversation participants**: one entry each (above), not one list -
  concurrent joins both survive.
- **Directory counters** stay one entry per device (`count:<type>:<device>`),
  so two devices never overwrite each other's count.
- **Block and message ids** stay fixed at creation; adding the same id twice
  is the same entry.
- The engine exists twice - Odin (`core/`) and Rust
  (`RoostrWebsite/app/crates/roostr-engine`, used by the app); both have
  `Record` and the merge, with shared test vectors.

### Device index

A stamp's `device` is a small number, not a key: a computer's store numbers
the devices it has seen itself (`devices.json`), a replica derives its own
from its key. It only breaks ties between equal times.

### Hybrid logical clock

`time` = max(local wall clock ms, highest time seen + 1) packed with a
16-bit counter. Every device advances its clock past any stamp it receives,
so a device whose wall clock is behind still writes stamps newer than what
it has seen, and a device whose clock runs ahead cannot keep winning once
others have seen its stamps. A stamp more than 24 h in the future is
refused on arrival.

## Merging

For every entry key, keep the entry with the larger stamp: compare `time`,
then `device`. That's the whole rule:

- commutative, associative, idempotent - any order, any repetition, same
  result on every device;
- a tombstone is an entry like any other: it beats older edits and loses to
  newer ones;
- `type` and `deleted` merge the same way.

Merging a pack, a patch or another device's record all go through the same
function: `record_merge(a, b) -> Record`.

### What happens on concurrent edits

| Two devices at once | Result |
|---|---|
| Different properties, blocks or messages | Both kept |
| Same property | Newer stamp wins |
| Same block's text | Newer stamp wins (that paragraph) |
| One edits a block, the other deletes it | Newer stamp wins |
| Both add blocks at the same spot | Both kept, ordered by position then id |

## Patches (the wire format for edits)

A patch is the changed entries of one object:

```proto
message Patch {
  string object_id = 1;
  repeated Entry entries = 2;   // type / deleted use keys "type" / "deleted"
}
```

- One patch per object per write (a mutation touching several objects
  writes several patches). Size is proportional to what changed, not to the
  object: a chat message on a 4 MB agent object is a few hundred bytes.
- Encrypted and tagged: NIP-44 with the personal
  conversation key or the space key; `h` = blinded object id; `s` = blinded
  space tag. Event kind **1081**, regular.
- Signed by the writing account's key; only a space's writers are read. What
  a patch may change is not checked field by field: a writer of a space can
  write any of its objects.
- Big patches (a pasted 2 MB page) are chunked with `c` tag parts.

## Relay cursor

RoostrRelay assigns every stored event a **sequence number per stream**: a
stream is one space tag (`s`), or one author's personal events. The relay
never reads the content; it only counts.

- Stored events get `seq` (monotonic, gap-free per stream, never reused).
- REQ filter field `after` (an integer, with exactly one `s` or one
  `authors` value): the stream's events with `seq > after`, in `seq` order,
  paged with `limit`.
- EOSE carries the stream's current head: `["EOSE", sub, {"head": 48231}]`.
- Live subscriptions deliver `seq` with each event so a device can store its
  cursor as it goes.

A device keeps one cursor per stream. Reconnecting = one REQ per stream.

## Packs

A pack is a space (or the personal stream) **as of cursor N**: every record,
tombstones included, in a fixed order.

- **Format**: a small header (`stream`, `cursor`, record count, bucket
  index) then 256 **buckets** by the first byte of `sha256(object_id)`,
  each bucket a run of length-prefixed `Record` protobufs sorted by id,
  compressed per bucket (raw DEFLATE, below) and the whole pack encrypted
  with the existing Blossom frame format (`harness/src/blossom.ts`:
  AES-256-GCM, 4 MiB frames). Per-bucket compression plus the index let a
  **Lite** device fetch the frames holding one bucket with an HTTP Range
  request instead of the whole pack. Byte layout below.
- **Key**: `HMAC-SHA256(space key, "roostr-pack-v1" || cursor)`, the cursor
  as 8 bytes big-endian (personal stream: the personal conversation key) -
  only members can read it, and every pack has its own key.
- **Announced** by an addressable event (kind **31081**, `d` = the blinded
  stream tag), signed by the builder, content encrypted like a patch:
  `{cursor, sha256, size, url, root, buckets: [16 hex chars x 256],
  records, built_at, builder}`. Relays keep only the newest per stream.
- **Built** by a full copy that is a writer of the space (the space's host
  computer; any full copy for the personal stream). When: every 6 hours, or after 2,000 patches, whichever comes first;
  never while the builder is behind the stream head.
- **Retention**: after a new pack is announced, the builder deletes
  (NIP-09) patches with `seq` <= the previous pack's cursor, and the
  previous pack's blob. So the relay holds one or two packs and at most
  about one pack interval plus a day of patches.

### Pack layout

Implemented in `core/pack.odin` (`pack_build`, `pack_read_header`,
`pack_bucket_bytes`, `pack_read_bucket`) and `roostr-engine`'s `pack.rs`
(the same, plus the encryption); `harness/src/pack.ts` encrypts and
decrypts for the harness. All three are pinned by
`core/testdata/record_vectors/pack.json`: plaintext, header, bucket hashes,
root, deflate outputs, pack key, encrypted bytes and frame ranges.

```
plaintext = varint(len(header)) || Pack_Header || payload
payload   = bucket 0 || bucket 1 || ... || bucket 255     (compressed)
bucket b  = DEFLATE( varint(len(r)) || r  for each record r in bucket b,
                     r = canonical Record bytes, sorted by object id )
            (an empty bucket is no bytes, not an empty DEFLATE stream)
blob      = Blossom frames of the plaintext under the pack key
```

```proto
message Pack_Header {
  string stream  = 1;
  uint64 cursor  = 2;
  uint64 records = 3;               // total record count
  repeated Pack_Bucket buckets = 4; // exactly 256, bucket b at index b
}
message Pack_Bucket {
  uint64 offset = 1;  // in the payload: the sum of the earlier lengths
  uint64 length = 2;  // compressed bytes; 0 exactly when count is 0
  bytes  hash   = 3;  // 32 bytes, always present: the bucket hash (Fingerprints)
  uint32 count  = 4;  // records in the bucket
}
```

Proto3 rules as the canonical Record encoding (zero fields omitted, fields
in number order). A reader refuses a header without exactly 256 buckets,
with a hash that is not 32 bytes, with offsets that are not contiguous, or
whose counts do not sum to `records`; and a bucket whose length, record
count, id order, bucket membership or hash (over each record's canonical
re-encoding) disagrees with its header entry. Two records for one object
are refused when building. The header is about 40 bytes per bucket (~10 KB),
so it always lies in frame 0.

**Compression is raw DEFLATE (RFC 1951), not zstd.** Odin has no zstd: no
pure-Odin codec exists, and binding libzstd would break `engine.wasm` (a
`js_wasm32` build that links nothing) and add a C library to the static
library the app's Rust crate links. DEFLATE is readable
everywhere without new native code: `core:compress/zlib` (Odin, pure, wasm),
`miniz_oxide` (Rust, pure, wasm), `node:zlib`, and browsers'
`DecompressionStream("deflate-raw")`. The compressor is our own
(`core/deflate.odin`, `roostr-engine` `deflate.rs`): greedy LZ77 over 32 KiB
with 64-candidate hash chains, dynamic Huffman blocks of 16,384 tokens,
fully specified tie-breaks - so both engines write the same bytes for the
same records and a pack's bytes are reproducible. A
later format can switch codec under a new key
label (`roostr-pack-v2`).

**Encryption** (`pack.rs` `pack_encrypt` / `frames_encrypt`, `pack.ts`
`encryptPack`): the plaintext split into 4 MiB frames; frame i is
AES-256-GCM under the pack key and the 12-byte big-endian nonce i, written
as ciphertext || 16-byte tag; the blob is the frames concatenated (the last
frame shorter; an empty plaintext is one empty frame). A per-pack key makes
the fixed nonces safe.

**Reading one bucket (Lite)**: frame i holds plaintext
`[i * 4 MiB, (i + 1) * 4 MiB)` and sits at blob bytes
`[i * (4 MiB + 16), (i + 1) * (4 MiB + 16))`, the last frame shorter.

1. Range-fetch frame 0 (`bytes=0-4194319`, or the whole blob when smaller),
   decrypt it and read the header and payload start `p` (`pack_read_header`
   needs only that prefix).
2. Bucket b covers plaintext `[p + offset, p + offset + length)`; with
   `first = (p + offset) / 4 MiB` and `last = (p + offset + length - 1) / 4 MiB`,
   Range-fetch blob bytes `[first * (4 MiB + 16), min((last + 1) * (4 MiB + 16), blob size))`
   (`frame_range` / `packFrameRange`).
3. Decrypt those frames with nonces `first ..= last` (`frames_decrypt(bytes,
   key, first)`), skip `p + offset - first * 4 MiB` bytes, take `length`,
   and `pack_read_bucket` it (checked against the header hash, so the
   records match the announced fingerprint).

Every byte is authenticated (whole GCM frames), so a Lite read costs frame
0 plus the one or two frames holding the bucket - up to ~8-12 MiB, not
1/256 of the pack. Packs (~6-8 MB) are one or two frames, so a Lite
device effectively downloads the whole pack; smaller frames for packs would
be a format change (new key label).

## Fingerprints

- **Record hash** = sha256 of the record's canonical encoding (entries
  sorted by key, unknown fields dropped).
- **Bucket hash** = sha256 of its records' hashes in id order.
- **Root** = sha256 of the 256 bucket hashes.

The pack announcement carries the root and the 256 bucket hashes: a device
that has applied everything up to the pack's cursor has the same root exactly
when it is in step, and the buckets say where it is not.

## Device flows

**New device / Lite → full**
1. REQ the pack announcement for each stream it needs (one round trip).
2. Download each pack (one HTTP GET each), verify sha256, decrypt,
   decompress, bulk-insert records in one transaction.
3. REQ `after: <pack cursor>` per stream; merge the patches.
4. Subscribe live.

**Online device reconnecting**: REQ `after: <my cursor>` per stream. If the
relay's oldest kept `seq` for the stream is above my cursor + 1 (I was away
past the window), go to "behind the window".

**Behind the window**: load the newest pack as a new device would, merging
into local state (local entries with newer stamps survive), then send
anything in the local journal.

**Offline edits**: patches go to a local **journal** and are sent on
reconnect, once the stream (and the personal one, which holds the vanish
ledger) was caught up: what was vanished meanwhile takes its unsent edits
with it. Their stamps are their real (hybrid) times, so they merge correctly
however late they arrive. A patch is removed from the journal when the relay
acknowledges it (`OK`); a resend is harmless (merge is idempotent).

**Lite device opening one object**: read the bucket index from the pack
header (frame 0), Range-fetch the frames holding that bucket (Pack layout),
take the record, then apply patches for that object (`h` filter, `after`
the pack cursor).

## Tombstones

Tombstones are kept: nothing drops them yet.

## The daemon's store

`src/records.odin`, the only mode the store has.

- **Disk**: `records/<bucket hex>/<objectId>.pb` (canonical Record bytes),
  `journal/<stamp hex>-<objectId>.pb` (one Patch per local write, removed on
  the relay's `OK`), `hlc` (the clock's last stamp time),
  `devices.json` (author / device key → stamp index; this install's key is
  `device-id`), `records/.converted` (what was here before records is
  converted, with any failures).
- **Mutations** plan a `Change`; `commit_change` replays it on the
  record's view with the writer hook and writes the entries it wrote (even
  with an unchanged value: `updated_at` moves) plus what the
  replay changed on the side (layout unwraps, width resets), all at one HLC
  stamp of this device. A block written with the shape it already had (the
  idempotent root add of `chat_post`) is left out unless nothing else
  changed, so it cannot overwrite another device's newer edit. Unchanged
  siblings keep their positions (longest increasing run); new or moved
  blocks get keys between their kept neighbours. Journal, clock and record
  are each written atomically, in that order; a crash in between is repaired
  from the journal on the next start.
- **Reads** (object fetch, queries, everything through `with_states`) are
  record views.
- **Participants**: stored as one field entry each, joined by
  `core.record_view` ("Object records" above); the daemon's patches use the same `core.record_participants_split` /
  `core.record_participant_prefix`, writing an entry per joined
  participant and a tombstone per one that left.
- **Not expressible as a patch**: a re-create (`restore`, `set_type`) keeps
  `createdAt` at the oldest stamp. `vanish` is not a patch either: it
  deletes the record and the object's journal entries (the ledger's own
  patch records it) and journals a `<stamp>-<objectId>.vanish` item (holding
  the object's space) for kind 1082.
- **Another identity** (key import, sign-out): everything of the old one is
  parked in `import-<ms>/` or `logout-<ms>/` and the store starts empty.

### Sync (daemon routes + harness, `harness/src/recordsync.ts`)

`bun run sync`. Daemon routes (`src/records_sync.odin`, writes service-only):

| Route | |
|---|---|
| `GET /api/records/journal` | `{items: [{id, objectId, space, patch (b64) \| vanish: true}]}` in write order |
| `POST /api/records/journal/ack` | `{ids}`: sent, removed from the journal |
| `POST /api/records/apply` | `{patches: [b64], vanish: [id]}` merged (`record_merge`, clock observed); `refused: [{objectId, reason}]` for a stamp > 24 h ahead or a vanished object (ledger, or a 1082 kept 30 days in `record-vanished.json`) |
| `GET /api/records/export?<select>&stream=&cursor=` | the stream's pack plaintext (b64), `root`, 256 bucket hashes, `records` |
| `POST /api/records/import-pack` | body = pack plaintext; every record merged (same refusals) |
| `GET`/`POST /api/records/cursors` | `record-cursors.json`: `{<stream>: {relay, cursor}}` |
| `GET /api/records/fingerprint?<select>` | `{root, buckets, records}` |

`<select>` = `space=<id>` (a shared space's objects) or `exclude=<ids>`
(the personal stream: objects in none of the shared spaces). An object's
space: a channel is its own, else its `channel` field.

Wire (shared with the Rust replica):

- **1081**: content NIP-44(stream key, base64(canonical Patch)), parts of
  40,000 chars with `["c", sha256(b64)[:16], i, n]`; tags `["h", blinded
  object id]`, space streams also `["s", space tag]`, `["h", space tag]`,
  `["owner", owner]` (so the owner's space deletion covers them), `["v",
  "1"]`. Stream keys and blinding: `identity.ts`, `shared-spaces.ts`.
- **1082**: NIP-44 `{"object_id"}`, same tags.
- **31081**: `d` = the space tag, personal `blindObjectId("stream:personal")`;
  NIP-44 JSON `{v: 1, stream, cursor, sha256, size, url, root, buckets
  (256 x 16 hex), records, built_at, builder, deleted_through}`.
  `deleted_through` = the previous pack's cursor: retained kind-5 requests
  keep the relay's `oldest` low in the personal stream, so a device also
  loads the pack when its cursor is below `deleted_through`.

Loop per stream: load the newest pack when the cursor is 0, below
`oldest - 1` or below `deleted_through`; page `REQ after` to the head
(cursor held below a half-received chunk group); one live `after`
subscription (a seq gap or a reconnect pages again); the journal goes out
once the stream was caught up, then on every commit, acknowledged on `OK`.
The builder (space: the host computer, `servesHere`; personal: any full copy; `GLON_RECORD_PACK_BUILDER`
= `1`/`0` forces it) flushes its journal, catches up, and once at the head
with 2,000 events or 6 h since the last pack (`GLON_RECORD_PACK_PATCHES`,
`GLON_RECORD_PACK_INTERVAL_MS`, checked every `GLON_RECORD_PACK_CHECK_MS`)
exports, encrypts (`pack.ts`), uploads to Blossom, announces, then NIP-09
deletes its own 1081/1082 with seq <= the previous pack's cursor and the
previous pack blob.

Space keys (`harness/src/space-keys.ts`, over the same relay connection):
the account's keyring backup (kind 30078, `d` = roostr-keyring, the key
file NIP-44 to itself) goes out at start and whenever the file changes,
always newer than the last one seen; another device's is merged (a missing
space is added, a newer keyId replaces, a vanished space stays out) and
answered with ours when it lacks a key held here. That is how a space
shared or re-keyed on one device opens on the others. The administrator
also publishes the allowlist (kind 30100) and gift-wraps each member the
current key once per keyId; wraps addressed here import keys and keep join
requests. A stream cursor is stored with its stream (`stream`): a re-keyed
space is a new stream, read from its start.

Test: `harness/src/recordsync.test.ts` (local RoostrRelay + Blossom, four
daemons, `GLON_ODIN_BIN` / `ROOSTR_RELAY_BIN` or built from source).

Open: cursors and packs use the first relay only; stamps carry the
daemon's local `devices.json` index (no shared device table yet; merge
still converges on ties by canonical bytes) and the signer is not checked
against it; a space's owner-only fields (`members`, `served_by`, …) are not
guarded against its other writers; the relay honours retention deletes only for the builder's own
events (other members' patches stay); tombstones are never dropped; a device that starts reading a re-keyed space before the
administrator's first pack of its new stream gets only the edits made
since the re-key.

## The app's replica

`RoostrWebsite/app/crates/roostr-replica`: the app on a device without its
own computer's store (roostr.space, the iPhone, the Mac app).

- **Store**: `records` (canonical Record bytes by id), `journal` and
  `record_meta` (stream cursors, the clock, the vanish ledger) - SQLite
  tables, IndexedDB stores.
- **Reads**: every state is `record_view` of the record (plus `heads` =
  the record hash); nothing is replayed or memoized.
- **Commits**: the planned `Change` goes through the engine's `record`
  action `patch` (`core/record_patch.odin` `record_patch_for_change`, the
  same code as the daemon's commit), stamped with the replica's HLC and its
  device index (first 4 bytes of sha256(signer pubkey) | 1); record,
  journal item and clock are one transaction; the journal is sent as kind
  1081 and an item leaves it on the first relay `OK`.
- **Sync**: per stream (personal = the author's events, each shared space
  its `s` tag), the newest 31081 pack when there is no cursor or the
  cursor is below the pack's `deleted_through` (as the harness: the relay's
  `oldest` alone misses a retention cut, any older kept event of the stream
  holds it down) or below the relay's `oldest - 1`, merged into what is
  held, then `REQ after` pages to the head, then one live subscription with
  seq (a gap or a reconnect catches up the same way, then the journal is
  sent).
  Cursors are of the first relay; patches go to all. A `vanish` also
  publishes kind 1082 and drops the records here; received 1082s drop the
  record and refuse its patches for 30 days.
- **Lite**: `RecordSync::fetch_object` reads one object from frame 0 and
  the frames holding its bucket (HTTP Range, `frame_range`), then its
  patches after the pack (`#h`).

Tests: `cargo test -p roostr-replica --test records`
(builds `../RoostrRelay` with odin, or `ROOSTR_RELAY_BIN`). Against the
daemon: `bun harness/scripts/records-daemon.ts` (relay + Blossom, a daemon
packing and patching its personal stream and a shared space; prints
`export RECORDS_DAEMON_*` and stays up), then with those exported `cargo
test -p roostr-replica --test records -- --ignored
a_replica_reaches_the_daemons_root`: each stream's root, and full and Lite
views of a sample, equal the daemon's.

## Directories: drawing a vault before holding it

A device that holds only part of the vault draws the
sidebar, spaces, types, properties and per-type counts from two kinds of
ordinary synced objects (`core/directory.odin`, type `directory`, hidden from
untyped queries, object lists and the graph like the vanish ledger):

- `__directory__` (no `channel`: the personal stream) - one field
  `space:<spaceId>` per live space: Map `{name, icon, created}` (`icon` =
  `iconImage` when set, else `iconEmoji`; `created` = the space's createdAt),
  and one `device:<recordId>` per live device record: Map `{name, kind}`
  (below; `last_seen` stays out, so the directory changes only when a
  device appears, goes or is renamed).
- `__directory__:<spaceId>` (`channel` = the space, so it is encrypted and
  routed with it) - `pin:<id>` Map `{name, icon, type, order, collapsed}`
  per pinned object, `type:<id>` Map `{key, name, icon, layout, builtin}`,
  `rel:<id>` Map `{key, name, icon, format, hidden, builtin}`, and
  `count:<typeKey>:<device>` Int.

Both carry `name` "Directory" and, once a builder completed them, `version`
1; one without `version` is not ready. Seen through `object_to_json`, a
directory's `fields` is a JSON object: a Map entry is
`{"mapValue":{"entries":{"name":{"stringValue":"…"},…}}}` (every key
present, "" / false when unset), a count `{"intValue":N}`.

**Counts merge per device.** Objects of a type in a space = the sum of its
`count:<type>:*` fields. A device writes only its own field (`device` in
the mutation payload, stable per install - the daemon's `<data>/device-id`,
a replica's kv `roostr-device-id`; the author when absent; never holding
`:`, so the type key is everything before the last `:`). Concurrent writes
from different devices never touch the same field. Counted: live objects
(not binned, not vanished) except spaces and bookkeeping (`directory`,
`vanish_log`, `device`, `user_prefs` and the engine internals the clients hide);
types and properties count under `type` and `relation`.

**Kept in step by every mutation.** `mutation_plan` ends with
`directory_maintain`: each object the plan writes or vanishes (and each
space it leaves) is projected before (stored) and after (stored + the
plan), and the difference - entries set or deleted, the writer's counts
moved by the delta - lands on its directory in the same plan, split into
changes that each fit one relay part. Only directories the vault already
holds, never one of a space that is gone, never one the plan itself
writes. A new space's directory is built complete by `channel_create`.

**Rebuilt where the whole vault is held.** `directories_repair` (also the
last step of `bootstrap_space_defaults`, so every daemon start and full
replica rebuilds) creates missing directories, rewrites differing entries,
deletes stale ones, writes its own count fields as the truth minus the
other devices' fields and sets `version`. Two devices building the same
directory at once merge into one object (fixed ids); their counts overshoot
until the next repair. A converged vault plans nothing.

**Device records** (`core/device.odin`). Every device of the account keeps
one personal object (no `channel`) under `__device__:<deviceId>` (the same
device id as its counts), type `device`, hidden like the directories:
`name` (auto: "Chrome at roostr.space", "iPhone", "Desktop app on
<host>", a daemon's computer name), `name_custom` (true once a person
renamed it: the auto name never replaces it), `kind` (`engine`, `browser`,
`iphone`, `desktop`), `holding` (`full`/`lite`), `percent` (0-100) and
`last_seen` (epoch ms). The device writes it with the `device_seen`
mutation (`object_id`, `name`, `kind`, `holding`, `percent`): on start,
when what it holds changes, and on a timer; the planner writes only the
fields that differ, and `last_seen` alone at most every 30 minutes
(`DEVICE_SEEN_MS`), so a running device does not churn its record.
The daemon writes its own (always `full`, 100%) from `src/device.odin`; a
replica from its backend. `device_rename` sets `name` and `name_custom`;
removing one is a plain `delete`, which its device undoes the next time it
runs (Object_Create revives it; `purge_deleted` never vanishes a device
record, which would forbid that). Settings lists them ("Your devices") by
a typed query; `/api/settings` and a replica's settings carry `deviceId`
so this device's row is marked.

## Files on Blossom (RoostrRelay)

RoostrRelay serves Blossom on its existing port:

- `GET|HEAD /<sha256>[.ext]` - the blob (Range supported); public by hash,
  bytes are ciphertext.
- `PUT /upload` - body = blob; `Authorization: Nostr <base64 kind-24242>`
  (BUD-11: `t`=upload, `x`=sha256, `expiration`); only pubkeys allowed to
  write to the relay (static or dynamic allowlist). Returns the BUD-02 blob
  descriptor. Max blob 512 MiB.
- `DELETE /<sha256>` - same auth, `t`=delete; only the uploader.
- `GET /list/<pubkey>` - BUD-02 list, uploader only.
- Storage: `<DB dir>/blobs/<sha256>`; written to a temp file, hashed while
  streaming, renamed on success.

Client side: a file is encrypted with a fresh random 32-byte key using
AES-256-GCM in 4 MiB frames (frame nonce = 12-byte big-endian frame index;
each frame carries its 16-byte tag), uploaded,
and the File object records `blob_sha256` (of ciphertext), `blob_key`
(hex), `blob_size`, `mime`, `name`. The object itself is encrypted on the
relays, so the key never travels in clear. The harness peer-to-peer store
stays as a local cache; the iOS app and the browser fetch from Blossom, so
files work everywhere.

The server list is the user's BUD-03 kind-10063 event, defaulting to the
RoostrRelay origin (`https://roostr-relay.fly.dev`).

Decisions (RoostrRelay implementation):

- Uploader claims live in `blobs/<sha256>.meta` sidecars, not SQLite (the
  relay's store is its own event log; no SQLite dependency was added).
- Same bytes uploaded by several pubkeys keep one blob with one claim each;
  `DELETE` drops the caller's claim (403 if it has none) and the bytes go
  with the last claim. `GET /list/<pk>` must be signed by `<pk>`.
- Auth `created_at` may be up to 60 s ahead (device clock skew); an
  `expiration` tag is required. With an empty static allowlist the relay
  is open, so any signer may upload, as with events.
- Uploads require `Content-Length` (chunked is 411); `X-SHA-256` disagreeing
  with the body is 409; an `x` tag not covering the body hash is 401.
  `HEAD /upload` (BUD-06) preflights with `X-SHA-256`/`X-Content-Length`.
- Descriptor `url` is `<proto>://<Host>/<sha256>` (no extension; blobs are
  ciphertext), or `BLOSSOM_PUBLIC_URL/<sha256>` when that is set.

### On a computer (`harness/src/blossom.ts`, `harness/src/files.ts`)

An upload is encrypted (fresh key, 4 MiB AES-256-GCM frames, nonce = frame
index big-endian) and PUT to the Blossom server - `GLON_BLOSSOM_URL`, else
the first configured relay whose NIP-11 lists `blossom`, else
`https://roostr-relay.fly.dev` - with a kind-24242 authorization; the File
gets `blob_sha256`, `blob_key`, `blob_url`. A failed upload leaves the File
peer-to-peer only. Reading: local store, then peers, then Blossom (decrypt,
check `file_hash`, keep locally). `GLON_BLOSSOM_BACKFILL=1` uploads every
local File lacking `blob_sha256` once at file-peer start.

## Upgrading an older store

Until December 2026 an object was a chain of content-addressed changes
(`changes/`), folded now and then into bases (`bases/`, before them
`checkpoints/`), and those were what synced. The daemon opens such a data
folder by itself: with no `records/.converted`, the first start
(`src/record_convert.odin`) replays every object once
(`record_from_object_state`) and writes its record. Nothing in the old
folders is written, moved or deleted. A device of the app converts its
database the same way.

- **Stamps**: every entry gets the time and author of the change that last
  wrote it (`Replay_Hook`); keys a change removed become tombstones; what a
  base holds gets the base's `updated_at` and device 0; positions come from
  `pin_key_between` by bisection over each sibling list.
- **Edits never sent** are kept, and go into the journal as patches of just
  the entries they last wrote. The rest of the old store is not sent as edits;
  it is in the packs this computer builds, as any record is. Sync
  catches up with the relay before any of it goes out, so a newer edit made
  elsewhere wins, edits to an object vanished since are dropped, and one
  binned since stays in the bin.
- **An edit made offline on a base that was replaced since** (`core/bases.odin`
  `base_classify`, `base_rebase`) is replayed on the current base, stamped no
  earlier than that base: it wins over what the base held, never over
  something written later.
- **Damaged files** are skipped and named in the log, left where they are. An
  object that does not replay is listed in the marker and the log. If a
  record cannot be written (a full disk) the store stops instead of going on
  without it; the next start converts again.
- **Dry run**: `glon-odin records-check [objectId]` (offline, reads
  `GLON_DATA`, changes nothing) converts every object, views it back and
  compares.

The events of the old sync (kinds 1078, 1079, 31078, 1080) are no longer
read, written or deleted; those still on a relay stay there, encrypted.

Test: `harness/src/old-store.test.ts` opens a folder written by the last
store of that kind (`fixtures/old-store.tgz`).

## Open questions

- Pack interval: 6 h / 2,000 patches is a starting point; tune after
  measuring patch volume per space.
- Whether to keep a short **local** history per object (last N patches) for
  a "what changed" view. Cheap, never synced.
