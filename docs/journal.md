# Contract journal

Chelonia can keep an optional per-contract **journal** of every event
applied to a contract's state. For each processed event the journal
records:

- The event's identity (`hash`, `height`, `opType`, `description`),
- A strict-subset RFC-6902 JSON Patch diff between the contract state
  **before** and **after** processing,
- Periodic full snapshots so the journal stays bounded and the state
  at HEAD remains reconstructible.

The journal is **opt-in**: `enabled` defaults to `false`. Turn it on
via `chelonia/configure` (see [`configure.md`](./configure.md)).

---

## Table of contents

1. [Why journal](#why-journal)
2. [Enabling and tuning the journal](#enabling-and-tuning-the-journal)
3. [Public selectors](#public-selectors)
4. [Redactions](#redactions)
5. [Resync, gaps, and failed events](#resync-gaps-and-failed-events)
6. [Storage layout and observability](#storage-layout-and-observability)
7. [Custom `diff` / `applyPatch`](#custom-diff--applypatch)
8. [Full example: enable, read, reconstruct, clear](#full-example-enable-read-reconstruct-clear)

---

## Why journal

The journal is useful for:

- **Audit logs / debugging**: replay exactly what happened to a
  contract's state, including ops that failed processing.
- **Time-travel views**: reconstruct historical state without
  re-syncing from the relay server.
- **Compliance**: keep a redacted record of state mutations while
  scrubbing sensitive fields before they hit disk.

It is **not** a backup of contract messages — it records *state diffs
after processing*, not raw signed events. Use `chelonia.db/*` for
message persistence.

---

## Enabling and tuning the journal

```js
import sbp from '@sbp/sbp'
import '@chelonia/lib'
import { shortHashRedactor, defaultDiff, defaultApplyPatch, DEFAULT_SNAPSHOT_INTERVAL } from '@chelonia/lib'
// Equivalent, for consumers that want to tree-shake just the journal helpers:
//   import { shortHashRedactor, defaultDiff, defaultApplyPatch, DEFAULT_SNAPSHOT_INTERVAL } from '@chelonia/lib/journal'

await sbp('chelonia/configure', {
  journal: {
    enabled: true,
    snapshotInterval: 50,        // default DEFAULT_SNAPSHOT_INTERVAL
    contractIDs: [],             // empty = all contracts; or whitelist a subset
    redactions: [
      // Random, secret values (tokens): a hash tells the values apart without
      // revealing them.
      { path: 'invites.*.secret', redact: shortHashRedactor },
      // Guessable values (emails, roles, …): a constant sentinel. A change still
      // shows as a `redacted: true` marker.
      { path: 'profiles.*.email', redact: () => '[REDACTED]' },
      { path: 'profiles.*.role', redact: () => '[REDACTED]' },
      // Values to hide entirely: a sentinel as well.
      { path: 'secrets.apiKey', redact: () => '[REDACTED]' }
    ],
    markRedactedChanges: true,   // default while diff/applyPatch are the built-ins
    diff: defaultDiff,           // optional override
    applyPatch: defaultApplyPatch // optional override
  }
})
```

| Field | Default | Notes |
|---|---|---|
| `enabled` | `false` | Master switch. Must be a literal boolean. |
| `snapshotInterval` | `50` | Snapshot every N patches; trim to most recent snapshot at `2N`. Non-positive / non-integer values fall back to `50` with a `console.warn`. |
| `contractIDs` | `[]` (all) | Whitelist a subset. Stored via `.slice()`. |
| `redactions` | `[]` | `{ path, redact }` directives applied before diffing. Deep-copied. |
| `markRedactedChanges` | `true`* | Record changes that a constant redactor would otherwise hide. Must be a literal boolean. *Derived: defaults to `true` only while both `diff` and `applyPatch` are the built-ins, `false` otherwise. An explicit value always wins. |
| `diff` | `defaultDiff` | RFC-6902 subset diff implementation. |
| `applyPatch` | `defaultApplyPatch` | Patch applier used by `chelonia/journal/reconstruct`. |

See [`configure.md`](./configure.md#journal-configuration) for the
per-field validation and reconfigure rules.

### Snapshot cadence

With `snapshotInterval = N` the journal contains between `N` and `2N`
entries per active contract:

1. The first event records a `snapshot`.
2. Subsequent events record `patch` entries.
3. After `N` patches, a fresh `snapshot` is recorded.
4. Once the journal reaches `2N` entries, everything before the most
   recent snapshot is trimmed.

The first entry is **always** a snapshot, so
`chelonia/journal/reconstruct` can rebuild HEAD state by replaying
patches over it.

The `2N` ceiling holds unconditionally, including through runs of events
that produce no state to check-point (see
[Failed events](#failed-events) and
[Journal-side failures](#journal-side-failures)):

- If such an event lands on a snapshot boundary *because its redacted
  post-state projection failed*, the state is recovered by replaying the
  window — which is what `chelonia/journal/reconstruct` already returns
  for it — and the resulting snapshot is flagged `replayed: true`.
- Otherwise no snapshot is written for that boundary, and the ceiling is
  enforced by dropping the journal's oldest no-op entries instead. That
  cannot change what `reconstruct` returns, because an empty patch
  contributes nothing to a replay.

---

## Public selectors

All three are registered by importing `@chelonia/lib`.

### `chelonia/journal/get(contractID): { entries: JournalEntry[] } | undefined`

Returns a deep clone of the contract's journal block, or `undefined`
if the contract has no journal.

```js
const journal = sbp('chelonia/journal/get', contractID)
journal?.entries.forEach((e) => {
  if (e.kind === 'snapshot') console.log('snap @', e.height, e.opType)
  else console.log('patch @', e.height, e.patch.length, 'ops')
})
```

`JournalEntry` is a discriminated union:

```ts
type JournalEntry =
  | {
      kind: 'snapshot'
      hash: string; height: number; opType: string
      description?: string
      state: unknown // redacted clone of post-event state; null if
                     // the contract state was undefined (e.g., failed
                     // first-message processing) or if `redactions` threw
      error?: { name: string; message: string } // set if processMutation threw
                                                // on a first-event / resync /
                                                // forward-gap snapshot
      redactionError?: { name: string; message: string } // set if `redactions` threw
      diffError?: { name: string; message: string }      // carried forward from the
                                                         // patch entry at a boundary
      replayed?: true // `state` was recovered by replaying the window
                      // because this event's own projection failed, so it
                      // is NOT the state at this entry's `height`
    }
  | {
      kind: 'patch'
      hash: string; height: number; opType: string
      description?: string
      patch: JournalPatch[]
      error?: { name: string; message: string } // set if processMutation threw
      diffError?: { name: string; message: string }      // set if `diff` threw
      redactionError?: { name: string; message: string } // set if `redactions` threw
    }
```

`description` is **optional**: `chelonia/private/journal/recordEvent`
wraps `SPMessage.description()` in a `try`/`catch` and falls back to
`undefined` if it throws. Don't assume it's always present.

`JournalPatch` is RFC-6902-compatible (only `add` / `remove` /
`replace`), with RFC-6901 JSON-Pointer paths. Root-removal is
represented as `{ op: 'replace', path: '', value: null }` because
RFC-6902 doesn't define root-remove.

`replace` operations may additionally carry `redacted: true` — see
[Changes behind a constant redactor](#changes-behind-a-constant-redactor).
RFC-6902 §4 requires appliers to ignore members it doesn't define, so
the marker is safe to hand to any conformant JSON Patch library.

#### How arrays are diffed

Arrays are aligned by element, not compared index by index, so an
element that only shifted is not rewritten:

- **Alignment.** Elements equal on both sides are matched in order,
  reading `undefined` as JSON does (see
  [Supported state shape](#supported-state-shape)). A ring buffer that
  drops its oldest entry and appends a new one records one `remove` and
  one `add`; deleting or prepending an element records a single
  operation. An element that moved past others (`a` when `[a, b, c]`
  becomes `[b, c, a]`) is removed and added again.
- **In-place replacement.** Between two matched elements, as many
  elements on each side are diffed field by field with the ones whose
  place they took, as with index-by-index diffing. An array that kept
  its length is instead paired by position throughout when that gives a
  patch with fewer operations than the alignment's; a tie keeps the
  alignment. Both patches are counted as recorded, nested operations
  included (two elements the alignment diffs with each other count the
  operations of that diff), leaving out the elements the alignment diffs
  with the one in their own place, which record the same operations
  either way. So `[1, 0, 0, 1, 0]` → `[1, 1, 0, 1, 1]` records two
  `replace`s, and a ring of 5 strings that dropped and appended 3
  records 5 `replace`s rather than 3 `remove`s and 3 `add`s: fewer
  operations, though more bytes. But
  `['x', [1, 2, 3], [4, 5, 6], [7, 8, 9, 10], [11, 12, 13]]` →
  `['x', [14, 15, 16, 17], [7, 8, 9, 10], [18, 19, 20], [21, 22, 23, 24]]`
  keeps the alignment's 3 `remove`s and 3 `add`s instead of rewriting
  each list item by item (16 operations, or 28 with each number `n`
  wrapped as `{ v: { n } }`). The rule leaves out a ring (changed at
  both ends, with every matched element moved by the same number of
  places) whose last matched element is an object or array, such as a
  ring of records: pairing by position would diff each of its elements
  with another one. Its work does not compound with depth: the patch
  pairing by position is built only until it is as long as the
  alignment's, and arrays nested in the elements whose patches are
  compared (those the alignment diffs with another one, and those
  paired by position) are not decided again: they keep the alignment's
  patch, even where pairing them by position would take fewer
  operations. So where a record moved one place in an array that kept
  its length, its list
  `[1, 0, 0, 1, 0]` → `[1, 1, 0, 1, 1]` records 2 `remove`s and 2
  `add`s, and the ring of 5 strings above records 3 `remove`s and
  3 `add`s.
  Elements the alignment diffs with the one in their own place are
  diffed once the choice is made, and the arrays in them are decided as
  above: in a record that kept its place, that list records 2
  `replace`s. Each value is thus diffed at most twice, however deep it
  lies. Operations are counted, not bytes, so pairing by position can
  record in full an element that the alignment only edits: in
  `['p', 'm', r, 'n', 'z']` → `['m', s, 'n', 'c', 'z']`, where `s` is
  the record `r` with 3 of its fields changed, it records 4 `replace`s,
  one of them holding all of `s` however large, rather than the
  alignment's `remove`, 3 `replace`s and `add`. A hidden change in such
  an element then gets no marker, as in any subtree replaced wholesale
  (see [Changes behind a constant redactor](#changes-behind-a-constant-redactor)).
- **Pairing next to removes and inserts.** Where the two sides of a
  stretch between matches differ in length, changed elements are paired,
  in order, with the most alike old ones and diffed field by field; the
  others are removed or added. Two objects are alike when more than half
  of their keys hold equal values, or alike ones (a key holding
  `undefined` counts as absent, here and in the sizes of the fallback
  below). Two arrays are alike when at least half of their elements
  match in order, as far as a short search finds them: past about 4
  changed elements spread through 100, 14 through 1000 or 50 through
  10,000, only the elements before the first change and after the last
  one count. Any other two values (e.g. two strings, or an object and a
  number) always are. So an object that changed in half or more of its
  fields next to a removed or inserted element is removed and added
  again, while strings and numbers pair from the start of the stretch,
  not necessarily with the value they replaced: `['a', 'b', 'c', 'd']` →
  `['B', 'c', 'd', 'e']` records `remove /1`, `replace /0` (`'B'`) and
  `add /3` (`'e'`).
- **Operation order.** Within each array, every `remove` comes first,
  in descending order of its index in the before-array, followed by the
  `add`s and nested operations in ascending order of their index in the
  after-array, so every index is valid when the patch is applied in
  order.
- **Fallback to pairing by position.** Aligning and pairing are bounded
  in work. Past the bound, elements are in practice paired by position,
  as index-by-index diffing does, so elements that only shifted are
  rewritten. That takes edits that are many on both sides, or large
  elements among several changed ones:
  - Removing or inserting one run of adjacent elements never falls
    back: dropping the 500 oldest entries of 1000 records 500 `remove`s.
  - A ring buffer that dropped and appended *k* entries at once falls
    back from *k* = 11 in a ring of 20, 17 in one of 100 and 46 in one
    of 1000, however large its entries. The count is per side: a ring of
    20 that drops 10 and appends 10 is still aligned. Rings of 11 or
    fewer never fall back, though a ring of strings or numbers may be
    paired by position by the in-place rule above.
  - Removals or insertions spread through the array take more: about 30
    in an array of 100, about 85 in one of 1000, never in one of 20.
  - A reversed array falls back from 12 elements.
  - Between two matches, many elements removed and others inserted in
    one place are paired by position: from 13 chat messages of 4 fields
    replaced by 12 others, fewer for messages with more fields or with
    nested values (10 by 9 at 8 fields, 7 by 6 at 20, and from 8 by 7 to
    11 by 10 at 4 fields plus a small nested object or array, depending
    on its shape), however long their strings.
  - Large elements are paired by position too when each is compared
    with several others: two edited objects of about 500 keys next to a
    removed one (three of about 100 keys), an edited array of about 1000
    strings or numbers next to two removed ones, or an edited object of
    about 1000 keys next to three small objects removed or inserted
    (about 130 keys next to ten). Keys holding objects or arrays of a
    few values lower these sizes, by how much depending on their shape:
    two edited objects of about 20 to 105 keys (about 105 holding
    objects of one number, 55 to 70 holding arrays of one). The patch
    then diffs each with the element in its place, rewriting every value
    that differs (over 1000 operations instead of 3 for two objects of
    520 keys).
  - An edited object keeps its old version next to up to 255 removed
    ones of its size, however many keys they have, if those hold strings
    or numbers. Keys holding objects or arrays of a few values lower
    that, depending on their shape: at 300 keys, to between 1 and 12
    removed ones for objects and between none and 8 for arrays. With
    arrays of numbers or strings that differ from one record to the
    next, it is not kept even next to one removed past about 105 to 1040
    keys.
  - An edited array next to one removed array keeps its old version
    while its changes lie in one stretch of at most half of it, or are
    as few as the search for alike arrays allows (see above): about 4
    spread through 100 items, 14 through 1000 and 50 through 10,000, but
    no more than about 22 in an array of strings or numbers. Past that,
    both arrays are removed and the new one is added in full or, from
    about 2150 strings or numbers, it may be diffed item by item with
    the removed one (10,001 operations for 23 changes spread through
    10,000).

### `chelonia/journal/reconstruct(contractID): unknown | undefined`

Replays the journal from its most recent usable snapshot to recover the
contract's HEAD state, with `redactions` already applied. Returns
`undefined` if there is no journal for `contractID`, **or** if the
stored journal is empty / contains no snapshot with a usable state to
seed from.

A snapshot's `state` is `null` when the event it records had no
post-state to project — the contract's first message failed to process,
or the `redactions` threw (see
[Journal-side failures](#journal-side-failures)). Such a *placeholder*
entry keeps the failure on the record but cannot seed a replay, so it is
skipped: reconstruction falls back to an older snapshot if the window
still holds one, and returns `undefined` otherwise. The recorder re-seeds
with a real snapshot on the very next event, so this is transient.

Throws `ChelErrorJournalCorrupt` (with `entryIndex`, `contractID`, and
`cause`) if a recorded patch fails to apply.

```js
import { ChelErrorJournalCorrupt } from '@chelonia/lib'

try {
  const state = sbp('chelonia/journal/reconstruct', contractID)
  console.log('redacted HEAD state:', state)
} catch (e) {
  if (e instanceof ChelErrorJournalCorrupt) {
    console.warn('journal corrupt at entry', e.entryIndex, '— clearing')
    sbp('chelonia/journal/clear', contractID)
  } else throw e
}
```

### `chelonia/journal/clear(contractID?): number`

Clears one contract's journal, or **all** journals if called with no
argument. Returns the number of contracts cleared.

```js
sbp('chelonia/journal/clear', contractID) // clear one
sbp('chelonia/journal/clear')             // clear all
```

You'll typically want to call this:

- When you genuinely change the `redactions` semantics (Chelonia does
  *not* auto-clear — see [`configure.md`](./configure.md#journal-reconfigure-rules)).
- When `chelonia/journal/reconstruct` reports corruption.
- On logout, before the next user signs in (or use `chelonia/reset`
  which clears state more broadly).
- Once after upgrading from v2.2.1 or earlier, if `redactions` use
  `shortHashRedactor` (see [Built-in redactors](#built-in-redactors)).

---

## Redactions

Redactions are applied to both the **before**-state and the
**after**-state *before* diffing. That means the journal never holds
the raw value of a redacted field — and `reconstruct` returns the
already-redacted view.

```js
{ path: 'profiles.*.email', redact: () => '[REDACTED]' }
```

- `path` is a dotted segment list (`a.b.c`). `*` matches any single
  key or array index.
- `redact(value, fullPath, contractName)` MUST:
  - Be pure (no I/O, no side-effects),
  - **Not mutate** `value` or `fullPath` (`fullPath` is a disposable
    copy anyway — mutating it cannot corrupt the journal's
    bookkeeping, but don't rely on that),
  - Return a **JSON-safe** replacement: `null`, strings, booleans,
    finite numbers, and arrays / plain objects thereof.
- `redact` is called only where the diff reads a value as present: a key
  holding `undefined` is skipped like a missing key, and an array
  element holding `undefined` is passed as `null`, which
  `JSON.stringify` writes in its place. So `redact` never receives
  `undefined`, and the next event, which gets the state through a JSON
  round trip, projects the same value. A container is passed as the
  state holds it, though, keys holding `undefined` included: a redactor
  that lists them (`Object.keys(v)`) makes the next event record a
  change, and one that copies them (`{ ...v }`) returns a result holding
  `undefined`, which is not JSON-safe (see below): the event that wrote
  the `undefined` records the sentinel, and the next one removes it.
  Other values that JSON does not keep as they are (`NaN`, `Date`s,
  functions, symbols) are passed as the state holds them (see
  [Supported state shape](#supported-state-shape)).

Non-JSON-safe results (`undefined`, `BigInt`, symbols, functions,
non-finite numbers, class instances, cycles, and holes in a sparse
array) are replaced with the string sentinel
`'[REDACTION_NON_JSON_SAFE]'` (exported as
`REDACTION_NON_JSON_SAFE_SENTINEL`) and a warning is logged — the
description names the offending path and the value's *shape* only,
never the value itself. Container results are normalized deeply, so a
JSON-safe projection with one unsafe leaf keeps its structure:

```js
// redact returns { id: 1, raw: <function> }
// journal stores   { id: 1, raw: '[REDACTION_NON_JSON_SAFE]' }
```

One rejection class is repaired without a sentinel. An array carrying
own enumerable keys that are not indices (`const a = [1, 2]; a.extra =
'x'`) still warns, but the keys are simply dropped — which is exactly
what `JSON.stringify` would have done to them, only now it happens
once, visibly, instead of silently at persistence time. Non-enumerable
and symbol-keyed properties are accepted untouched, since JSON ignores
those too.

Why the strictness: the journal is serialized by whatever persistence
layer snapshots `state.contracts`, and `JSON.stringify` drops
`undefined` members, renders `NaN` / `Infinity` as `null`, and throws
on `BigInt` and cycles. Letting such values in would corrupt
`chelonia/journal/reconstruct` after a reload. The requirement is a
*lossless* round-trip rather than a successful `JSON.stringify`, which
is why values that do serialize but come back reshaped — a `Date`
becomes a string, an array hole becomes `null`, an array's non-index
key disappears — are rejected as well.

Holes and `undefined` in contract state itself are treated differently:
they are data rather than caller error, so the journal's diff, and its
redactions where a path ends on them, read them as their exact JSON
equivalent (`null` for a hole or an `undefined` element, absent for a
key holding `undefined`) instead of flagging them. See
[Supported state shape](#supported-state-shape).

Both kinds of misbehaviour (a throwing redactor and a non-JSON-safe
result) are reported **once per projection**, not once per offending
leaf: a bad redaction directive usually matches many leaves, and the
recorder projects twice per event, so per-leaf logging flooded the
console in proportion to the size of the state. The aggregate names the
first offending path, its shape, and how many further leaves in that
projection hit the same problem.

### Built-in redactors

- **`shortHashRedactor(value)`** — returns the last 8 characters of
  the base58btc encoding of the blake2b-256 multihash (the digest
  after a 4-byte prefix) of `JSON.stringify(value)`, so a change to
  the value shows in the journal. The hash is unkeyed and 8
  characters (about 47 bits) single out one value among trillions:
  it hides only values nobody can guess. **Anyone with the journal
  can confirm a guess** by hashing it. Low-entropy values (booleans,
  small ints, short enums) fall to precomputation, and values from a
  list or a small space to hashing the list: emails of known people
  or from a leak, phone numbers, names, dates, numeric IDs, and
  contract IDs, which `state.contracts` lists next to the journal.
  Equal values also give equal outputs in every journal, which links
  them across contracts and devices. Use it for values that are both
  random and secret, such as tokens.

**Upgrading from v2.2.1 or earlier.** Up to v2.2.1, `shortHashRedactor`
returned the *first* 8 characters, which encode the hash's fixed
multihash prefix (`z2Drjgb` plus one character), so it took only about
18 values: different values often shared an output, and about one change
in 18 to a hashed value showed only as a marker. Its output now singles
out each value, so if you hash values someone could guess with it
(emails, phone numbers, names, IDs), switch those directives to a
constant sentinel before upgrading (see below). Journals recorded
before upgrading keep the old outputs in their snapshots and patches.
After upgrading, a value that an event changes or adds gets a new hash
while the others keep their old one, so the reconstructed state mixes
old and new hashes until the next snapshot (at most `snapshotInterval`
events later), and `chelonia/journal/get` returns old hashes until the
window is trimmed (within `2 * snapshotInterval` events). Snapshots
flagged `replayed: true` do not count: each is rebuilt from the window,
so it keeps the old hashes and delays both by another
`snapshotInterval` events (see
[Journal-side failures](#journal-side-failures)). To avoid both, clear
these journals once with
[`chelonia/journal/clear`](#cheloniajournalclearcontractid-number)
after upgrading, which also drops their history.

For values someone could guess, use a constant sentinel:

```js
{ path: 'profiles.*.role', redact: () => '[REDACTED]' }
```

### Low-level redaction helpers

These are exported for people building a **custom diff pipeline** (a
`diff` / `applyPatch` pair that needs to reproduce the built-in
redaction behaviour). Normal use of the journal never calls them: the
recorder applies redactions, detects hidden changes and emits markers
on its own.

For structural cloning and JSON-shaped deep equality, import `cloneValue`
and `deepEqualJSONType` from `turtledash`. Unlike `defaultDiff`,
`deepEqualJSONType` tells `undefined` apart from its JSON form:
`{ a: undefined }` and `{}` are unequal, and so are `[undefined]` and
`[null]`, though the diff between them is empty.

#### `applyRedactions(state, redactions, contractName, sites?)`

Deep-clones `state` and applies each `{ path, redact }` directive to
the clone, returning the redacted projection. Never mutates `state`. A
throwing redactor is caught and its leaf becomes
`REDACTION_ERROR_SENTINEL`; a non-JSON-safe result becomes
`REDACTION_NON_JSON_SAFE_SENTINEL` (see above).

Pass a `RedactionSiteMap` (a plain `Map`) as `sites` to learn what was
redacted where: each redacted leaf is recorded as its JSON Pointer
mapped to `{ original, replacement }`. This is the only way to recover
that information, because the returned projection deliberately keeps no
trace of the originals. A key holding `undefined` is not redacted, so it
has no site, and an array element holding `undefined` is recorded with
`original: null`.

> `original` is a **live reference** into `state`, not a copy. Treat
> the map as read-only and read it before `state` can change.

#### `hasHiddenChange(before, after)`

Takes two `RedactionSite`s for the *same* location (one from the
before-projection's site map, one from the after-projection's; for an
array element, the sites of the same element, even if it shifted to
another index) and returns `true` when some operation (op and path)
of the diff between the two `original`s is not exactly reproduced by
the diff between the two `replacement`s — the leaf case being "the
underlying value changed while its redacted projection did not". Two
consequences worth knowing:
a change to a *visible sibling* alongside a hidden one still returns
`true` (both diffs are non-empty but do not coincide), and a projection
that changed wholesale at its root returns `false`. Note
`synthesizeRedactedChangeOps` additionally suppresses markers the outer
diff already covers, so `hasHiddenChange(...) === true` alone does not
guarantee a marker.

#### `synthesizeRedactedChangeOps(patch, beforeSites, afterSites, redactedAfter)`

Given a diff and the two site maps, returns the patch with an identity
`replace` carrying `redacted: true` appended for every hidden change
that the diff did not already cover (`redactedAfter` is the redacted
after-projection, used to read the value each marker writes back over
itself). This is what produces the markers described in [Changes behind
a constant redactor](#changes-behind-a-constant-redactor).

The array `remove` / `add` operations of `patch` tell where each
surviving element came from, so every after-site is compared with the
before-site of the same element; an element the patch removed and added
again counts as new. This relies on the operation order
`defaultDiff` emits (described under `chelonia/journal/get`): per array,
every `remove` first, in descending order, then the `add`s in ascending
order, and any operation inside one of its elements after the `remove`s,
at the element's index in the after-array. An array whose `add` /
`remove` operations follow another order, or use an index such as `-`,
is compared index by index; nested operations that break the rule can
give wrong or missing markers.

### Changes behind a constant redactor

A constant redactor maps every value to the same output, so the
before- and after-states look identical at that path and a plain diff
emits nothing. The event would then be indistinguishable from one that
did nothing at all — or from one that failed.

Chelonia therefore records such changes explicitly, as an **identity
edit** flagged with `redacted: true`:

```js
{
  kind: 'patch',
  hash: 'h7', height: 7, opType: 'ae',
  patch: [
    { op: 'replace', path: '/secrets/apiKey', value: '[REDACTED]', redacted: true }
  ]
}
```

Read it as "the value at this path changed, but its journal projection
cannot show how". The operation writes back the value already stored
at that location, so replaying it is a no-op and
`chelonia/journal/reconstruct` is unaffected.

Each event gets its own marker — three consecutive writes produce three
patch entries with one marker each, and an event that leaves the value
alone produces none, even when it shifts the value to another array
index (unless the diff [pairs that array by
position](#how-arrays-are-diffed); see below). The journal does not grow
beyond its normal cadence.

Details worth knowing:

- The decision is made by comparing the **unredacted** values on both
  sides. Those values are only compared, never stored: the journal
  still holds nothing but redacted output.
- No marker is emitted when the change is already visible — because
  the redactor is value-dependent (e.g. `shortHashRedactor`), because
  the key was added or removed, or because a surrounding subtree was
  replaced wholesale.
- Container-returning redactors (e.g. keep `id`/`purpose`, hide `data`)
  are handled per-field: a change to the hidden part is marked even when
  a sibling field in the same container is also changing, and no marker
  is invented when only the visible part changed. This holds exactly
  while the redactor preserves the container's path shape. A *reshaping*
  redactor (e.g. `(v) => ({ profile: v.profile.name })`) breaks the
  correspondence between source paths and projected paths, so hidden
  changes under a visibly changed projected ancestor are still marked —
  and, since the projection then provides no way to verify the hidden
  parts, detection is conservative: a visible-only change under a lossy
  projection may also be marked. An extra marker is a no-op; a
  suppressed one would lose the only record of a hidden change.
- **Overlapping directives are supported, but their projected output is
  order-sensitive.** Each redactor still sees the result of earlier
  directives, while change detection compares each recorded site with its
  untouched pre-redaction value. If a later ancestor replaces a subtree
  containing an earlier redacted leaf, the ancestor site records the hidden
  change and the final projected value follows the configured order.
- Failed events are unaffected: they still record `patch: []` plus
  `error` (see [Failed events](#failed-events)). An empty patch is never
  ambiguous — five cases are distinguishable: a no-op event (`patch: []`,
  no error fields), a redacted change (`redacted: true` marker), a
  processing failure (`error`), a journal diff failure (`diffError`), and
  a journal redaction failure (`redactionError`). The last two are
  described under [Journal-side failures](#journal-side-failures).
- Array elements are followed through the diff (see
  [How arrays are diffed](#how-arrays-are-diffed)):
  - An element that only shifted (because one before it was removed or
    inserted) is tracked: it gets no marker, and a hidden change to it
    is marked at its new index.
  - An element the diff pairs by position (one replaced in place, e.g.
    the last message deleted and a new one appended in the same event,
    or any element of an array that fell back to pairing by position)
    is compared with the one that held its index before, so a hidden
    difference between the two is marked.
  - An element the diff removes and adds again counts as new, so a
    hidden change to it shows only as that `add`, without a marker.
  - A redactor that makes distinct elements identical (e.g.
    `messages.*` mapped to a constant) hides the move itself: the
    projections cannot show the shift, so each index whose underlying
    element changed gets a marker.
- Set `markRedactedChanges: false` to opt out and get the minimal diff
  instead. You normally don't need to: the default is derived from the
  active patch pipeline (see below), so installing a custom `diff` /
  `applyPatch` pair turns markers off automatically. Set it back to
  `true` only if your custom format also speaks RFC-6901 pointers.

### Redaction scope

Redactions cover **`state` only**. The `description` field on each
journal entry is a copy of `SPMessage.description()` and is **not**
redacted. For unencrypted ops `description()` can echo action data —
treat the journal at the same trust level as the description output.
If you need to scrub descriptions, strip them after reading via
`chelonia/journal/get`.

The `error.name` / `error.message` fields on failed-event patches are
also **not** redacted, and neither are `diffError` / `redactionError`.
Strip them downstream if leakage is a concern.

---

## Resync, gaps, and failed events

The journal recorder watches each event's `height` and the entry it last
recorded to decide between five cases:

| Case | Action |
|---|---|
| `height < lastEntry.height` (strict backwards) | Resync detected. Journal is collapsed to a fresh snapshot. |
| `height > lastEntry.height + 1` (gap) | Also treated as a resync — entries are missing (e.g. journaling was toggled off and back on, or `contractIDs` was widened). Cached `before`-state no longer matches, so producing a patch would corrupt `reconstruct`. Re-seeds with a snapshot. |
| `height === lastEntry.height`, same `hash` (duplicate) | Ignored; journal unchanged. |
| `height === lastEntry.height`, different `hash` (rewrite) | Also treated as a resync: two hashes at one height mean the chain was rewritten, so the recorded window describes an abandoned branch. Collapsed to a fresh snapshot. |
| `height === lastEntry.height + 1` (normal) | Patch entry recorded — unless the last entry is a placeholder snapshot (`state: null`), in which case a fresh snapshot is **appended** instead. The recorded history stays valid, it just needs a usable checkpoint, so nothing is discarded. |

### Failed events

If `processMutation` throws and Chelonia discards the mutation, the
recorder still emits an entry — empty `patch: []` plus an additional
`error: { name, message }` field copied from the captured `Error`:

```js
{
  kind: 'patch',
  hash: 'h7', height: 7, opType: 'ae',
  patch: [],
  error: { name: 'ChelErrorSignatureError', message: '...' }
}
```

The same `error: { name, message }` field is attached to **snapshot**
entries when the failure lands on a snapshot path — i.e. the first
event for a contract, or a resync / forward-gap re-seed (see
[Resync, gaps, and failed events](#resync-gaps-and-failed-events)). Without this, the error detail
would be silently lost on those three paths because they emit only a
snapshot and no accompanying patch entry.

```js
{
  kind: 'snapshot',
  hash: 'h0', height: 0, opType: 'c',
  state: null, // post-state was undefined because the mutation threw
  error: { name: 'ChelErrorSignatureError', message: '...' }
}
```

A snapshot with `state: null` is a **placeholder**: it records what
happened but holds nothing to replay from, so
`chelonia/journal/reconstruct` will not seed from it and the next event
re-seeds the window with a real snapshot. For the same reason the recorder
never anchors a [snapshot boundary](#snapshot-cadence) on `null`: when the
boundary event has no post-state the snapshot is skipped, and the window
is kept within its `2N` bound by dropping the oldest no-op entries
instead.

This makes failed events distinguishable from no-op events on every
path the recorder emits. Changes hidden behind a constant redactor are
distinguishable too, via a separate mechanism — see
[Changes behind a constant redactor](#changes-behind-a-constant-redactor).

### Journal-side failures

A configured `diff` or `redactions` set can throw on its own, while the
event itself processed perfectly well. That is a *journal-side* failure:
the recorder swallows it (recording never throws), records `patch: []`,
and labels the entry so the empty patch is not misread as "this event
changed nothing".

| Field | Meaning |
|---|---|
| `diffError` | The configured `diff` threw. |
| `redactionError` | A redactor threw *outside* the per-leaf guard — i.e. the whole projection failed, not a single leaf (a throwing leaf redactor yields `REDACTION_ERROR_SENTINEL` instead and is not a failure). |

```js
{
  kind: 'patch',
  hash: 'h4', height: 4, opType: 'ae',
  patch: [],
  redactionError: { name: 'TypeError', message: '...' }
}
```

On a redaction failure the diff is skipped entirely rather than run
against a missing projection: doing otherwise would fabricate a
whole-root `add` of the entire state (before-projection failed) or a
whole-root replace-to-`null` (after-projection failed), the latter
corrupting `reconstruct` outright. `diffError` and `redactionError` are
therefore mutually exclusive. `error` is orthogonal to both: it can
accompany `redactionError`, because an errored event still runs the
after-projection so the recorder has a state to snapshot from.

Both are **degradations, not corruptions**: the affected event's changes
are missing from the patch stream, so `reconstruct` returns the last
good state until the next snapshot re-seeds the window (bounded by
`2 * snapshotInterval` entries — see
[Snapshot cadence](#snapshot-cadence)). Three mechanisms keep a failed
projection from turning into a `reconstruct` error, or into a journal that
grows without bound:

- When the *after*-projection is the one that failed, the event's own
  post-state is a placeholder `null` and must not be snapshotted:
  anchoring the window on it would corrupt `reconstruct` once trimming
  discards everything before it. If such an event lands on a snapshot
  boundary, the state is recovered by replaying the window instead and the
  snapshot is flagged `replayed: true`. It holds the last good state
  (which is what `reconstruct` already returned for that window), not the
  state at its own `height`.
- If the replay is impossible too — only a custom `applyPatch` rejecting
  a recorded patch gets here — no snapshot is written at all, and the
  `2 * snapshotInterval` bound is instead enforced by dropping the oldest
  no-op entries. That cannot change what `reconstruct` returns, since an
  empty patch contributes nothing; what it costs is the `error` /
  `redactionError` detail on the dropped entries, so the newest ones are
  kept and the tail still evidences the ongoing failure. The same fallback
  bounds a run of [failed events](#failed-events) that leaves the recorder
  with no post-state at all.
- When the failure lands on a snapshot path (first event, resync,
  forward-gap re-seed) there is no prior state to fall back on, so the
  entry is written as a placeholder `state: null` and the next event
  re-seeds the window. `reconstruct` returns `undefined` in the
  meantime rather than replaying onto `null`.

Snapshot entries carry `redactionError` too, which is what distinguishes
a `state: null` snapshot caused by a failed projection from one caused by
an undefined post-state. `replayed: true` always comes with
`redactionError`, but not the other way around: when only the event's
*before*-projection failed, the boundary snapshot holds the event's own
valid post-state, keeps the carried-forward `redactionError`, and is
*not* flagged `replayed`. Use `replayed`, not the presence of
`redactionError`, to identify a recovered snapshot.

### Recording is non-throwing

The recorder is wrapped in a top-level `try`/`catch` and MUST NOT
throw — a journal bug can never break event handling.

---

## Storage layout and observability

The journal is stored at `state.contracts[contractID]._journal`,
alongside `HEAD` / `height` / `previousKeyOp` (not on the contract's
own state). It is serialized by any persistence layer that snapshots
that subtree.

### Disk footprint

With `enabled: true`, expect per active contract:

- Up to **two redacted full-state snapshots**,
- Plus up to ~`snapshotInterval` patch entries.

Tune `snapshotInterval` down (or set `enabled: false`) if state size
is a concern.

### Consumer-visible leakage

`_journal` is an own property of `state.contracts[contractID]`, so
anything handing out that subtree verbatim hands out the journal too.
The built-in consumers deliberately do not:

- **`chelonia/contract/fullState`** omits `_journal` from
  `cheloniaState`. Opt in with its third argument (the key is only
  present when a journal actually exists):

  ```js
  const { cheloniaState } = sbp(
    'chelonia/contract/fullState', contractID, undefined, { includeJournal: true }
  )
  ```

  Unlike `chelonia/journal/get`, which deep-clones, the journal is
  returned **by reference** here. Treat it as read-only.
- **`chelonia/externalStateSetup`** builds its mirror (e.g. Vuex) on
  top of `fullState`, so the external store never sees the journal.

Code that reads `state.contracts[contractID]` directly — your own
`EVENT_HANDLED` listeners, a persistence hook, anything serializing the
root state — still gets `_journal` as part of the bookkeeping subtree.
Project it out if that matters:

```js
const { _journal, ...bookkeepingWithoutJournal } = state.contracts[contractID]
```

The journal API itself remains accessible via `chelonia/journal/get`.

### Supported state shape

The journal's deep-clone is **JSON-shape only**. `Date` / `Map` /
`Set` / `Buffer` / class instances inside contract state are passed
through *by reference* rather than copied. In-place mutation of such
values would retroactively mutate prior journal entries and confuse
the `before === after` short-circuit in the diff.

Either:

- Keep contract state plain JSON, or
- Swap in a `structuredClone`-based `diff`/`applyPatch` override (see
  next section).

JSON-shape details worth knowing:

- **Array holes and `undefined` elements read as `null`.** A sparse
  array (`[1, , 3]`) has no JSON representation; `JSON.stringify` writes
  `null` in the hole, and for an `undefined` element too. `defaultDiff`
  reads both as `null`, so neither can be mistaken for a missing index —
  which would otherwise produce an insert/delete that shifts every later
  element and leave `reconstruct` failing or returning an array of the
  wrong length. A redactor gets `null` for them too (see
  [Redactions](#redactions)).
- **Own keys holding `undefined` read as absent.** `defaultDiff` treats
  a key holding `undefined` as absent — matching `JSON.stringify`, where
  `{ a: undefined }` serializes to `{}` — so adding or removing it while
  it holds `undefined` records nothing, and setting it to `undefined`
  records a `remove`. Aligning and pairing array elements (see
  [How arrays are diffed](#how-arrays-are-diffed)) read `undefined` as
  JSON has it too, at every size, so it never makes the diff match or
  pair elements otherwise than in the state's JSON copy. A redaction
  skips such a key (see [Redactions](#redactions)). State that needs to
  distinguish "absent" from "present but undefined" must supply a custom
  `diff` / `applyPatch`.
- **`undefined` lasts until the journal is reloaded from JSON.** The
  journal's clone writes `null` for a hole but keeps `undefined`
  (`{ a: undefined }` clones to `{ a: undefined }`, `[undefined]` to
  `[undefined]`), so snapshots, `add` / `replace` values that contain it
  and `chelonia/journal/get` hold it until then. Within the session,
  `reconstruct` can therefore return `undefined` where a snapshot or an
  operation's value captured it, even after the next event (which
  Chelonia applies to a JSON copy of the state) dropped the key or
  turned the element into `null`: that change records nothing. The
  result still serializes to the same JSON as the redacted HEAD state,
  and once the journal is reloaded from JSON, `reconstruct` never
  produces `undefined`.
- **`NaN` and `±Infinity` are compared as numbers.** `JSON.stringify`
  writes `null` for them, but the diff does not read them as `null`.
  So the event after one that wrote them, which Chelonia applies to a
  JSON copy of the state, records a change for each, usually a `replace`
  with `null` or a `remove` and an `add` of the array element holding
  it. Array elements holding them also match no element of that copy,
  so an array of them that shifts is rewritten element by element:
  dropping one of 1000 `{ id, score: NaN }` messages and appending one
  records about 2000 operations instead of 2.
- **Functions and symbols are not supported.** `JSON.stringify` drops
  them under a key and writes `null` for them in an array, as for
  `undefined`, but the journal records them as values. Once the journal
  is reloaded from JSON, an `add` or `replace` of one has lost its
  `value`, and a snapshot that held one under a key has lost that key,
  so the next event's `remove` (or `replace`) of that key fails as well:
  either way `reconstruct` fails until the next snapshot. Chelonia
  processes every event on a JSON copy of the state, so they are gone
  from contract state after the next event anyway.

---

## Custom `diff` / `applyPatch`

```ts
import type { JournalPatch } from '@chelonia/lib'

const structuredDiff = (before: unknown, after: unknown): JournalPatch[] => {
  // Your implementation here. Must return an RFC-6902-compatible patch
  // array (Chelonia restricts to add/remove/replace by convention).
}

const structuredApply = (state: unknown, patches: JournalPatch[]): unknown => {
  // Your applier here. Must be pure.
}

await sbp('chelonia/configure', {
  journal: { diff: structuredDiff, applyPatch: structuredApply }
})
```

Redacted-change markers are `{ op: 'replace', path, value, redacted: true }`
operations with an RFC-6901 pointer path, so they are only meaningful to
the built-in patch pipeline. Because of that, `markRedactedChanges`
defaults to `true` only while both `diff` and `applyPatch` are the
built-ins: as soon as you install a custom pair the default flips to
`false`, so no foreign pointer ops are appended to your patch format.
Pass `markRedactedChanges: true` explicitly if your custom format also
speaks RFC-6901 pointers and you want the markers back. Markers then
assume the operation order that `defaultDiff` emits (see
`synthesizeRedactedChangeOps`): per array, the `remove`s first, in
descending order, then the `add`s in ascending order, and operations
inside its elements after its `remove`s, at after-array indices. Arrays
whose `add` / `remove` operations follow another order are compared
index by index; nested operations that break the rule can give wrong
or missing markers.

To revert to the built-ins after a swap, pass them explicitly:

```js
import { defaultDiff, defaultApplyPatch } from '@chelonia/lib'
await sbp('chelonia/configure', {
  journal: { diff: defaultDiff, applyPatch: defaultApplyPatch }
})
```

(Or use `journal: null` to reset the whole block to disabled
defaults — which also wipes existing journals.)

---

## Full example: enable, read, reconstruct, clear

```js
import sbp from '@sbp/sbp'
import '@chelonia/lib'
import {
  shortHashRedactor,
  defaultDiff,
  defaultApplyPatch,
  ChelErrorJournalCorrupt,
  DEFAULT_SNAPSHOT_INTERVAL
} from '@chelonia/lib'

// 1. Enable journaling. (See configure.md for the rest of the config.)
await sbp('chelonia/configure', {
  // ... other configuration (connectionURL, contracts, hooks, etc.) ...
  journal: {
    enabled: true,
    snapshotInterval: 25,
    contractIDs: [],
    redactions: [
      // Random, secret values (tokens): a hash tells the values apart without
      // revealing them.
      { path: 'invites.*.secret', redact: shortHashRedactor },
      // Guessable values (emails, roles, …): a constant sentinel. A change still
      // shows as a `redacted: true` marker.
      { path: 'profiles.*.email', redact: () => '[REDACTED]' },
      { path: 'profiles.*.role', redact: () => '[REDACTED]' },
      // Values to hide entirely: a sentinel as well.
      { path: 'secrets.*', redact: () => '[REDACTED]' }
    ],
    markRedactedChanges: true,
    diff: defaultDiff,
    applyPatch: defaultApplyPatch
  }
})

// ... bootstrap your contracts, sync them, send actions ...
//     (see docs/configure.md for the full bootstrap example)

// 2. Read the journal for a contract.
const journal = sbp('chelonia/journal/get', contractID)
if (journal) {
  for (const e of journal.entries) {
    if (e.kind === 'snapshot') {
      console.log(`[snap] @${e.height} ${e.opType} (${e.hash})`)
    } else if (e.error) {
      console.log(`[err ] @${e.height} ${e.opType}: ${e.error.name}: ${e.error.message}`)
    } else if (e.diffError || e.redactionError) {
      const j = e.diffError ?? e.redactionError
      console.log(`[jrnl] @${e.height} ${e.opType}: not recorded: ${j.name}: ${j.message}`)
    } else {
      const hidden = e.patch.filter((p) => p.redacted).length
      console.log(
        `[diff] @${e.height} ${e.opType} +${e.patch.length} ops` +
        (hidden ? ` (${hidden} redacted)` : '')
      )
    }
  }
}

// 3. Reconstruct redacted HEAD state without re-syncing.
try {
  const head = sbp('chelonia/journal/reconstruct', contractID)
  console.log('redacted HEAD:', head)
} catch (e) {
  if (e instanceof ChelErrorJournalCorrupt) {
    console.warn(`corrupt at entry ${e.entryIndex} — clearing`)
    sbp('chelonia/journal/clear', contractID)
  } else {
    throw e
  }
}

// 4. Clear one contract's journal (e.g. to reclaim memory, or persisted
//    storage if you save `state.contracts`, or before serializing
//    `state.contracts` yourself).
sbp('chelonia/journal/clear', contractID)

// 5. Clear all journals.
sbp('chelonia/journal/clear')

// 6. Stop journaling entirely. Resets the journal config block to
//    disabled defaults AND wipes every persisted journal.
await sbp('chelonia/configure', { journal: null })
```

For the full configuration surface (and the rest of the
`chelonia/configure` selector), see [`configure.md`](./configure.md).
