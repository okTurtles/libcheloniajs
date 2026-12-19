// Equality of values as JSON reads them, for the journal's diff
// (`src/journal.ts`): how array elements are read, `jsonEqual`, and
// `jsonEqualWithin`, its budgeted copy for the pairing.
//
// Internal, NOT part of the public API: `src/index.ts` does not re-export
// this module and `package.json` has no entry point for it. It is a module
// of its own so that `src/journal.test.ts` can check that the two
// equalities agree without them becoming exports of `src/journal.ts`,
// which is public.

import { deepEqualJSONType, has, isPlainObject } from 'turtledash'

// `left`: units of work left (see `PAIRING_BUDGET_PER_VALUE` in
// `src/journal.ts`); `keys`: the keys `definedKeys` listed so far.
export type Budget = { left: number; keys: Map<object, string[]> }

// An array element as JSON has it: a hole, or an element holding
// `undefined`, reads as `null`, which `JSON.stringify` writes in its place.
// Elements are read this way throughout the diff: read as absent, such an
// element would get an `add` or `remove`, which splices the array and
// shifts every later element, or an `add` whose `value` is lost once
// persisted. Whole elements are compared the same way (see `jsonEqual`).
// `arr[i]` is `undefined` for a hole too, so `readJSONIndex`'s `in` check
// would only cost time.
export function readElement (arr: unknown[], i: number): unknown {
  return arr[i] ?? null
}

// Whether a key of `keys` holds `undefined` in `obj`. An indexed loop:
// with `for...of`, inlined into the alignment's loop, it read large objects
// about 1.7 times slower.
function holdsUndefined (obj: Record<string, unknown>, keys: string[]): boolean {
  for (let i = 0; i < keys.length; i++) if (obj[keys[i]] === undefined) return true
  return false
}

// Number of keys of `keys` that do not hold `undefined` in `obj`.
function countDefined (obj: Record<string, unknown>, keys: string[]): number {
  let n = 0
  for (const k of keys) if (obj[k] !== undefined) n++
  return n
}

// The keys of `obj` that do not hold `undefined`, in order: those of its
// JSON copy. The pairing compares an element with many others, and listing
// a large object's keys at each comparison made it quadratic, so they are
// listed once per object and pairing, and kept in `work.keys` (never
// longer: a live object may change between two diffs). That listing is
// the only work of a comparison not charged to `work`; the comparison then
// reads only these keys, charged.
export function definedKeys (obj: Record<string, unknown>, work: Budget): string[] {
  return keptKeys(obj, work.keys, 0)
}

// `definedKeys`, kept in `kept` if `obj` has at least `min` keys.
function keptKeys (
  obj: Record<string, unknown>,
  kept: Map<object, string[]>,
  min: number
): string[] {
  let keys = kept.get(obj)
  if (keys === undefined) {
    keys = Object.keys(obj)
    const listed = keys.length
    if (holdsUndefined(obj, keys)) keys = keys.filter((k) => obj[k] !== undefined)
    if (listed >= min) kept.set(obj, keys)
  }
  return keys
}

// Comparing two objects lists the keys of both, and an alignment may
// compare an element with hundreds of others: a large object compared with
// many small ones made it cost the large object's size each time. So once
// an alignment (see `whileAligning`) compares two objects one of which has
// at least `KEY_GAP` keys more than twice the other's, it keeps the keys
// of each object of `KEY_GAP` keys or more that it lists, until it ends,
// and lists those once (see `jsonEqualListed`). Short of that, listing
// both costs less than three times the smaller one plus `KEY_GAP`. Smaller
// objects are listed at each comparison: most are compared once, and
// keeping them all took several times the time and memory of the
// alignment. So an alignment keeps at most one list per object of the two
// arrays (at any depth) with `KEY_GAP` keys or more, no longer than its
// keys: at most 1 list per `KEY_GAP` keys of the input, and no more keys
// than the input holds in all, dropped once the alignment returns or
// throws.
const KEY_GAP = 64

// What one alignment listed (see `KEY_GAP`): null until it lists keys
// once, then the keys it keeps, by object.
export type Alignment = { keys: Map<object, string[]> | null }

// The alignment running, if any (see `whileAligning`).
let current: Alignment | undefined

// `f()`, run as an alignment comparing with `alignedEqual`, which lists
// keys once when that pays (see `KEY_GAP`). The state is the alignment's
// own: `alignedEqual` passes it down as an argument, and `jsonEqual`
// called otherwise has none. So a diff or `jsonEqual` run during the
// alignment, by a getter or a Proxy trap it reads, starts afresh as any
// other call does and cannot change it, and the keys are dropped once the
// alignment returns or throws (a live object may change before the next
// diff). Within the alignment, a getter adding or deleting keys of an
// object whose keys it kept goes unseen by its later comparisons of that
// object: a state is plain JSON (getters with side effects are outside
// it), and a diff reading a state that changes meanwhile misses some of
// the changes with or without kept keys.
export function whileAligning<T> (f: () => T): T {
  const outer = current
  current = { keys: null }
  try {
    return f()
  } finally {
    current = outer
  }
}

// `jsonEqual` for the alignment `whileAligning` runs, with its state. It
// repeats `jsonEqual`'s first lines rather than calling it: with the extra
// call, aligning arrays of primitives took up to 25% longer.
export function alignedEqual (b: unknown, a: unknown): boolean {
  if (b === a) return true
  if (b === null || typeof b !== 'object') return deepEqualJSONType(b, a)
  return jsonEqualContainer(b, a, current)
}

// `deepEqualJSONType` reading `undefined` as `diffInto` does: a key holding
// it counts as absent, an array element holding it reads as `null`. So it
// is true exactly when `defaultDiff(b, a)` is empty. Arrays are aligned
// with it, not with `deepEqualJSONType`: Chelonia records an event on a
// JSON copy of the previous state, so after an event writes `undefined`
// the next one's before-state still holds it and its after-state does not,
// and elements that differ only by it would match nothing (each one then
// diffed with a neighbour, or removed and added again). `s`: the alignment
// comparing them, if any (see `whileAligning`).
export function jsonEqual (b: unknown, a: unknown, s?: Alignment): boolean {
  if (b === a) return true
  // Primitives first, and containers in a separate function, so that this
  // stays small: aligning an array of primitives calls it (or
  // `alignedEqual`, which repeats it) for each pair it compares, and with
  // the container checks inline that cost about 25%.
  if (b === null || typeof b !== 'object') return deepEqualJSONType(b, a)
  return jsonEqualContainer(b, a, s)
}

// `jsonEqual` when `b` is an object. `jsonEqualWithin` repeats this with a
// budget, and `jsonEqualListed` its objects; change them together (see the
// note above `jsonEqualWithin`).
function jsonEqualContainer (b: object, a: unknown, s: Alignment | undefined): boolean {
  if (Array.isArray(b)) {
    if (!Array.isArray(a) || b.length !== a.length) return false
    for (let i = 0; i < b.length; i++) {
      if (!jsonEqual(readElement(b, i), readElement(a, i), s)) return false
    }
    return true
  }
  if (isPlainObject(b) && isPlainObject(a)) {
    const bObj = b as Record<string, unknown>
    const aObj = a as Record<string, unknown>
    if (s !== undefined && s.keys !== null) return jsonEqualListed(bObj, aObj, s)
    const bKeys = Object.keys(bObj)
    const aKeys = Object.keys(aObj)
    if (bKeys.length !== aKeys.length) {
      const equal = jsonEqualCounts(bObj, bKeys, aObj, aKeys, s)
      if (equal !== undefined) return equal
    }
    let n = 0
    for (let i = 0; i < bKeys.length; i++) {
      const k = bKeys[i]
      const v = bObj[k]
      if (v === undefined) continue
      if (!has(aObj, k) || !jsonEqual(v, aObj[k], s)) return false
      n++
    }
    // Every key of `b` not holding `undefined` is a key of `a` holding an
    // equal value, so they are equal unless `a` has more such keys.
    return aKeys.length === n || countDefined(aObj, aKeys) === n
  }
  return deepEqualJSONType(b, a)
}

// `jsonEqualContainer` for two objects whose key counts differ, or
// undefined if it must compare their values. This and `jsonEqualListed`
// are apart so that `jsonEqualContainer` stays small enough for V8 to
// inline it (at most 460 bytes of bytecode), as aligning arrays of objects
// takes about 3% longer without; so is its indexed loop (`for...of` is
// about 110 bytes more).
function jsonEqualCounts (
  bObj: Record<string, unknown>,
  bKeys: string[],
  aObj: Record<string, unknown>,
  aKeys: string[],
  s: Alignment | undefined
): boolean | undefined {
  if (
    s !== undefined &&
    Math.max(bKeys.length, aKeys.length) >= 2 * Math.min(bKeys.length, aKeys.length) + KEY_GAP
  ) {
    s.keys = new Map()
    return jsonEqualListed(bObj, aObj, s)
  }
  // Key counts tell objects apart at once only when no key holds `undefined`.
  if (!holdsUndefined(bObj, bKeys) && !holdsUndefined(aObj, aKeys)) return false
  return undefined
}

// `jsonEqualContainer` for two objects once alignment `s` lists keys once
// (see `KEY_GAP`). As `jsonEqualWithin`, without a budget: equal if they
// have as many keys not holding `undefined`, and each such key of `bObj`
// is one of `aObj` holding an equal value.
function jsonEqualListed (
  bObj: Record<string, unknown>,
  aObj: Record<string, unknown>,
  s: Alignment
): boolean {
  const kept = s.keys as Map<object, string[]>
  const bKeys = keptKeys(bObj, kept, KEY_GAP)
  if (bKeys.length !== keptKeys(aObj, kept, KEY_GAP).length) return false
  for (const k of bKeys) {
    const v = aObj[k]
    if (v === undefined || !has(aObj, k) || !jsonEqual(bObj[k], v, s)) return false
  }
  return true
}

// `jsonEqual`, charging `work` a unit per value visited and per key of each
// after-side object, and false once `work` is spent. While `work` lasts it
// MUST answer exactly as `jsonEqual` does (kept separate so `jsonEqual`
// stays small on the hot path); change both together, and
// `jsonEqualListed`, which repeats its objects without a budget. The
// agreement is asserted by the "jsonEqualWithin answers as jsonEqual"
// suite of `src/journal.test.ts` (and for `jsonEqualListed`, by "answers
// as jsonEqual once it lists keys once"). Objects are read through
// `definedKeys`, so keys holding `undefined` are neither charged nor read:
// a value and its JSON copy are charged alike.
export function jsonEqualWithin (b: unknown, a: unknown, work: Budget): boolean {
  if (--work.left < 0) return false
  if (b === a) return true
  if (Array.isArray(b) && Array.isArray(a)) {
    if (b.length !== a.length) return false
    for (let i = 0; i < b.length; i++) {
      if (!jsonEqualWithin(readElement(b, i), readElement(a, i), work)) return false
    }
    return true
  }
  if (isPlainObject(b) && isPlainObject(a)) {
    const bObj = b as Record<string, unknown>
    const aObj = a as Record<string, unknown>
    const bKeys = definedKeys(bObj, work)
    const aKeys = definedKeys(aObj, work)
    work.left -= aKeys.length
    if (work.left < 0 || bKeys.length !== aKeys.length) return false
    // As many keys on each side: equal if each key of `b` is a key of `a`
    // holding an equal value.
    for (const k of bKeys) {
      const v = aObj[k]
      if (v === undefined || !has(aObj, k) || !jsonEqualWithin(bObj[k], v, work)) return false
    }
    return true
  }
  return deepEqualJSONType(b, a)
}
