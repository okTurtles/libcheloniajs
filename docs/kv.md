# Key-value store and KV slots

`@chelonia/lib` exposes its server-side KV store through two layers:

- **Raw primitives** — `chelonia/kv/set`, `chelonia/kv/get`,
  `chelonia/kv/setFilter`, and `chelonia/kv/queuedSet`. Thin wrappers
  over the relay's `POST`/`GET /kv/:contractID/:key` endpoints. See the
  [Key-value store](./api.md#key-value-store) selector table.
- **KV slots** — a declarative, typed key/value API layered on those
  primitives. Consumers register "slots" via `chelonia/kv/defineSlot`
  (or inline under the `kv` key of `chelonia/defineContract`); the
  library manages local mirroring, pubsub filter coalescing, conflict
  retries, and schema validation automatically. See the
  [KV slots](./api.md#kv-slots) selector table.

All slot selectors live in `src/kv.ts`.

## The local mirror

"Mirror" refers to `rootState._kv` — a local, in-state replica of the
server-side KV store covering every declared slot. The server remains
authoritative; the mirror is what consumers actually read. For each
`(contractID, key)` pair where a slot's `match` holds, the mirror keeps
the last server-confirmed value paired with its server etag (the value
CID) plus a load status — a [`KvMirrorEntry`](./api.md#types) of shape
`{ value: JSONType | undefined, etag: string | null, status: KvLoadStatus, lastError? }`
— so `chelonia/kv/read` answers synchronously from local state and
consumers never call `chelonia/kv/get` for a declared slot.

The library keeps the replica in lockstep with the server through four
update channels, each surfaced as a distinct `reason` on
`CHELONIA_KV_UPDATED` / `onUpdate`: the initial fetch after contract
sync (`'load'`), pubsub pushes from other clients (`'remote'`), this
client's own successful writes (`'local'`), and re-fetches after a
websocket reconnect (`'reconnect'`). Every channel validates the value
against the slot's `schema` before it lands and pairs the value with its
etag, so the mirror never holds a value the server didn't confirm, nor
one this client can't verify yet (see [Contract heights](#contract-heights)).
Because the mirror lives inside Chelonia's root state, it is projected
into external stores (Vuex, Pinia) by `chelonia/externalStateSetup`
with no per-key wiring — see
[External state sync](./api.md#external-state-sync).

### Lazy initialization

The mirror and its entries are created lazily:

- `chelonia/_init` sets `rootState._kv` only if it is not already
  present (so a mirror restored from a persistence layer is preserved,
  not clobbered), as a null-prototype plain object via
  `config.reactiveSet` so reactive frameworks (e.g. Vue) observe
  additions.
- The reconcile pass adds a `_kv[contractID][key]` entry only when a
  slot's `match` first returns `true`, seeding it with
  `status: 'non-init'`, `value: undefined`, and `etag: null`.
- The declared `defaultValue` is never copied into the mirror eagerly;
  `chelonia/kv/read` substitutes it at read time.

Direct observers of `rootState._kv` must therefore treat `status`, not
`value`, as the source of truth: `value: undefined` means "presenting
the default", not "no value configured" (see
[Consumer caveats](#consumer-caveats)). For a `_kv`-free view of root
state, project `{ ...rootState, _kv: undefined }`.

## Contract heights

Every KV value is stamped with the height its contract had when the
value was written. A client can verify a value only once its local copy
of the contract has reached that height (the signing key may have been
added after the local height), and the server only accepts writes
stamped with the contract's current height (`409` otherwise). Both
happen mostly right after switching devices, or while another device
is changing the contract. A value that can't be verified yet is not an
absent value: never treat it as one. The exact rules are in
[KV-REVAMPED.md §3.4](specs/KV-REVAMPED.md#34-height-stamps-verifiability-and-recovery).

The KV selectors report these cases with their own errors. Check them
with the predicates exported from the package root. They compare
names, so they work across realms and library copies, but they only
look at `e` itself: `findErrorCause(e, isKvHeightAhead)` finds one
wrapped in your own errors.

| Error | Predicate | Meaning |
|---|---|---|
| `ChelErrorKvHeightAhead` | `isKvHeightAhead` | The value (or the server) needed a contract height not reached locally; the message says whether to sync the contract, wait for a running sync, or just retry. `kvHeightAheadCause(e)` gives its `KvHeightAheadCause` (`requiredHeight`, `exact`, `localHeight`, `etag`, `httpStatus`). |
| `ChelErrorKvHeightMalformed` | `isKvHeightMalformed` | The value's height stamp is missing or invalid: it can never be verified, and syncing doesn't help. Overwrite it (`chelonia/kv/clear`). |
| `ChelErrorKvConflict` | `isKvConflict` | A write ran out of attempts on `412` conflicts, got a `412` without `onconflict`, or got a conflict value it can't read. Also matches the internal error raw `chelonia/kv/set` throws ([details](#raw-kvget-and-kvset)). |

Both height errors extend `ChelErrorInvalidMessageHeight` (`instanceof`
still holds), but have their own names.

### What the library does

- **`queuedSet`** recovers from
  `ChelErrorKvHeightAhead`: it syncs the contract and retries. A write
  gives up its place in the contract's queue while the sync runs, and
  concurrent callers share one sync. After the sync, the pubsub client
  subscribes again to the contracts it lost (not during a reset). A
  recovery sync that fails, or that an SBP filter vetoes, ends the
  recovery after one short wait for incoming events.

### Options and timings

`queuedSet` and
`withHeightRecovery` accept these options (`null` means the default,
for each option and for the whole options argument of
`withHeightRecovery`; invalid values reject with
`ChelErrorKvUpdateInvalid` before any request):

| Option | Default | Effect |
|---|---|---|
| `onHeightAhead` | `'sync'` | `'reject'`: reject with `ChelErrorKvHeightAhead` at once (no wait, no sync). |
| `maxHeightRecoveries` | `2` | Syncs before giving up. `0`: one short wait for incoming events, no sync. |
| `signal` | none | Aborting rejects with `signal.reason` if it is an `Error` (else an `AbortError`), even while the POST is in flight (`withHeightRecovery`: if the attempt passes it on), when the server may still store the write (its echo or the next load brings it in). Once the server has confirmed the write, the call resolves. |

Whatever the options, a `409` still makes `kv/set` sync the contract
once per call (see the
[migration notes](#migration-notes-for-direct-cheloniakvset-callers)).
The writers' `maxAttempts` (conflict attempts, default `3`) also
accepts `null` for the default.

| Timing | Value |
|---|---|
| Wait for incoming events to reach a height (`kv/set`'s `heightWaitMs` default; no wait while the pubsub socket is down) | 1.5 s |
| One caller's wait for a recovery sync, then it rejects with the original error | 30 s |
| `kv/set` re-signs after `409`s | at most 5 per call |
| Random delay before each `kv/set` re-sign after the first | 0.25-0.5 s |
| Random backoff before each `onconflict` retry | 0-1.5 s |

### Raw `kv/get` and `kv/set`

`chelonia/kv/get` never waits or syncs: it rejects with
`ChelErrorKvHeightAhead` or `ChelErrorKvHeightMalformed`. Its optional
third argument `{ signal }` aborts the GET, also while the body
downloads, and the call rejects with `signal.reason` if it is an `Error`
(else an `AbortError`). `chelonia/reset` aborts it either way. It
rejects with `ChelErrorUnexpectedHttpResponseCode` (`cause`: the
status) for a status other than 2xx or `404`, and with
`ChelErrorUnexpected` (`cause`: the `SyntaxError`) for a body that
isn't JSON. Wrap raw calls in `chelonia/kv/withHeightRecovery` to
recover:

```ts
const value = await sbp('chelonia/kv/withHeightRecovery', contractID,
  () => sbp('chelonia/kv/get', contractID, key, { signal }), { signal })

await sbp('chelonia/kv/withHeightRecovery', contractID,
  ({ heightWaitMs, queue }) => queue(async () => {
    const encryptionKeyId = sbp('chelonia/contract/currentKeyIdByName', contractID, 'cek')
    const signingKeyId = sbp('chelonia/contract/currentKeyIdByName', contractID, 'csk')
    if (!encryptionKeyId) throw new Error(`${contractID} has no 'cek' key`)
    if (!signingKeyId) throw new Error(`${contractID} has no 'csk' key`)
    return sbp('chelonia/kv/set', contractID, key, data, {
      encryptionKeyId, signingKeyId, onconflict, heightWaitMs, signal
    })
  }),
  { maxHeightRecoveries: 1, signal })
```

The attempt runs outside the contract's queue unless it calls
`queue(body)`. Pass `heightWaitMs` on to `kv/set`: it is `0` except on
the last `'sync'` attempt, so earlier attempts sync instead of
waiting. Only a `ChelErrorKvHeightAhead` thrown as is (not wrapped) is
recovered. Resolve key IDs in the attempt, since a recovery sync may
rotate keys (and `kv/set` stores plaintext without an
`encryptionKeyId`), and pass `signal` to `kv/get` and `kv/set` too:
the `signal` option alone can't stop a running request.

`chelonia/kv/set` waits briefly for incoming events to bring the
contract to a conflicting value's height before giving up. After a
`409` it syncs the contract once per call (see the
[migration notes](#migration-notes-for-direct-cheloniakvset-callers)),
then re-signs the same data once the contract catches up (waiting for a
running sync first), and rejects with `ChelErrorKvHeightAhead`
(`exact: false`) if it doesn't within `heightWaitMs` (default 1.5 s; no
wait while the pubsub socket is down), or after 5 re-signs (the second
and later ones after a random delay of 0.25-0.5 s). `409`s never reach
`onconflict`.

A resync of the contract (`chelonia/contract/sync` with `resync`, or a
key share this device was missing) removes its keys and height, then
its replay restores them. `kv/set` waits up to `heightWaitMs` for a
running resync before each signature, and before it decodes the value
that `onconflict` gets (a `412`'s after the backoff, or the first
GET's), so that it decodes it against the replayed state. If the
resync doesn't end in time, that value is classified against the state
replayed so far: `ahead` (an unverifiable value) until the replay
reaches its height, else decoded. A signature that the resync still
blocks rejects with `ChelErrorKvHeightAhead` (`exact: false`,
`httpStatus: 0`, `requiredHeight`: the local height when the call
began, 0 if it had none), as does signing after a sync removed the
contract's state during the call (e.g. a resync that failed). Signing
for a contract that isn't in local state for another reason (e.g. never
loaded, or released), with no sync of it running, rejects with
`ChelErrorKvUpdateInvalid` (`… is not in local state`) instead. An
`onconflict` that awaits before it reads `currentData` can still get a
signature error from it, if a resync starts meanwhile.

With default options, the waits of one `kv/set` call add up to at most
30.5 s (33.5 s with `data` undefined): 1.5 s before its first signature
(4.5 s with `data` undefined), up to 3.5 s before each of the 5
re-signs after `409`s (3 s before the first), and up to 6 s before each
of the 2 retries after `412`s. Its requests, `onconflict` and the sync
after a `409`, which only `signal` bounds, come on top. Its waits for a
height or for a sync to end (and `withHeightRecovery`'s wait for a
recovery sync) don't keep a Node.js process running (no event could end
them then): a script whose only pending work is an awaited `kv/set`
exits during one.

A conflict value that `kv/set` can't read (in a `412`, or, with `data`
undefined, in the first GET) ends the call at once with its conflict
error (`isKvConflict`), whatever the attempts left. That error's
`.cause` (`KvConflictCause`) describes the server value of the last
`412`, or of that GET. For a `412` with neither body nor etag, `kv/set`
with `onconflict` GETs the value once per call. If that GET fails with
a status other than `404` or `410`, the write rejects with
`ChelErrorUnexpectedHttpResponseCode` (`cause`: the status) without
calling `onconflict`, or, on the last attempt, with a conflict error
whose cause has only `etag`.

Pubsub frames that are ahead are dropped with a warning; neither raw KV
pubsub handlers (`messageHandlers[NOTIFICATION_TYPE.KV]` of
`chelonia/connect`) nor slots receive them, and neither receives a
malformed one (the error is logged). A slot load that finds a value
ahead or malformed fails (`'error'`).

`onconflict` gets `currentStatus` (`'present'`, `'absent'`, `'ahead'`
or `'malformed'`). By default an unverifiable value fails the write
instead of reaching `onconflict`; a blind `kv/set` or `queuedSet`
writer, which doesn't need the current value, can pass
`allowUnverifiedConflict: true` to get it (reading `currentData` then
throws).

### Where not to await

A contract's side effects, `queueInvocation` bodies, and slot loads and
writes (so `onUpdate`, reducers and `onconflict`) run on that
contract's queue. From there, never await `update`, `clear`,
`queuedSet` or `sync` for the same
contract: they wait for the queue you hold, so they never settle. A
synchronous call from the same contract's `onUpdate` rejects with
`ChelErrorKvReentrant` instead; schedule it with `queueMicrotask` and
don't await it. `withHeightRecovery` never settles there if its
attempt calls `queue`, and from a side effect it gets no recovery sync
before its 30 s deadline.

Awaiting another contract's KV writes from a side effect works, but
holds your contract's queue for as long as their recoveries take, and
deadlocks if that contract's queued work awaits yours in turn.
Event listeners and raw pubsub handlers aren't awaited, so they may
await anything.

## `KvSlotDefinition` reference

| Field | Default | Purpose |
|---|---|---|
| `contractType` | (required) | Contract type/name string, or an array of strings. |
| `key` | (required) | KV key name. |
| `defaultValue` | `undefined` | Value returned by `chelonia/kv/read` before the slot is loaded or while it is in `'error'`. Never written into the raw mirror. |
| `schema` | none | Object with a synchronous `.parse(value)` method (e.g. a Zod schema). `null` / `undefined` are rejected anywhere in the value; model optional fields by omission or tagged unions, not `T \| null`. |
| `match` | `() => true` | Predicate `(cID, contractState, rootState) => boolean` deciding which contracts the slot attaches to. |
| `encryptionKeyName` | `'cek'` | Contract key name used for encryption. A missing named key rejects the write; set `null` explicitly to store plaintext. |
| `signingKeyName` | `'csk'` | Contract key name used for signing. A missing named key rejects the write. |
| `autoSubscribe` | `true` | Subscribe to pubsub for this slot automatically. |
| `autoLoad` | `'on-sync'` | `'on-sync'` loads on contract sync; `'on-demand'` waits for `chelonia/kv/sync` (or a successful `update`); `'never'` skips. |
| `refreshOnReconnect` | `true` | Re-fetch the slot on pubsub reconnect, on re-subscription of a lost contract, and when `chelonia/connect` replaces a client that had connected. |
| `defaultUpdater` | none | Factory `(value) => (prev) => next` enabling the plain-`value` form of `chelonia/kv/update`. |
| `onUpdate` | none | Callback `(value, ctx: KvUpdateCtx) => void` fired after every mirror change. Must not throw; must not synchronously call a same-contract KV write (rejected with `ChelErrorKvReentrant`; see the rejection taxonomy below). |

`KvUpdater<T>` receives `T | undefined`: `undefined` is passed when a slot
has neither a mirror value nor a `defaultValue`.

`chelonia/kv/set` now resolves to `{ etag: string | null }` instead of `void`; the return value is forwarded through `chelonia/kv/queuedSet` as well.

Slot values must reject `null` / `undefined` anywhere in the parsed value, not just at the root. This invariant is enforced for schema-backed and schemaless slots alike: `null` is reserved for wire-clear semantics and `undefined` for unloaded mirror state, so model optional fields as explicit tagged unions or by omitting the field rather than using `T | null`.

Slot writes resolve `encryptionKeyName` / `signingKeyName` inside the per-contract queue. A missing named encryption key rejects with `ChelErrorKvUpdateInvalid` instead of silently writing plaintext. Set `encryptionKeyName: null` explicitly to opt into plaintext slot storage. A missing signing key, or one whose secret key isn't loaded, always rejects. `chelonia/kv/queuedSet` now does the same with its `encryptionKeyName` (default `'cek'`) and `signingKeyName` (`'csk'`) options; it used to write plaintext when the encryption key was missing.

KV pubsub frames should carry `cid`; legacy or non-Chelonia frames without one still apply as `reason: 'remote'`, but preserve the mirror's previous etag and may cause extra conflict retries on the next local write.

Under sustained cross-client contention on a single key, a non-self remote frame that arrives while a conflict-resolved local write is still waiting for its echo forces one authoritative `chelonia/kv/get`. Consumers designing high-contention slots should expect up to one extra fetch per remote frame until the pending conflict marker is cleared.

## Filter ownership: don't mix slots with raw `setFilter`

Registering any slot for a contract transfers pubsub filter ownership
for that contract to the slot layer. The first slot to attach — even
one declared `autoSubscribe: false` — causes the library to emit a
`chelonia/kv/setFilter` frame for that contract. An
`autoSubscribe: false`-only contract therefore receives
`setFilter(cID, [])`, which tells the server to deliver no KV pubsub
for that contract.

Do not call `chelonia/kv/setFilter` directly on a contract that also
has declared slots, and do not rely on the default "receive all keys"
behavior for raw KV reads on such a contract. Use a dedicated contract
for raw-KV usage, or declare `autoSubscribe: true` slots for every key
you need delivered.

## Migration notes for direct `chelonia/kv/set` callers

The direct `chelonia/kv/set` contract has been widened to support the
slot-API plumbing. Three type-level changes are observable to existing
direct callers (the high-level slot API hides them):

- **`chelonia/kv/set` resolves to `Promise<{ etag: string | null }>`**
  (previously `Promise<void>`). Callers that simply `await` and ignore
  the result are unaffected at runtime; callers that annotate the result
  as `void` must drop that annotation or accept the returned object.
- **`onconflict` return type is now `Promise<[JSONType, string | undefined] | false>`**
  (previously `Promise<[JSONType, string]>`). The `etag` element may be
  `undefined` when the server returned neither `x-cid` nor `etag`
  (typical for 404 / 410 fall-throughs); the primitive then sends
  `if-match: ""` (no value), so the POST still goes through. A truthy
  result that isn't such an array, or `undefined` data (not a
  `JSONType`), rejects with a `TypeError`.
- **Any falsy `onconflict` return aborts the write** (including `false`,
  `null`, `undefined`, `0`, `''`). The runtime `if (!result) return false`
  guard already existed pre-revamp, so a falsy return always silently
  aborted; the type now *advertises* `false` as a valid return value
  where previously it was only representable at the type level as a
  tuple. No runtime behaviour change for existing callers.

Behaviour changes (see [Contract heights](#contract-heights)):

- **A `409` (stale height stamp) is no longer a conflict.** It doesn't
  call `onconflict` or count against `maxAttempts`: `kv/set` re-signs,
  or rejects with `ChelErrorKvHeightAhead` (`exact: false`).
- **A `409` makes `chelonia/kv/set` sync the contract** (at most once
  per call) before it re-signs. A `409` means the value was signed with
  a stale contract height: this client missed some of the contract's
  events (e.g. its pubsub subscription was lost).
  - Before re-signing, `kv/set` waits for the contract's internal queue,
    and syncs only if Chelonia is subscribed to the contract and its
    height is still below the one the `409` asks for (the signed height +
    1, or the stored value's height if higher). A failing sync
    is logged and the write goes on. After the sync, failed or not,
    `kv/set` also subscribes the pubsub client again to the contracts it
    lost.
  - An abort (the caller's `signal`, or `chelonia/reset`) ends the write
    at once, with the signal's reason (an `AbortError` if the reason
    isn't an `Error`). During the wait for the sync, it skips a sync
    still in the queue; a sync that started runs to completion (unless
    the reset aborts it), and the pubsub client still subscribes again
    after it (but not during a reset).
  - Because of the queue wait, never await `chelonia/kv/set` from inside
    the contract's internal queue (e.g. a side effect), even for a
    contract Chelonia isn't subscribed to: a `409` would deadlock.
    `chelonia/kv/queuedSet`, `chelonia/queueInvocation` and the slot API
    use the public queue, which waits for the internal one, so they are
    safe to call (not to await) from a side effect.
- **Unverifiable values reject** with `ChelErrorKvHeightAhead` /
  `ChelErrorKvHeightMalformed` (from `kv/get`, and from `kv/set` instead
  of reaching `onconflict`), not with `ChelErrorInvalidMessageHeight`.
- **Signing for a contract that isn't in local state** rejects with
  `ChelErrorKvUpdateInvalid` (`… is not in local state`), not with a
  `TypeError` or `ChelErrorSignatureKeyNotFound`, unless a sync of it is
  running or removed its state during the call
  ([details](#raw-kvget-and-kvset)).
- **Invalid options reject up front.** A bad `maxAttempts` or
  `heightWaitMs`, or `data === undefined` without `onconflict`, rejects
  with a `TypeError` before any request. For `maxAttempts`, that is
  anything but `null`, `undefined` or a positive safe integer, including
  values that used to be accepted: `Infinity`, which retried conflicts
  without limit (use `Number.MAX_SAFE_INTEGER`), and `0`, negative,
  fractional, `NaN` or string values, with which a write without a
  conflict went through. Writes through `chelonia/kv/update`, `clear`
  and `queuedSet` reject the same values, so their callers are affected
  too.

## Schema-driven default normalization

If a slot's `schema` is a `.transform()` (or otherwise mutating)
parser, `defineSlot` runs the resolved `defaultValue` through
`schema.parse` once and stores the **post-parse** value as the slot's
effective default. Every `chelonia/kv/read` that falls back to the
default returns a deep clone of the post-parse value, not the raw
`defaultValue` you passed in. The parse must be idempotent
(`parse(parse(x))` structurally equal to `parse(x)`); registration
throws `ChelErrorKvSlotInvalid` otherwise.

## `chelonia/kv/update` rejection taxonomy (extended)

In addition to the cases listed in KV-REVAMPED.md §4.6,
`chelonia/kv/update` (and `chelonia/kv/clear`) reject with
`ChelErrorKvUpdateInvalid` when:

- The reducer (or `defaultUpdater` factory) **throws**. The original
  error is preserved on `.cause`.
- The reducer returns `null` or `undefined`. Use `KV_NOOP` to abort a
  write explicitly; bare `null`/`undefined` collides with the wire
  clear sentinel and the "not yet loaded" mirror representation.

Both rules apply identically on the first attempt and on every
conflict-retry pass.

`chelonia/kv/update`, `chelonia/kv/clear`, `chelonia/kv/sync`,
`chelonia/kv/queuedSet` and `chelonia/kv/withHeightRecovery` also
reject with `ChelErrorKvReentrant` when called for the **same
contract** from within the *synchronous* portion of that contract's own
`onUpdate` callback. `onUpdate` holds the per-contract
`chelonia/queueInvocation` lane, so a same-contract write issued during
the callback would enqueue behind the lane that is blocked awaiting the
callback — a deadlock. The guard is narrow (synchronous portion only)
so it never rejects an *independent* concurrent write that interleaves
with a slow async `onUpdate` (those queue safely and succeed).
`chelonia/kv/read` / `chelonia/kv/status` (synchronous, unqueued) and
writes to *other* contracts are always unaffected. To re-enter a
same-contract write, schedule it off the synchronous stack and do not
await it inside the callback:
`queueMicrotask(() => sbp('chelonia/kv/update', …))` — it queues
behind the lane and runs once it releases.

When a slot is in `'error'` status but still holds a retained value,
`update` first performs one silent authoritative reload and seeds the
reducer from the refreshed (or retained, if the reload fails) mirror
value — not from the declared default. Only an `'error'` slot with no
retained value seeds from the declared default. This prevents the
silent data loss that would occur if a default-seeded write carrying
the retained etag matched and overwrote the live server value.

**Abort after commit:** when the caller's `signal` aborts in the window
after `chelonia/kv/set` resolves, the write has already committed
server-side and its pubsub echo is deliberately suppressed. The mirror
(value and etag) stays stale until the next remote frame, local write,
or explicit `chelonia/kv/sync`. Other clients see the new value
immediately. Call `chelonia/kv/sync` after aborting if you need the
mirror reconciled.

## Inline definition via `chelonia/defineContract`

Slots can also be declared inline on a contract definition under the
`kv` key. `chelonia/defineContract` registers each entry automatically
under the contract name (the type stored for synced contracts) and diffs
added/removed keys on re-registration.

```ts
sbp('chelonia/defineContract', {
  metadata: { … },
  manifest: 'gi.contracts/identity',
  kv: {
    preferences: {
      defaultValue: {},
      schema: PreferencesSchema,
      defaultUpdater: (patch) => (prev) => ({ ...prev, ...patch })
    }
  },
  …
})
```

## KV_NOOP sentinel

```ts
import { KV_NOOP } from '@chelonia/lib'

// Inside an updater — abort the write without touching the server:
sbp('chelonia/kv/update', {
  contractID, key: 'lastSeen',
  updater: (prev) => {
    if (Date.now() - prev.ts < 30 * 60_000) return KV_NOOP
    return { ts: Date.now() }
  }
})
```

## Consumer caveats

Semantics that bite consumers who don't expect them. Internal
implementation detail (echo suppression, conflict-marker ordering,
filter-flush retries, the mirror's internal layout) is intentionally
omitted here; the source is authoritative.

- **Mirror `value` is canonical.** `rootState._kv[contractID][key].value`
  is always either a server-confirmed payload or `undefined`. A first-load
  404, a local `clear`, and a remote wire-`null` clear all leave
  `value === undefined`; the declared default is surfaced only through
  `chelonia/kv/read` and `onUpdate`, never written into the raw mirror.
  Direct `rootState._kv` readers must treat `status`, not `value`, as the
  source of truth and substitute the default via `value ?? read(cID, key)`.

- **Unloaded writes can clobber.** `chelonia/kv/update` derives its
  `if-match` precondition from the mirror etag. A never-loaded
  (`'non-init'`) slot has `etag: null`, so its first `update` is sent with
  no precondition and overwrites whatever the server holds, even a value
  this client never read, instead of producing a `412`. Harmless for the
  default `autoLoad: 'on-sync'`; for `'on-demand'` / `'never'` slots, call
  `chelonia/kv/sync` before `update`.

- **`update` resolves with the committed value.** If the slot is replaced
  (`defineSlot`/HMR) or dropped after the server write commits, `update`
  still resolves with that committed value. `undefined` is reserved for
  `KV_NOOP` / abort ("no write happened"), so callers can distinguish a
  persisted write from a genuine no-op.

- **Event ordering.** `CHELONIA_KV_UPDATED` fires *before* the slot status
  transitions, so an updated-handler that reads `chelonia/kv/status` sees
  the pre-transition status (e.g. `'loading'` on a first successful load).
  The `defineSlot`-replacement re-validate path is the exception: it flips
  status to `'loaded'` first. Either way, derive a "settled" signal from
  `CHELONIA_KV_STATUS_CHANGED` reaching a terminal status, not from inside
  a `CHELONIA_KV_UPDATED` handler. A first load of a never-written key
  emits only `CHELONIA_KV_STATUS_CHANGED` (`non-init -> loading ->
  non-init`), not `CHELONIA_KV_UPDATED`, because the value did not change.

- **`CHELONIA_KV_UPDATED` does not guarantee a change.**
  `chelonia/kv/clear` always emits, whereas a no-op first load suppresses
  the event, so the event fires on a superset of real changes. Compare
  `previousValue` against `value` if you need strict change detection.

- **Payloads are detached clones.** The `value` / `previousValue` fields
  on `CHELONIA_KV_UPDATED` and the `value` argument to `onUpdate` are deep
  clones of the mirror, not live references. Mutating them is safe (it
  cannot corrupt the mirror or other observers) but is not reflected back
  into the mirror; use `chelonia/kv/update` to persist a change.

- **`onUpdate` must be idempotent.** A slot replaced via `defineSlot` (or
  HMR) during an in-flight async load/write may still see its previous
  definition's `onUpdate` fire once after the replacement's own
  revalidation. Callbacks must not assume they are still the active slot
  for the contract/key.

- **`chelonia/reset` drains in-flight KV writes.** `reset` first waits
  for the contracts' queues (`chelonia/contract/wait`), where
  `chelonia/kv/update`, `chelonia/kv/clear` and `chelonia/kv/queuedSet`
  writes run, then aborts the network work still in flight (e.g. a raw
  `chelonia/kv/set`, which then stops before it syncs) and waits again,
  all before `postCleanupFn` and before clearing the KV runtime maps. So
  persistence hooks observe a quiescent mirror and continuations never
  run against torn-down state. If the queues haven't drained after
  [`resetDrainTimeout`](./configure.md#connection) ms (default `30000`),
  e.g. because a request hangs on a dead link, the reset aborts the
  requests still in flight at once: a queued write whose request hasn't
  settled rejects with an `AbortError` and leaves the mirror as it was.
