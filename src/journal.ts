// Journal — a compact diff-based record of contract state changes.
//
// Design philosophy: stay DUMB. The journal records "what changed" between
// the per-contract state immediately before and immediately after Chelonia
// processed an event. It MUST NOT replicate `processMessage` logic; if it
// did, it would diverge and become its own bug source.
//
// This file is intentionally split into:
//   - Pure helpers (defaultDiff, defaultApplyPatch, applyRedactions, ...)
//     which carry no Chelonia context and can be unit-tested in isolation.
//   - SBP selectors which glue the helpers into the Chelonia event
//     handling lifecycle.
//
// Patch shape is a strict subset of RFC 6902 (add / remove / replace) with
// JSON-Pointer paths. We never emit move/copy/test. The producer never
// emits a root-remove; instead the contract-cleared case is represented as
// `{ op: 'replace', path: '', value: null }`. The applier accepts the RFC
// 6901 `-` token for array tail-appends, rejects `replace` on missing
// object keys, and rejects `add`/`replace` whose `value` is absent. The
// intent is that output is consumable by any standards-conformant RFC 6902
// library and vice versa. Operations that only record "a redacted value
// changed" carry an extra `redacted: true` member, which RFC 6902 §4
// requires appliers to ignore.

import { blake32Hash } from './functions.js'
import sbp from '@sbp/sbp'
import {
  cloneValue,
  deepEqualJSONType,
  has,
  isPlainObject,
  readJSONIndex,
  safeDefine
} from 'turtledash'
import { ChelErrorJournalCorrupt } from './errors.js'
import {
  type Alignment,
  type Budget,
  definedKeys,
  jsonEqual,
  jsonEqualWithin,
  readElement
} from './journal-equal.js'
import type { SPMessage } from './SPMessage.js'
import type {
  CheloniaContext,
  ChelContractState,
  ChelRootState,
  JournalConfig,
  JournalEntry,
  JournalPatch,
  JournalRedaction,
  RedactionSite,
  RedactionSiteMap
} from './types.js'

// ---------------------------------------------------------------------------
// JSON-Pointer helpers
// ---------------------------------------------------------------------------

// RFC 6901 escapes: `~` -> `~0`, `/` -> `~1`.
export function escapePointerSegment (segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1')
}

export function unescapePointerSegment (segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~')
}

export function segmentsToPointer (segments: string[]): string {
  if (segments.length === 0) return ''
  return '/' + segments.map(escapePointerSegment).join('/')
}

export function pointerToSegments (pointer: string): string[] {
  if (pointer === '') return []
  if (pointer[0] !== '/') {
    throw new Error(`Invalid JSON Pointer: ${pointer}`)
  }
  return pointer.slice(1).split('/').map(unescapePointerSegment)
}

// Parse a dotted redaction path ("a.b.*.c") into segments. No escaping
// support — redaction paths are intended for development use on plain
// alphanumeric keys.
export function parseDottedPath (path: string): string[] {
  if (path === '') return []
  return path.split('.')
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

// Produce a JSON-Patch-style diff transforming `before` into `after`.
// Output order is recursive (parent before children). The patches array
// is NOT globally sorted deepest-first. Within one object the order of the
// operations on its keys is unspecified, as keys are independent.
//
// Arrays are aligned rather than compared index by index, so a ring
// buffer that drops its oldest element and appends a new one costs one
// `remove` and one `add` instead of a rewrite of every element. Elements
// equal under `jsonEqual` (`undefined` read as JSON has it, though `NaN`
// is not `null`) are matched in order (common prefix and suffix, then a
// longest common subsequence or, past its budget, the elements that occur
// once on each side). Between matches, and before the first and after the
// last one, elements replaced in place (as many on each side) are diffed
// field by field, by position. An array that kept its length is diffed by
// position throughout when that takes fewer operations; see `diffArrays`
// for the exceptions. Elsewhere
// changed elements are paired in order with the most alike old ones and
// diffed field by field, and the rest are removed or added (see
// `pairGap`). An element that moved past others, or changed in half or
// more of its fields next to a removed or inserted element, is removed and
// added again. An element that only shifted is tracked, unless both
// searches for matches give up: the LCS, when many elements were removed
// or inserted (see `LCS_BUDGET_PER_ELEMENT`), and then `uniqueMatches`,
// when more than half of those on the shorter side, common ends aside,
// were replaced, moved past others, repeat, or cannot be looked up by
// their JSON (see `uniqueMatches`). Elements are then in practice
// paired by position as index-by-index diffing would pair them. A single
// run of removed or inserted elements never falls back. The pairing gives
// up on large elements each compared with several others (see
// `PAIRING_BUDGET_PER_VALUE`), so two edited elements of a few hundred
// values next to a removed one are diffed with the elements in their
// places. Per array, every `remove` comes first, in descending
// before-index order, then `add`s and nested operations in ascending
// after-index order. So removes address the before-array and every other
// operation the after-array, and each index is valid when the patch is
// applied in order.
// `synthesizeRedactedChangeOps` relies on this order.
export function defaultDiff (before: unknown, after: unknown): JournalPatch[] {
  const patches: JournalPatch[] = []
  diffInto(before, after, [], patches, true)
  return patches
}

// `decide` is false inside the two patches `decideInPlace` builds to
// compare them. Arrays diffed there are not decided (see `diffArrays`), so
// the comparison never nests, and a value is diffed at most twice whatever
// the depth. So calls for a nested value pass `decide` on, except those of
// `decideInPlace`, which runs only when it is true.
function diffInto (
  before: unknown,
  after: unknown,
  segments: string[],
  out: JournalPatch[],
  decide: boolean
): void {
  // Identity / strict equality short-circuit.
  if (before === after) return

  const path = segmentsToPointer(segments)

  if (before === undefined) {
    out.push({ op: 'add', path, value: cloneValue(after) })
    return
  }
  if (after === undefined) {
    // RFC 6902 does not define `remove` at the document root, so we emit
    // `replace` with `null` instead. Only the root gets here: below it, a
    // key holding `undefined` counts as absent and an array element reads
    // as `null`.
    out.push({ op: 'replace', path, value: null })
    return
  }

  const bIsArr = Array.isArray(before)
  const aIsArr = Array.isArray(after)
  const bIsObj = isPlainObject(before)
  const aIsObj = isPlainObject(after)

  // If either side is a primitive or the container shape differs, replace
  // the whole subtree.
  if (bIsArr !== aIsArr || bIsObj !== aIsObj || (!bIsArr && !bIsObj)) {
    if (!deepEqualJSONType(before, after)) {
      out.push({ op: 'replace', path, value: cloneValue(after) })
    }
    return
  }

  if (bIsArr && aIsArr) {
    diffArrays(before as unknown[], after as unknown[], segments, out, decide)
    return
  }

  // Plain objects. A key holding `undefined` counts as absent, as
  // `JSON.stringify` drops it: once persisted, an `add` of it would have
  // lost its `value`, and a `remove` of it would find no such key in the
  // state reloaded from JSON. Each value is read once, as this loop is the
  // hot path of every diff, so the `remove` of a key that now holds
  // `undefined` comes among the `add`s (see above: the order within an
  // object does not matter). Keys are looked up with `has`, as one may be
  // named as an inherited property (`constructor`).
  const bObj = before as Record<string, unknown>
  const aObj = after as Record<string, unknown>
  const bKeys = Object.keys(bObj)
  const aKeys = Object.keys(aObj)
  for (const k of bKeys) {
    if (!has(aObj, k) && bObj[k] !== undefined) {
      out.push({ op: 'remove', path: segmentsToPointer([...segments, k]) })
    }
  }
  for (const k of aKeys) {
    const value = aObj[k]
    const prev = has(bObj, k) ? bObj[k] : undefined
    if (value === undefined) {
      if (prev !== undefined) {
        out.push({ op: 'remove', path: segmentsToPointer([...segments, k]) })
      }
    } else if (prev === undefined) {
      out.push({
        op: 'add',
        path: segmentsToPointer([...segments, k]),
        value: cloneValue(value)
      })
    } else {
      diffInto(prev, value, [...segments, k], out, decide)
    }
  }
}

// Work the LCS may spend per element of the unmatched middle, plus a flat
// allowance, before it gives up and `uniqueMatches` matches the elements
// that occur once on each side instead, or, if they are too few, the
// middle is paired by position. Typical edits (a few elements removed or
// added) need a small fraction of this, and a middle with elements on one
// side only (one run removed or inserted) never runs the LCS. It gives up
// on a log that dropped its 28 oldest of 100 elements and appended one (82
// of 1000), a ring that dropped and appended 11 or more of 20 (17 of 100,
// 46 of 1000, however large its elements, as a comparison costs one unit;
// counted per side, so dropping 10 of 20 and appending 10 stays aligned),
// about 30 removals or insertions spread through 100 elements (85 through
// 1000), a reversal of 12 or more elements, or a large array cut down to a
// few. Of these, if no element repeats, only the reversal, a ring that
// replaced more than half of its elements (from 11 of 20, 51 of 100 and
// 501 of 1000) and an array cut down to one element are paired by
// position.
const LCS_BUDGET_PER_ELEMENT = 4
const LCS_BUDGET_BASE = 256
// Largest gap, in before x after elements, paired by similarity. Larger
// gaps are paired by position.
const GAP_PAIRING_LIMIT = 256
// Longest string `lookupKey` leaves as is, below the 16383 characters V8
// hashes in full.
const LONG_KEY_LENGTH = 8192
// Work pairing a gap by similarity may spend: a flat allowance plus this
// many units per value in the gap's elements, before and after, which
// the projections have copied anyway. `pairWeight` charges a unit per
// value it visits or compares, per key of every after-side object it
// reads and per element of every pair of arrays it aligns. So an edited
// object whose keys hold primitives is paired next to up to 255 removed
// ones of its size however many keys they have, while large elements each
// compared with several others (two edited objects next to a removed one,
// an edited array of primitives next to two removed ones) are paired by
// position once they hold a few dozen to about a thousand values each,
// depending on their shape, and so is an edited array of thousands of
// primitives with a few dozen changes spread through it next to one
// removed array. E.g. two edited objects next to a removed one are paired
// by position from 515 keys each holding primitives, or from 14 keys each
// of which 12 hold arrays of 5 distinct numbers, and so are 13 objects of 4
// primitive fields replaced in one place by 12 others. Values and
// keys are counted as JSON has them: a key holding `undefined` is neither
// counted, nor charged, nor read (see `definedKeys`), so a state and its
// JSON copy are paired alike. The only work not charged is counting the
// values and listing each object's keys, once per pairing. So pairing a
// gap whose elements hold V values (keys holding `undefined` included)
// takes time linear in V, and memory linear in V for the keys it listed,
// until it returns.
const PAIRING_BUDGET_PER_VALUE = 2
const PAIRING_BUDGET_BASE = 1024

function diffArrays (
  bArr: unknown[],
  aArr: unknown[],
  segments: string[],
  out: JournalPatch[],
  decide: boolean
): void {
  const listed: Alignment = { keys: null }
  // `jsonEqual` tests `b === a` too: doing it here saves the call for equal
  // primitives, without which aligning two equal arrays of them took up to
  // 30% longer.
  const [start, suffix, matches] = alignArrays(
    bArr, aArr, (b, a) => b === a || jsonEqual(b, a, listed),
    LCS_BUDGET_PER_ELEMENT, LCS_BUDGET_BASE, true
  )
  // Before indices to remove, ascending, and `[afterIndex, beforeIndex]`
  // pairs for every after element that needs an operation, ascending, with
  // `beforeIndex` -1 for an `add`.
  const removes: number[] = []
  const steps: number[] = []
  let i = start
  let j = start
  if (matches) {
    for (let p = matches.length - 2; p >= 0; p -= 2) {
      pairGap(bArr, i, matches[p], aArr, j, matches[p + 1], removes, steps)
      i = matches[p] + 1
      j = matches[p + 1] + 1
    }
  }
  pairGap(bArr, i, bArr.length - suffix, aArr, j, aArr.length - suffix, removes, steps)
  // An array that kept its length may have been edited in place, and the
  // alignment can match an edited element with an equal neighbour, turning
  // each edit into a remove and an add. So it is paired by position instead
  // when that gives a patch with fewer operations than the alignment's,
  // ties keeping the alignment: `decideInPlace` builds both and keeps the
  // shorter. Not inside either patch it builds (see `decide`): there an
  // array that kept its length keeps the alignment's patch, as one of
  // another length does. Nor for a ring, changed at both ends with every
  // match at one nonzero offset, whose last match is an object or array
  // (only that one is checked; the others may be primitives): the whole
  // array shifted, and pairing by position would diff each element with
  // another one (rewriting its id and nested fields, and marking its
  // redacted ones) where the alignment tracks it.
  // A shifted-looking stretch between unchanged ends is left to the rule:
  // in-place edits of repeated values often align that way.
  if (matches && matches.length > 0 && bArr.length === aArr.length && decide) {
    const offset = matches[0] - matches[1]
    const last = readElement(aArr, matches[1])
    let shifted = offset !== 0 && start === 0 && suffix === 0 &&
      typeof last === 'object' && last !== null
    for (let p = 2; shifted && p < matches.length; p += 2) {
      shifted = matches[p] - matches[p + 1] === offset
    }
    if (!shifted) {
      decideInPlace(bArr, aArr, segments, out, start, suffix, matches, removes, steps)
      return
    }
  }
  emitAlignmentPatch(aArr, segments, out, removes, steps, (_p, ai, bi) => {
    diffInto(readElement(bArr, bi), readElement(aArr, ai), [...segments, String(ai)], out, decide)
  })
}

// Diffs an array that kept its length (see `diffArrays`) with whichever of
// the alignment's patch and the positional one has fewer operations, the
// alignment on a tie. Both are counted as recorded, nested operations
// included, except for the elements the alignment diffs at their own
// index: those are diffed alike either way, so they are left out of both
// and diffed once the choice is made, into `out`, where the arrays in them
// are decided in turn. The rest of the alignment's patch is built first,
// then the positional one, stopping as soon as it is as long. Both are
// built with `decide` false, so arrays nested in the elements keep the
// alignment's patch even when pairing them by position would take fewer
// operations. Work: each element is diffed at most twice (once in each
// patch, or once at its own index), and as nothing inside the two patches
// is decided, a value nested in it is diffed no more often. So whatever
// the depth, a value at a given place in the state is passed to
// `diffInto` at most twice, and the rule's own bookkeeping is linear in
// the array's length.
function decideInPlace (
  bArr: unknown[],
  aArr: unknown[],
  segments: string[],
  out: JournalPatch[],
  start: number,
  suffix: number,
  matches: number[],
  removes: number[],
  steps: number[]
): void {
  // Indices the alignment diffs in place.
  const both = new Uint8Array(bArr.length)
  // The operations of the pairs the alignment diffs across indices, those
  // of the one at `steps[p]` from `cross[crossFrom[p / 2]]` on.
  const cross: JournalPatch[] = []
  const crossFrom = new Int32Array(steps.length / 2 + 1)
  let aligned = removes.length
  for (let p = 0; p < steps.length; p += 2) {
    crossFrom[p / 2] = cross.length
    const ai = steps[p]
    const bi = steps[p + 1]
    if (ai === bi) {
      both[ai] = 1
    } else if (bi < 0) {
      aligned++
    } else {
      diffInto(
        readElement(bArr, bi), readElement(aArr, ai), [...segments, String(ai)], cross, false
      )
    }
  }
  crossFrom[steps.length / 2] = cross.length
  aligned += cross.length
  const end = bArr.length - suffix
  // The operations at index `k`, other than those `both` defers, from
  // `placed[placedFrom[k - start]]` on.
  const placed: JournalPatch[] = []
  const placedFrom = new Int32Array(end - start + 1)
  let k = start
  // `matches` descends, so `q` walks it backwards as `k` grows.
  for (let q = matches.length - 2; k < end && placed.length < aligned; k++) {
    placedFrom[k - start] = placed.length
    while (q >= 0 && matches[q] < k) q -= 2
    if ((q >= 0 && matches[q] === k && matches[q + 1] === k) || both[k]) continue
    diffInto(readElement(bArr, k), readElement(aArr, k), [...segments, String(k)], placed, false)
  }
  if (k === end && placed.length < aligned) {
    placedFrom[end - start] = placed.length
    for (k = start; k < end; k++) {
      if (both[k]) {
        diffInto(readElement(bArr, k), readElement(aArr, k), [...segments, String(k)], out, true)
      }
      for (let o = placedFrom[k - start]; o < placedFrom[k - start + 1]; o++) out.push(placed[o])
    }
    return
  }
  emitAlignmentPatch(aArr, segments, out, removes, steps, (p, ai, bi) => {
    if (ai === bi) {
      diffInto(readElement(bArr, bi), readElement(aArr, ai), [...segments, String(ai)], out, true)
    } else {
      for (let o = crossFrom[p / 2]; o < crossFrom[p / 2 + 1]; o++) out.push(cross[o])
    }
  })
}

// Emits an array's alignment patch in the order `defaultDiff` documents:
// every `remove` first, in descending before-index order, then `add`s and
// the operations of paired elements (`emitPaired`) in ascending
// after-index order. `removes` and `steps` are as `pairGap` builds them.
function emitAlignmentPatch (
  aArr: unknown[],
  segments: string[],
  out: JournalPatch[],
  removes: number[],
  steps: number[],
  emitPaired: (p: number, ai: number, bi: number) => void
): void {
  for (let p = removes.length - 1; p >= 0; p--) {
    out.push({ op: 'remove', path: segmentsToPointer([...segments, String(removes[p])]) })
  }
  for (let p = 0; p < steps.length; p += 2) {
    const ai = steps[p]
    const bi = steps[p + 1]
    if (bi < 0) {
      out.push({
        op: 'add',
        path: segmentsToPointer([...segments, String(ai)]),
        value: cloneValue(readElement(aArr, ai))
      })
    } else {
      emitPaired(p, ai, bi)
    }
  }
}

// Elements of `bArr` and `aArr` matched in order under `equal`: the
// lengths of their common prefix and suffix, and the index pairs of a
// longest common subsequence of what lies between (see `lcsPairs`), or
// null when that costs more than `perElement` units per element of it
// plus `base`. With `pure`, `equal` has no side effect, so the pair the
// prefix loop found unequal is not compared again, and past that cost the
// middle is matched by `uniqueMatches`, null only if that fails too.
// (`pairWeight`'s `equal` charges the pairing budget, which decides
// whether a gap is paired by similarity, and `uniqueMatches` reads every
// element uncharged.)
function alignArrays (
  bArr: unknown[],
  aArr: unknown[],
  equal: (b: unknown, a: unknown) => boolean,
  perElement: number,
  base: number,
  pure = false
): [number, number, number[] | null] {
  let start = 0
  let bEnd = bArr.length
  let aEnd = aArr.length
  while (
    start < bEnd && start < aEnd &&
    equal(readElement(bArr, start), readElement(aArr, start))
  ) start++
  // If the lengths are equal, the suffix loop can reach (start, start),
  // the pair the prefix loop already found unequal.
  const stop = pure && bArr.length === aArr.length ? start + 1 : start
  while (
    bEnd > stop && aEnd > stop &&
    equal(readElement(bArr, bEnd - 1), readElement(aArr, aEnd - 1))
  ) {
    bEnd--
    aEnd--
  }
  // A middle of one element on each side has no common subsequence: the
  // prefix loop already found the two unequal.
  const matches = start < bEnd && start < aEnd && (bEnd - start > 1 || aEnd - start > 1)
    ? lcsPairs(
      bArr, start, bEnd, aArr, start, aEnd,
      perElement * (bEnd + aEnd - 2 * start) + base,
      equal
    ) ?? (pure ? uniqueMatches(bArr, start, bEnd, aArr, start, aEnd, equal) : null)
    : []
  return [start, bArr.length - bEnd, matches]
}

// Index pairs of a longest common subsequence of `bArr[bLo..bHi)` and
// `aArr[aLo..aHi)` under `equal`, as a flat
// `[before, after, before, after, ...]` list in DESCENDING order. Myers'
// greedy algorithm: O((N + M) * D) for D removed plus added elements.
// Returns null once it has spent `budget`, at one unit per element
// comparison and per diagonal visited.
function lcsPairs (
  bArr: unknown[],
  bLo: number,
  bHi: number,
  aArr: unknown[],
  aLo: number,
  aHi: number,
  budget: number,
  equal: (b: unknown, a: unknown) => boolean
): number[] | null {
  const n = bHi - bLo
  const m = aHi - aLo
  const off = n + m + 1
  // v[off + k]: furthest x reached on diagonal k = x - y.
  const v = new Int32Array(2 * off + 1)
  // trace[d]: v on diagonals -d..d as it was before step d.
  const trace: Int32Array[] = []
  for (let d = 0; d <= n + m; d++) {
    trace.push(v.slice(off - d, off + d + 1))
    for (let k = -d; k <= d; k += 2) {
      // Visiting a diagonal is charged too, which also bounds the trace.
      if (--budget < 0) return null
      let x = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1])
        ? v[off + k + 1]
        : v[off + k - 1] + 1
      let y = x - k
      while (x < n && y < m) {
        if (--budget < 0) return null
        if (!equal(readElement(bArr, bLo + x), readElement(aArr, aLo + y))) break
        x++
        y++
      }
      v[off + k] = x
      if (x < n || y < m) continue
      const pairs: number[] = []
      for (; d > 0; d--) {
        const prev = trace[d]
        const kd = x - y + d
        const prevKd = kd === 0 || (kd !== 2 * d && prev[kd - 1] < prev[kd + 1])
          ? kd + 1
          : kd - 1
        const prevX = prev[prevKd]
        const snakeStart = prevKd > kd ? prevX : prevX + 1
        while (x > snakeStart) {
          x--
          y--
          pairs.push(bLo + x, aLo + y)
        }
        x = prevX
        y = prevX - (prevKd - d)
      }
      while (x > 0) {
        x--
        y--
        pairs.push(bLo + x, aLo + y)
      }
      return pairs
    }
  }
  return null
}

// Index pairs, listed as `lcsPairs` lists them, of elements that occur once
// in `bArr[bLo..bHi)` and once in `aArr[aLo..aHi)`: as many as are in the
// same order on both sides. Run once the LCS gave up, it tracks what a log
// kept when it dropped a batch of entries. Objects and arrays are looked up
// by their JSON, other elements by their value, and `equal` confirms each
// match (JSON writes `NaN` as `null`, and `lookupKey` hashes long keys).
// Equal objects whose keys are in another order are missed, and left to
// `pairGap`.
// Returns null, so that the middle is paired by position, when the matches
// are less than half of the shorter side: most elements were replaced or
// reordered, and diffing each with the one in its place is often shorter
// than removing and adding them. Also when a side has a single element, as
// pairing by position rewrites no more than that one, and when an element
// cannot be written as JSON or compared (it holds a BigInt, a cycle or a
// getter that throws), so that a diff that need not read it does not throw.
// Work: it writes each object or array as JSON once, compares each match
// once, and finds the longest run in order in O(log n) steps per match.
function uniqueMatches (
  bArr: unknown[],
  bLo: number,
  bHi: number,
  aArr: unknown[],
  aLo: number,
  aHi: number,
  equal: (b: unknown, a: unknown) => boolean
): number[] | null {
  const n = bHi - bLo
  const shorter = Math.min(n, aHi - aLo)
  if (shorter < 2) return null
  // partner[i]: index in `aArr` of the element with the key of
  // `bArr[bLo + i]`, -1 if there is none, -2 if a side repeats it or the
  // two are not equal. Later repeats in `bArr` stay -1.
  const partner = new Int32Array(n).fill(-1)
  try {
    const first = new Map<unknown, number>()
    for (let i = 0; i < n; i++) {
      const key = lookupKey(readElement(bArr, bLo + i))
      const seen = first.get(key)
      if (seen === undefined) first.set(key, i)
      else partner[seen] = -2
    }
    for (let j = aLo; j < aHi; j++) {
      const i = first.get(lookupKey(readElement(aArr, j)))
      if (i !== undefined) partner[i] = partner[i] === -1 ? j : -2
    }
    for (let i = 0; i < n; i++) {
      const j = partner[i]
      if (j >= 0 && !equal(readElement(bArr, bLo + i), readElement(aArr, j))) partner[i] = -2
    }
  } catch {
    return null
  }
  // Longest increasing subsequence of `partner`. ends[l]: the `i` ending
  // the one of length l + 1 whose last partner is lowest; prev[i]: the one
  // before `i` in the longest that `i` ends, or -1.
  const ends: number[] = []
  const prev = new Int32Array(n)
  for (let i = 0; i < n; i++) {
    const j = partner[i]
    if (j < 0) continue
    let lo = 0
    let hi = ends.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if (partner[ends[mid]] < j) lo = mid + 1
      else hi = mid
    }
    prev[i] = lo > 0 ? ends[lo - 1] : -1
    ends[lo] = i
  }
  if (2 * ends.length < shorter) return null
  const pairs: number[] = []
  for (let i = ends[ends.length - 1]; i >= 0; i = prev[i]) pairs.push(bLo + i, partner[i])
  return pairs
}

// The key `uniqueMatches` looks an element up by. V8 hashes a string of
// more than 16383 characters by its length alone, so a `Map` of many long
// keys of one length compares each with all the others: 2000 entries of
// 20 kB took over 30 s. So long keys are replaced by their length and an
// FNV-1a hash. Two that share it are missed, as elements that repeat are.
function lookupKey (v: unknown): unknown {
  const key = typeof v === 'object' && v !== null ? JSON.stringify(v) : v
  if (typeof key !== 'string' || key.length <= LONG_KEY_LENGTH) return key
  let hash = 0x811c9dc5
  for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 0x01000193)
  return `${key.length}:${hash}`
}

// Pair the before elements `bArr[bLo..bHi)` with the after elements
// `aArr[aLo..aHi)` that lie between two matches. Paired elements are
// diffed field by field, so a changed element keeps its nested operations
// (and its redaction sites their counterpart); the others are removed or
// added. A gap with as many elements on each side holds elements replaced
// in place, which pair by position. In any other gap the order-preserving
// pairing with the most fields in common wins, so e.g. dropping the oldest
// message while editing the next one pairs the edited message with its
// old version, while dropping it and replacing the next one with an
// unrelated message removes both. Gaps too large or too costly for that
// search pair by position.
function pairGap (
  bArr: unknown[],
  bLo: number,
  bHi: number,
  aArr: unknown[],
  aLo: number,
  aHi: number,
  removes: number[],
  steps: number[]
): void {
  const gb = bHi - bLo
  const ga = aHi - aLo
  // Only removed or only added elements, or none (as between two adjacent
  // LCS matches, e.g. throughout an array that shifted): nothing to pair.
  if (gb === 0 || ga === 0) {
    for (let r = 0; r < gb; r++) removes.push(bLo + r)
    for (let c = 0; c < ga; c++) steps.push(aLo + c, -1)
    return
  }
  const pairedWith = new Int32Array(ga).fill(-1)
  if (
    gb === ga || gb * ga > GAP_PAIRING_LIMIT ||
    !pairBySimilarity(bArr, bLo, gb, aArr, aLo, ga, pairedWith)
  ) {
    for (let c = 0; c < gb && c < ga; c++) pairedWith[c] = bLo + c
  }
  const paired = new Uint8Array(gb)
  for (let c = 0; c < ga; c++) {
    if (pairedWith[c] >= 0) paired[pairedWith[c] - bLo] = 1
  }
  for (let r = 0; r < gb; r++) {
    if (!paired[r]) removes.push(bLo + r)
  }
  for (let c = 0; c < ga; c++) steps.push(aLo + c, pairedWith[c])
}

// Set `pairedWith` (see `pairGap`) to the order-preserving pairing of
// highest total `pairWeight`. Returns false, leaving it untouched, once
// computing the weights exceeds the pairing budget.
function pairBySimilarity (
  bArr: unknown[],
  bLo: number,
  gb: number,
  aArr: unknown[],
  aLo: number,
  ga: number,
  pairedWith: Int32Array
): boolean {
  const work: Budget = { left: PAIRING_BUDGET_BASE, keys: new Map() }
  for (let c = 0; c < ga; c++) {
    work.left += PAIRING_BUDGET_PER_VALUE * countValues(readElement(aArr, aLo + c))
  }
  for (let r = 0; r < gb; r++) {
    work.left += PAIRING_BUDGET_PER_VALUE * countValues(readElement(bArr, bLo + r))
  }
  // best[r * cols + c]: highest total weight pairing bArr[bLo + r..] with
  // aArr[aLo + c..]. Weight-0 pairs, which must not be paired, cannot
  // raise it (best never grows with r or c); the walk skips them.
  const cols = ga + 1
  const weight = new Int32Array(gb * ga)
  const best = new Int32Array((gb + 1) * cols)
  for (let r = gb - 1; r >= 0; r--) {
    for (let c = ga - 1; c >= 0; c--) {
      const w = pairWeight(readElement(bArr, bLo + r), readElement(aArr, aLo + c), work)
      if (work.left < 0) return false
      weight[r * ga + c] = w
      best[r * cols + c] = Math.max(
        w + best[(r + 1) * cols + c + 1],
        best[(r + 1) * cols + c],
        best[r * cols + c + 1]
      )
    }
  }
  for (let r = 0, c = 0; r < gb && c < ga;) {
    const here = best[r * cols + c]
    const w = weight[r * ga + c]
    if (w > 0 && here === w + best[(r + 1) * cols + c + 1]) {
      pairedWith[c++] = bLo + r++
    } else if (here === best[(r + 1) * cols + c]) {
      r++
    } else {
      c++
    }
  }
  return true
}

// Weight of pairing two unequal elements, or 0 when they look like
// different elements: 1 plus the number of entries they have in common,
// so the most similar pairing wins and, between equally similar ones, the
// one pairing more elements. Two objects need more than half their keys
// to hold equal values or alike ones (two objects, or two arrays, that
// would be paired), so a message whose nested array shifted is still its
// old version, while two messages that only share e.g. their author, type
// and redacted text are not. Two arrays need at least half their elements
// matched in order (aligned as `diffArrays` aligns them, but giving up
// sooner), as a list that gained or lost an item keeps half of them. Any
// other two elements are paired: one `replace` beats a `remove` plus an
// `add`. The cost is charged to `work` (see `PAIRING_BUDGET_PER_VALUE`);
// once that is spent the result is meaningless and the caller gives up.
function pairWeight (b: unknown, a: unknown, work: Budget): number {
  work.left--
  let n = 0
  if (Array.isArray(b) && Array.isArray(a)) {
    // Aligning may step over every element of both, comparing few.
    work.left -= b.length + a.length
    if (work.left < 0) return 0
    const [start, suffix, matches] = alignArrays(b, a, (x, y) => jsonEqualWithin(x, y, work), 1, 16)
    n = start + suffix + (matches ? matches.length / 2 : 0)
    return 2 * n >= Math.max(b.length, a.length) ? 1 + n : 0
  }
  if (!isPlainObject(b) || !isPlainObject(a)) return 1
  const bObj = b as Record<string, unknown>
  const aObj = a as Record<string, unknown>
  // `definedKeys` leaves out the keys holding `undefined`, which count as
  // absent, as in `diffInto`: such a key is neither in the size nor an
  // entry the two have in common (where only `a`'s holds it,
  // `deepEqualJSONType` tells them apart). Nor is it charged, on either
  // side (see `PAIRING_BUDGET_PER_VALUE`): charged, it made large elements
  // next to a removed one pair by position where the state's JSON copy
  // pairs them.
  const bKeys = definedKeys(bObj, work)
  const aKeys = definedKeys(aObj, work)
  work.left -= aKeys.length
  for (const k of bKeys) {
    if (--work.left < 0) return 0
    if (!has(aObj, k)) continue
    const bv = bObj[k]
    const av = aObj[k]
    const nested = Array.isArray(bv) ? Array.isArray(av) : isPlainObject(bv) && isPlainObject(av)
    // Otherwise not two containers of one kind: `deepEqualJSONType` is quick.
    if (nested ? pairWeight(bv, av, work) > 0 : deepEqualJSONType(bv, av)) n++
  }
  const size = Math.max(bKeys.length, aKeys.length)
  return 2 * n > size || size === 0 ? 1 + n : 0
}

// Number of values in `v` as JSON has them: itself, plus those in its
// elements or properties, but not those under a key holding `undefined`,
// which `JSON.stringify` drops (an element holding it is one, a `null`).
function countValues (v: unknown): number {
  let n = 1
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      const x = v[i]
      // Primitives are counted inline: a call per number of a large array
      // would otherwise be most of the cost.
      n += x !== null && typeof x === 'object' ? countValues(x) : 1
    }
  } else if (isPlainObject(v)) {
    const obj = v as Record<string, unknown>
    for (const k of Object.keys(obj)) {
      const x = obj[k]
      if (x === undefined) continue
      n += x !== null && typeof x === 'object' ? countValues(x) : 1
    }
  }
  return n
}

// ---------------------------------------------------------------------------
// Apply
// Functions used for applying JSON patches.
// `defaultApplyPatch` is the exported function that
// applies an array of patches (can be overridden in the
// config) and `applyOne` is a helper function that applies
// a single patch.
// ---------------------------------------------------------------------------

// Apply a sequence of patches to a value, returning a new value. Does not
// mutate the input. Rejects unknown op kinds.
export function defaultApplyPatch (state: unknown, patches: JournalPatch[]): unknown {
  let current: unknown = cloneValue(state)
  for (const p of patches) {
    current = applyOne(current, p)
  }
  return current
}

function applyOne (root: unknown, patch: JournalPatch): unknown {
  const segments = pointerToSegments(patch.path)
  // Reject unknown ops up front. The strict-subset producer only emits
  // add/remove/replace, but external patches fed into the public
  // `defaultApplyPatch` could contain anything; without this guard the
  // root-path branch below would silently treat e.g. `{ op: 'frob', ... }`
  // as a whole-root replace.
  if (patch.op !== 'add' && patch.op !== 'replace' && patch.op !== 'remove') {
    throw new Error(
      `Unsupported patch op '${(patch as { op: string }).op}' at '${patch.path}'`
    )
  }
  if (patch.op === 'add' || patch.op === 'replace') {
    // The strict-subset type guarantees `value`, but a malformed patch from
    // an external producer might omit it. Validate at runtime so we reject
    // instead of writing `undefined`.
    if (!('value' in (patch as object))) {
      throw new Error(
        `Patch '${patch.op}' at '${patch.path}' is missing required 'value'`
      )
    }
  }
  if (segments.length === 0) {
    // Whole-root operation. RFC 6902 does not define `remove` at root.
    if (patch.op === 'remove') {
      throw new Error("Whole-root 'remove' is not supported (use replace with null)")
    }
    return cloneValue((patch as { value: unknown }).value)
  }
  if (root === undefined || root === null || typeof root !== 'object') {
    throw new Error(
      `Cannot apply patch '${patch.op}' at '${patch.path}' to non-container root`
    )
  }
  // Walk to parent. The root was already cloned by `defaultApplyPatch`,
  // so it is safe to mutate the container chain in place. Every object
  // step uses `has` (own-property only), so attacker-controlled segments
  // like `__proto__` / `constructor` cannot traverse into
  // `Object.prototype` — those names are inherited, not own, on plain
  // objects and the walk throws before reaching them.
  let parent: Record<string, unknown> | unknown[] = root as
    | Record<string, unknown>
    | unknown[]
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]
    if (Array.isArray(parent)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= parent.length) {
        throw new Error(
          `Cannot apply patch '${patch.op}' at '${patch.path}': intermediate '${seg}' is not a container`
        )
      }
      const next = parent[idx]
      if (next === undefined || next === null || typeof next !== 'object') {
        throw new Error(
          `Cannot apply patch '${patch.op}' at '${patch.path}': intermediate '${seg}' is not a container`
        )
      }
      parent = next as Record<string, unknown> | unknown[]
    } else {
      if (!has(parent as Record<string, unknown>, seg)) {
        throw new Error(
          `Cannot apply patch '${patch.op}' at '${patch.path}': intermediate '${seg}' is not a container`
        )
      }
      const next = (parent as Record<string, unknown>)[seg]
      if (next === undefined || next === null || typeof next !== 'object') {
        throw new Error(
          `Cannot apply patch '${patch.op}' at '${patch.path}': intermediate '${seg}' is not a container`
        )
      }
      parent = next as Record<string, unknown> | unknown[]
    }
  }
  const last = segments[segments.length - 1]
  if (Array.isArray(parent)) {
    // RFC 6901 §4 end-of-array token: `-` means "position after the last
    // element". Only meaningful for `add`; for `replace`/`remove` it is
    // ill-defined and must be rejected.
    const isDash = last === '-'
    const idx = isDash ? parent.length : Number(last)
    if (!isDash && (!Number.isInteger(idx) || idx < 0)) {
      throw new Error(`Invalid array index '${last}' in patch '${patch.path}'`)
    }
    if (patch.op === 'add') {
      // RFC 6902 §4.1: for arrays the index must reference a position
      // within the array, OR equal its length (append). `splice` would
      // otherwise silently clamp out-of-bounds indices to `length`,
      // turning malformed patches like `/999` into a valid append.
      if (!isDash && idx > parent.length) {
        throw new Error(
          `Cannot 'add' at '${patch.path}': array index out of bounds`
        )
      }
      parent.splice(idx, 0, cloneValue((patch as { value: unknown }).value))
    } else if (patch.op === 'replace') {
      if (isDash) {
        throw new Error("'-' is not a valid array index for 'replace'")
      }
      if (idx >= parent.length) {
        throw new Error(
          `Cannot 'replace' at '${patch.path}': array index out of bounds`
        )
      }
      parent[idx] = cloneValue((patch as { value: unknown }).value)
    } else if (patch.op === 'remove') {
      if (isDash) {
        throw new Error("'-' is not a valid array index for 'remove'")
      }
      if (idx >= parent.length) {
        throw new Error(
          `Cannot 'remove' at '${patch.path}': array index out of bounds`
        )
      }
      parent.splice(idx, 1)
    } else {
      throw new Error(`Unsupported patch op: ${(patch as { op: string }).op}`)
    }
  } else {
    const obj = parent as Record<string, unknown>
    if (patch.op === 'add') {
      safeDefine(obj, last, cloneValue((patch as { value: unknown }).value))
    } else if (patch.op === 'replace') {
      // RFC 6902 §4.3: replace requires the target location to already
      // exist. Use `has` so inherited properties (e.g. via
      // Object.prototype) do NOT count as "existing".
      if (!has(obj, last)) {
        throw new Error(
          `Cannot 'replace' at '${patch.path}': target key does not exist`
        )
      }
      safeDefine(obj, last, cloneValue((patch as { value: unknown }).value))
    } else if (patch.op === 'remove') {
      if (!has(obj, last)) {
        throw new Error(
          `Cannot 'remove' at '${patch.path}': target key does not exist`
        )
      }
      delete obj[last]
    } else {
      throw new Error(`Unsupported patch op: ${(patch as { op: string }).op}`)
    }
  }
  return root
}

// ---------------------------------------------------------------------------
// Redactions
// ---------------------------------------------------------------------------

// Deep-clone `state` and apply each redaction. Redactors are invoked on
// the cloned value with a disposable copy of the resolved path, so user
// code can neither mutate the live state object nor corrupt the site
// bookkeeping derived from the internal path. A throwing redactor logs and
// substitutes `REDACTION_ERROR_SENTINEL` so a single bad redactor cannot
// blank out unrelated parts of the state; a redactor returning a
// non-JSON-safe value logs and substitutes
// `REDACTION_NON_JSON_SAFE_SENTINEL` (deeply, preserving the JSON-safe
// structure around an unsafe leaf) so projections, snapshots and markers
// all stay persistable.
export const REDACTION_ERROR_SENTINEL = '[REDACTION_ERROR]'

// Substitute for redactor results that cannot survive JSON persistence
// unchanged. The journal is serialized by whatever layer snapshots
// `state.contracts[contractID]._journal`, and `JSON.stringify` drops
// `undefined` members, renders `NaN` / `Infinity` as `null`, and throws on
// `BigInt` and cycles — so a marker or snapshot carrying such a value would
// corrupt `chelonia/journal/reconstruct` after a reload (a `replace` that
// lost its `value` member is rejected by `defaultApplyPatch`). The bar is a
// lossless JSON round-trip, not merely a successful `JSON.stringify`: a
// `Date` serializes fine yet comes back as a string, so it is rejected too.
export const REDACTION_NON_JSON_SAFE_SENTINEL = '[REDACTION_NON_JSON_SAFE]'

// True when `v` survives a JSON round-trip without changing shape: `null`,
// strings, booleans, finite numbers, and arrays / plain objects whose
// elements / own values are themselves JSON-safe. Cycles are rejected
// (`JSON.stringify` throws on them), as are `undefined`, `BigInt`, symbols,
// functions and non-plain containers (Dates, Maps, class instances — the
// journal's "plain JSON state" contract passes those through by reference,
// which persists lossily at best). Holes in a sparse array are rejected too:
// `JSON.stringify` writes `null` in their place, so the array would come
// back a different shape. So is an array carrying own enumerable non-index
// keys, which `JSON.stringify` drops outright. The `seen` set tracks only
// the current ancestor chain, so shared (DAG-shaped) references remain
// allowed exactly as they are for `JSON.stringify`.
//
// Note the deliberate asymmetry with `readElement`, which reads a hole (or
// an `undefined` element) in *contract state* as `null`: state is data the
// journal must record faithfully, and `null` is its lossless JSON
// equivalent, whereas a hole in a *redactor result* is a bug in caller
// code that is better surfaced loudly through the sentinel than silently
// rewritten.
//
// This acceptance test and `normalizeToJSONSafe` below are deliberately
// separate traversals (this one allocates nothing on the common path), so
// they MUST classify every value identically. The agreement is asserted by
// the "JSON-safety acceptance and normalization agree" suite; extend both
// functions and that suite together.
function isJSONSafeValue (v: unknown, seen: Set<object>): boolean {
  if (v === null) return true
  const t = typeof v
  if (t === 'string' || t === 'boolean') return true
  if (t === 'number') return Number.isFinite(v as number)
  if (t !== 'object') return false
  if (seen.has(v as object)) return false
  if (Array.isArray(v)) {
    seen.add(v as object)
    const arr = v as unknown[]
    // An array carrying own enumerable keys that are not indices (e.g.
    // `const a = [1, 2]; a.extra = 'x'`) is rejected: `JSON.stringify`
    // serializes arrays index-by-index and silently drops those keys, so
    // the value would not round-trip. Comparing the own-key count with
    // the length catches that in O(1) extra allocations, and the
    // per-index `i in arr` check below still catches an array that is
    // both sparse and extra-keyed (where the two counts can coincide).
    // Symbol-keyed and non-enumerable properties are deliberately not
    // counted — `JSON.stringify` ignores them as well.
    let ok = Object.keys(arr).length === arr.length
    for (let i = 0; ok && i < arr.length; i++) {
      // `every` would skip holes, silently accepting a sparse array.
      if (!(i in arr) || !isJSONSafeValue(arr[i], seen)) {
        ok = false
      }
    }
    seen.delete(v as object)
    return ok
  }
  if (!isPlainObject(v)) return false
  seen.add(v)
  const ok = Object.keys(v).every(
    (k) => isJSONSafeValue((v as Record<string, unknown>)[k], seen)
  )
  seen.delete(v)
  return ok
}

// Deep-rewrite a redactor result into JSON-safe shape, substituting
// `REDACTION_NON_JSON_SAFE_SENTINEL` for every unsafe leaf (and for cyclic
// back-references). Only called after `isJSONSafeValue` rejected the value,
// so allocation here is the exceptional path. MUST stay in agreement with
// `isJSONSafeValue` on what counts as unsafe (see the note above it).
//
// One rejection class is repaired without a sentinel: an array's own
// enumerable non-index keys are simply dropped, because the array is
// rebuilt index-by-index — which is exactly what JSON persistence would
// have done to it, only now it happens once, visibly, and with a warning.
function normalizeToJSONSafe (v: unknown, seen: Set<object>): unknown {
  if (v === null) return v
  const t = typeof v
  if (t === 'string' || t === 'boolean') return v
  if (t === 'number') {
    return Number.isFinite(v as number) ? v : REDACTION_NON_JSON_SAFE_SENTINEL
  }
  if (t !== 'object') return REDACTION_NON_JSON_SAFE_SENTINEL
  if (seen.has(v as object)) return REDACTION_NON_JSON_SAFE_SENTINEL
  if (Array.isArray(v)) {
    seen.add(v as object)
    const arr = v as unknown[]
    const out: unknown[] = new Array(arr.length)
    for (let i = 0; i < arr.length; i++) {
      // `map` would preserve holes, so this loop is what actually repairs
      // a sparse array. Holes get the sentinel for the reason given above
      // `isJSONSafeValue`.
      out[i] = i in arr
        ? normalizeToJSONSafe(arr[i], seen)
        : REDACTION_NON_JSON_SAFE_SENTINEL
    }
    seen.delete(v as object)
    return out
  }
  if (!isPlainObject(v)) return REDACTION_NON_JSON_SAFE_SENTINEL
  seen.add(v)
  const out: Record<string, unknown> = Object.create(Object.getPrototypeOf(v))
  for (const k of Object.keys(v)) {
    safeDefine(out, k, normalizeToJSONSafe((v as Record<string, unknown>)[k], seen))
  }
  seen.delete(v)
  return out
}

// A breadcrumb for the warning above. Deliberately describes the *shape*
// only — the rejected value is precisely what the redactor was asked to
// keep out of the journal, so it must not appear in logs.
function describeNonJSONSafe (v: unknown): string {
  if (typeof v === 'number') return 'non-finite number'
  if (typeof v === 'object' && v !== null) {
    if (Array.isArray(v)) {
      // A hole and a stowaway non-index key are both different failures
      // than an unsafe element, and naming them saves the reader from
      // hunting for a value that looks fine.
      const keyCount = Object.keys(v).length
      if (keyCount < v.length) return 'sparse array (holes are not JSON values)'
      if (keyCount > v.length) {
        return 'array with non-index properties (dropped by JSON)'
      }
      return 'array containing a non-JSON-safe value'
    }
    if (isPlainObject(v)) return 'object containing a non-JSON-safe or cyclic value'
    return `non-plain object (${(v as object).constructor?.name ?? 'unknown'})`
  }
  return typeof v
}

// Mutable per-`applyRedactions` state, threaded through the traversal so a
// projection over a large state neither allocates nor logs per redacted
// leaf. It carries the optional `sites` out-parameter as well, which keeps
// the traversal's parameter list from growing.
type RedactionPass = {
  // Ancestor-chain scratch set reused by every `isJSONSafeValue` /
  // `normalizeToJSONSafe` call in this pass instead of allocating one per
  // redacted leaf. Both functions add and delete symmetrically on every
  // normal return path, so the set is empty on entry and on exit; a throw
  // (a getter on a redactor result, say) aborts the whole pass, so a
  // half-populated set is discarded rather than reused.
  seen: Set<object>;
  sites?: RedactionSiteMap;
  // Warnings are aggregated and emitted once per pass by
  // `flushRedactionPassWarnings`: a redaction set that misbehaves usually
  // misbehaves at every matched leaf, and two projections per event turned
  // that into a log flood proportional to the size of the state.
  threwCount: number;
  threwFirstPath?: string;
  threwFirstError?: unknown;
  unsafeCount: number;
  unsafeFirstPath?: string;
  unsafeFirstShape?: string;
}

const pluralLeaves = (n: number): string => `${n} more ${n === 1 ? 'leaf' : 'leaves'}`

// Report what went wrong across a whole projection: the count, plus the
// first offending path (and, for a throwing redactor, the first error) so
// the failure is still diagnosable. Never names a redacted value — the
// whole point of a redactor is to keep those out of logs.
function flushRedactionPassWarnings (pass: RedactionPass): void {
  if (pass.threwCount > 0) {
    const more = pass.threwCount > 1
      ? ` (and ${pluralLeaves(pass.threwCount - 1)} in this projection)`
      : ''
    console.warn(
      `[chelonia][journal] redactor threw for path '${pass.threwFirstPath}'${more}:`,
      pass.threwFirstError
    )
  }
  if (pass.unsafeCount > 0) {
    const more = pass.unsafeCount > 1
      ? ` (and ${pluralLeaves(pass.unsafeCount - 1)} in this projection)`
      : ''
    console.warn(
      `[chelonia][journal] redactor for path '${pass.unsafeFirstPath}' returned a ` +
      `non-JSON-safe value (${pass.unsafeFirstShape}); ` +
      `normalizing it to a JSON-safe equivalent${more}`
    )
  }
}

export function applyRedactions<T> (
  state: T,
  redactions: JournalRedaction[] | undefined,
  contractName: string,
  // Optional out-parameter. When supplied, every redacted leaf that was
  // actually written is recorded as `JSON-Pointer -> { original,
  // replacement }` so callers can tell whether the *underlying* value
  // changed even when its redacted projection is a constant. Passing a map
  // is the only way to obtain this: the returned state deliberately keeps
  // no trace of the original values.
  //
  // The recorded `original`s are live references into `state`, not copies.
  // Treat the map as read-only, and consume it before `state` can change
  // (see the aliasing note below).
  sites?: RedactionSiteMap
): T {
  const cloned = cloneValue(state)
  if (!redactions || redactions.length === 0) return cloned
  // Read-only view used to resolve pre-redaction originals. Aliasing the
  // input rather than cloning it a second time is safe on two counts:
  // `walkAndRedact` writes exclusively into `cloned`, and every recorded
  // `original` is consumed synchronously by the caller (see `recordEvent`)
  // before control returns to the event loop. Cloning bought no temporal
  // isolation anyway (the copy was taken at the same instant as the reads)
  // while costing a second full-state deep clone per projection, i.e. four
  // per journaled event instead of two.
  const source: unknown = sites ? state : undefined
  const pass: RedactionPass = {
    seen: new Set(),
    sites,
    threwCount: 0,
    unsafeCount: 0
  }
  try {
    for (const r of redactions) {
      const segments = parseDottedPath(r.path)
      if (segments.length === 0) continue
      walkAndRedact(cloned, source, segments, 0, r.redact, [], contractName, pass)
    }
  } finally {
    // In a `finally` because the pass can still be abandoned mid-way (a
    // malformed `path` rejected by `parseDottedPath`, a throwing getter in
    // the state or in a redactor result): whatever went wrong before that
    // point is diagnostic detail the caller still needs.
    flushRedactionPassWarnings(pass)
  }
  return cloned
}

// Record a redacted leaf. When two directives match the same leaf the
// second redactor sees the first one's output, so we keep the *first*
// `original` (the true pre-redaction value, which is what change detection
// must compare) and the *last* `replacement` (what actually ends up in the
// journal).
function recordSite (
  sites: RedactionSiteMap,
  fullPath: string[],
  original: unknown,
  replacement: unknown
): void {
  const pointer = segmentsToPointer(fullPath)
  const existing = sites.get(pointer)
  if (existing) {
    existing.replacement = replacement
  } else {
    sites.set(pointer, { original, replacement })
  }
}

function walkAndRedact (
  parent: unknown,
  source: unknown,
  segments: string[],
  i: number,
  redact: JournalRedaction['redact'],
  resolved: string[],
  contractName: string,
  pass: RedactionPass
): void {
  if (parent === null || typeof parent !== 'object') return
  const seg = segments[i]
  const isLast = i === segments.length - 1

  // Only consider own properties when matching a literal segment, and only
  // own enumerable keys for the `*` glob — never traverse the prototype.
  const keys: string[] = seg === '*'
    ? (Array.isArray(parent)
        ? parent.map((_, idx) => String(idx))
        : Object.keys(parent as Record<string, unknown>))
    : (has(parent as Record<string, unknown>, seg) ? [seg] : [])

  for (const k of keys) {
    const fullPath = [...resolved, k]
    if (isLast) {
      const container = parent as Record<string, unknown>
      // Read as JSON has it, like the diff (see `readElement`): a key
      // holding `undefined` is absent, so there is nothing to redact (the
      // projection keeps the `undefined`, which the diff reads as absent),
      // and an element holding it is `null`. Otherwise the next event,
      // which sees the state through a JSON round trip, would project a
      // different value and record a change that never happened.
      const isArr = Array.isArray(container)
      if (!isArr && container[k] === undefined) continue
      const value = isArr ? container[k] ?? null : container[k]
      const sourceValue = pass.sites ? resolveAtSegments(source, fullPath) : undefined
      // The same for the source: a key holding `undefined` counts as
      // missing (so `original` is `value`, as for a key an earlier
      // directive wrote), an element holding it as `null`.
      let original = value
      if (sourceValue?.found) {
        if (sourceValue.value !== undefined) original = sourceValue.value
        else if (isArr) original = null
      }
      let replacement: unknown
      try {
        // The path is handed over as a disposable copy: redactors are
        // contracted pure, but a mutating callback must not be able to
        // corrupt the site bookkeeping `recordSite` derives from
        // `fullPath` right below.
        replacement = redact(value, [...fullPath], contractName)
      } catch (e) {
        pass.threwCount++
        if (pass.threwFirstPath === undefined) {
          pass.threwFirstPath = fullPath.join('.')
          pass.threwFirstError = e
        }
        replacement = REDACTION_ERROR_SENTINEL
      }
      if (!isJSONSafeValue(replacement, pass.seen)) {
        pass.unsafeCount++
        if (pass.unsafeFirstPath === undefined) {
          pass.unsafeFirstPath = fullPath.join('.')
          pass.unsafeFirstShape = describeNonJSONSafe(replacement)
        }
        replacement = normalizeToJSONSafe(replacement, pass.seen)
      }
      // Write via `safeDefine` on objects: even though `cloneValue`
      // produced this container, defending against prototype-polluting
      // keys at the write site costs nothing and keeps the invariant
      // local. On arrays we validate the index and use bracket
      // assignment: a literal path segment matches any own key, and an
      // array's own non-index keys (`'arr.length'` resolves to one) have
      // no JSON Patch location, so they must not be written. A leaf that
      // was not written must not be recorded either, or `sites` would
      // report a redaction that never happened.
      let written = true
      if (isArr) {
        const idx = Number(k)
        written = Number.isInteger(idx) && idx >= 0 && idx < container.length
        if (written) container[idx] = replacement
      } else {
        safeDefine(container, k, replacement)
      }
      if (pass.sites && written) {
        recordSite(pass.sites, fullPath, original, replacement)
      }
    } else {
      walkAndRedact(
        (parent as Record<string, unknown>)[k],
        source,
        segments,
        i + 1,
        redact,
        fullPath,
        contractName,
        pass
      )
    }
  }
}

// A convenience redactor that maps a value to the last 8 characters of
// a blake2b-256 hash of its JSON serialization (base58btc-encoded, as
// produced by `blake32Hash` — not hex). Distinct inputs produce distinct
// outputs with high probability, so a change to the value stays visible.
//
// The last characters, not the first: `blake32Hash` encodes the multihash,
// whose first bytes (the hash's code and length) are the same for every
// input, so its first 7 characters are always `z2Drjgb` and the first 8
// took only about 18 values. The last 8 come from the digest alone and
// take 58^8 (about 1.3e14).
//
// Caveat: this is NOT suitable for adversarial inputs. The hash is unkeyed
// and 58^8 values single out one input among trillions, so anyone with the
// journal can confirm a guess with one hash: low-entropy values (booleans,
// small integers, short enum strings) by precomputation, and values from a
// list (emails, phone numbers, names, dates, contract IDs) by hashing the
// list. Equal values also give equal outputs in every journal. Use only for
// values nobody can guess, or substitute a constant sentinel (e.g.
// `'[REDACTED]'`).
export function shortHashRedactor (value: unknown): string {
  let serialized: string
  try {
    serialized = JSON.stringify(value) ?? 'undefined'
  } catch {
    // Cyclic or otherwise unserializable — fall back to a tag of the type.
    serialized = `[unserializable:${typeof value}]`
  }
  return blake32Hash(serialized).slice(-8)
}

// ---------------------------------------------------------------------------
// Redacted-change markers
// ---------------------------------------------------------------------------

// Resolve a path against a value, reporting whether the location exists.
// Own properties only, same as the applier's walk.
function resolveAtSegments (
  root: unknown,
  segments: string[]
): { found: boolean; value: unknown } {
  const notFound = { found: false, value: undefined }
  let current: unknown = root
  for (const seg of segments) {
    if (current === null || typeof current !== 'object') return notFound
    if (Array.isArray(current)) {
      const idx = Number(seg)
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return notFound
      current = readJSONIndex(current, idx)
    } else {
      if (!has(current as Record<string, unknown>, seg)) return notFound
      current = (current as Record<string, unknown>)[seg]
    }
  }
  return { found: true, value: current }
}

// Same, for callers that only hold a JSON Pointer (site-map keys).
function resolveAtPointer (
  root: unknown,
  pointer: string
): { found: boolean; value: unknown } {
  return resolveAtSegments(root, pointerToSegments(pointer))
}

// Index the patch once so the per-site coverage test is O(pointer depth)
// instead of a full scan.
//
// Coverage means "the hidden change is already fully visible": the exact
// location is targeted by some operation, or an ancestor was
// added/replaced wholesale (a wholesale ancestor write cannot hide a
// per-leaf change, because any leaf change would have to flow through it).
// A *descendant* operation does NOT count: with a container-returning
// redactor a visible change inside the site tells the reader nothing
// about the hidden parts, so a marker is still warranted. Nor does a
// `remove` in an array of `origins`: its index counts in the
// before-array, while site pointers count in the after-array, where that
// index may hold a survivor that shifted into it, an added element or
// nothing. (In an array changed only at the tail, which `origins` leaves
// out, a removed index holds an added element, covered by its `add`, or
// nothing.) Note the root pointer `''` counts as an ancestor of
// everything, so a whole-state replace suppresses every marker.
type CoverageIndex = { paths: Set<string>; wholeRoot: boolean }

function buildCoverageIndex (
  patch: JournalPatch[],
  origins: ReadonlyMap<string, Int32Array>
): CoverageIndex {
  const paths = new Set<string>()
  let wholeRoot = false
  for (const p of patch) {
    const path = (p as { path?: unknown })?.path
    if (typeof path !== 'string') continue
    if (p.op === 'remove' && origins.has(path.slice(0, path.lastIndexOf('/')))) continue
    if (path === '') {
      wholeRoot = true
      continue
    }
    paths.add(path)
  }
  return { paths, wholeRoot }
}

function coveredByPatch (idx: CoverageIndex, pointer: string): boolean {
  if (idx.wholeRoot) return true
  if (idx.paths.has(pointer)) return true
  // Any ancestor of `pointer` replaced wholesale.
  for (let i = pointer.lastIndexOf('/'); i > 0; i = pointer.lastIndexOf('/', i - 1)) {
    if (idx.paths.has(pointer.slice(0, i))) return true
  }
  return false
}

// An array's after-length and the indices of its `remove`s and `add`s, in
// patch order.
type ArrayEdits = { length: number; removed: number[]; added: number[] }

// Whether every remove and add of an array is at its tail. `removed` is
// descending and `added` ascending, so checking their ends suffices.
function onlyAtTail ({ length, removed, added }: ArrayEdits): boolean {
  const kept = length - added.length
  const r = removed.length
  const a = added.length
  return (r === 0 || (removed[0] === kept + r - 1 && removed[r - 1] === kept)) &&
    (a === 0 || (added[0] === kept && added[a - 1] === length - 1))
}

// Where each element of every array the patch reshaped came from, keyed by
// the array's pointer: for each after-index, the before-index of the same
// element, or -1 if the patch added it. Built from the array's `remove`s
// and `add`s, in the order `defaultDiff` emits them: every remove first,
// descending, then adds ascending, and operations inside an element after
// the removes, at its after-array index (keys are compared with
// after-site pointers). Arrays whose `add`s and `remove`s break that
// order, e.g. from a custom `diff`, are left out and so treated
// positionally; nested operations that break it can give wrong or missing
// markers. Arrays changed only at the tail are left out too, as every
// survivor keeps its index.
function collectArrayOrigins (
  patch: JournalPatch[],
  redactedAfter: unknown
): Map<string, Int32Array> {
  // `null`: not an array in the after-state, an index that is not
  // canonical (e.g. `-` or `01`), or out of order.
  const edits = new Map<string, ArrayEdits | null>()
  for (const p of patch) {
    const path = (p as { path?: unknown })?.path
    if (typeof path !== 'string' || path[0] !== '/') continue
    if (p.op !== 'add' && p.op !== 'remove') continue
    const slash = path.lastIndexOf('/')
    const parent = path.slice(0, slash)
    if (!edits.has(parent)) {
      const container = resolveAtPointer(redactedAfter, parent).value
      edits.set(
        parent,
        Array.isArray(container) ? { length: container.length, removed: [], added: [] } : null
      )
    }
    const e = edits.get(parent)
    if (!e) continue
    const segment = path.slice(slash + 1)
    const i = Number(segment)
    const { removed, added } = e
    if (!/^(0|[1-9]\d*)$/.test(segment)) {
      edits.set(parent, null)
    } else if (p.op === 'add') {
      if (added.length > 0 && added[added.length - 1] >= i) edits.set(parent, null)
      else added.push(i)
    } else if (added.length > 0 || (removed.length > 0 && removed[removed.length - 1] <= i)) {
      edits.set(parent, null)
    } else {
      removed.push(i)
    }
  }
  const origins = new Map<string, Int32Array>()
  for (const [parent, e] of edits) {
    if (!e || onlyAtTail(e)) continue
    const { length, removed, added } = e
    const origin = new Int32Array(length)
    for (let j = 0, i = 0, r = removed.length - 1, a = 0; j < length; j++) {
      if (added[a] === j) {
        origin[j] = -1
        a++
        continue
      }
      for (; r >= 0 && removed[r] === i; r--) i++
      origin[j] = i++
    }
    origins.set(parent, origin)
  }
  return origins
}

// The pointer an after-site had before the patch, or null when the patch
// added the element it lies in (or its index is past the after-array).
// Every prefix of `pointer` is looked up as is, since the keys of
// `origins` are array pointers in after-coordinates. O(depth × pointer
// length), as each prefix is sliced and hashed.
function beforePointer (pointer: string, origins: Map<string, Int32Array>): string | null {
  if (origins.size === 0) return pointer
  let result = ''
  let copied = 0
  let start = 0
  while (start < pointer.length) {
    let end = pointer.indexOf('/', start + 1)
    if (end < 0) end = pointer.length
    const origin = origins.get(pointer.slice(0, start))
    if (origin) {
      const i = origin[Number(pointer.slice(start + 1, end))]
      if (!(i >= 0)) return null
      result += pointer.slice(copied, start + 1) + String(i)
      copied = end
    }
    start = end
  }
  return result + pointer.slice(copied)
}

// This helper function returns true when there's a change
// that's 'hidden' as the result of having applied a redaction.
// The goal is to report a change that's occurred even if
// naively diffing the journal won't show it due to the
// redaction being applied. This is useful for debugging
// purposes.
// For example, an identity contract could have an `email`
// field to which a redaction is applied for privacy. We
// still want the journal to show that an action `changeEmail`
// changed the email value even if the visible value in the
// journal would be `[REDACTED]` for both the old and the new
// values.
export function hasHiddenChange (
  before: RedactionSite,
  after: RedactionSite
): boolean {
  const visiblePaths = defaultDiff(before.replacement, after.replacement)
  if (visiblePaths.length === 0) {
    // No visible change, so any change is hidden by definition. `jsonEqual`
    // is false exactly when the diff of the unredacted originals is not
    // empty, as it reads `undefined` as the diff does (`deepEqualJSONType`
    // does not). Unlike a throwaway diff, which would walk, align and clone
    // the whole hidden value on every call, it stops at the first difference,
    // and compares key counts before values where no key holds `undefined`.
    return !jsonEqual(before.original, after.original)
  }
  if (visiblePaths.some((p) => p.path === '')) return false
  // Keyed by op as well as path: a `remove` index addresses the
  // before-array, an `add` (or nested) index the after-array.
  const visible = new Set(visiblePaths.map((p) => `${p.op} ${p.path}`))
  const changes = defaultDiff(before.original, after.original)
  if (changes.every(({ op, path }) => visible.has(`${op} ${path}`))) return false
  // The two diffs can align an array differently though nothing hidden
  // changed: elements told apart only by what the redactor hides look moved
  // in the projections when just their visible fields changed. So nothing is
  // hidden if each projection holds, at the path of every operation of the
  // originals, the very value the original does (or both lack it, as before
  // an added key). Every operation, not only the unseen ones: where the
  // diffs align an array differently, an operation in both can concern
  // different elements. That holds only while a path names the same element
  // on both sides, so not once an array of the originals had an element
  // removed or added. One case is missed: a list drops its first elements
  // and appends as many, and every index keeps its old hidden value. That
  // looks the same as visible fields edited in place, so it is not marked.
  const inArray = (path: string): boolean => Array.isArray(
    resolveAtPointer(after.original, path.slice(0, path.lastIndexOf('/'))).value
  )
  if (changes.some(({ op, path }) => op !== 'replace' && inArray(path))) return true
  const shown = ({ original, replacement }: RedactionSite, path: string): boolean => jsonEqual(
    resolveAtPointer(original, path).value,
    resolveAtPointer(replacement, path).value
  )
  return changes.some(({ path }) => !shown(before, path) || !shown(after, path))
}

// Append an identity `replace` for every redacted leaf whose underlying
// value changed while its redacted projection stayed the same.
//
// Why this is safe for `reconstruct`: each appended operation writes the
// value that `redactedAfter` already holds at that location, and the
// operations are appended *after* the diff — which by construction turns
// `redactedBefore` into `redactedAfter`. So every marker is a no-op when
// replayed. Leaves that are absent from `redactedAfter` (e.g. an
// overlapping directive redacted an ancestor wholesale) are skipped rather
// than emitted, since a `replace` on a missing location would throw.
//
// Each after-site is compared with the before-site of the same element,
// not of the same pointer: the array `remove` / `add` operations in
// `patch` tell where every surviving element came from, so an element
// that merely shifted after a `remove` or `add` raises no marker, and one
// the patch removed and added again counts as new.
export function synthesizeRedactedChangeOps (
  patch: JournalPatch[],
  beforeSites: RedactionSiteMap,
  afterSites: RedactionSiteMap,
  redactedAfter: unknown
): JournalPatch[] {
  if (beforeSites.size === 0 || afterSites.size === 0) return patch
  const origins = collectArrayOrigins(patch, redactedAfter)
  const idx = buildCoverageIndex(patch, origins)
  const markers: JournalPatch[] = []
  for (const [pointer, after] of afterSites) {
    const from = beforePointer(pointer, origins)
    const before = from === null ? undefined : beforeSites.get(from)
    // Absent before: the location is new, so the diff already emits an
    // `add` carrying the redacted value.
    if (before === undefined) continue
    // As the diff reads them: originals that differ only by `undefined`
    // hold no change.
    if (jsonEqual(before.original, after.original)) continue
    // The change is already fully visible through the diff: the exact
    // location, or an ancestor replaced wholesale. O(pointer depth).
    if (coveredByPatch(idx, pointer)) continue
    // A container-returning redactor can leave visible changes (e.g. a
    // sibling field) alongside hidden ones; only mark when part of the
    // change is genuinely invisible in the projection.
    if (!hasHiddenChange(before, after)) continue
    const resolved = resolveAtPointer(redactedAfter, pointer)
    if (!resolved.found) continue
    markers.push({
      op: 'replace',
      path: pointer,
      value: cloneValue(resolved.value),
      redacted: true
    })
  }
  if (markers.length === 0) return patch
  return patch.concat(markers)
}

// ---------------------------------------------------------------------------
// SBP integration
// ---------------------------------------------------------------------------

// Default snapshot interval (X). The journal holds between X and 2X entries.
export const DEFAULT_SNAPSHOT_INTERVAL = 50

// The documented default journal block, in one place. `chelonia/_init` seeds
// the live config with it, and `chelonia/configure` reuses it both for the
// `journal: null` reset and for the no-prior-block fallback: three call sites
// that previously each carried their own copy of the literal and could drift
// apart.
//
// A factory rather than a shared constant: each caller must own its arrays,
// or one consumer's `contractIDs.push` would surface in another's config.
//
// Deliberately partial. The function fields (`diff`, `applyPatch`,
// `redactions[*].redact`) are left unset because `chelonia/configure` merges
// through a JSON deep-clone that would strip them; it reattaches them in a
// dedicated pass. `markRedactedChanges` is left unset because its default is
// *derived* from which `diff` / `applyPatch` pair is active (markers are
// RFC-6901 pointer ops, only meaningful for the built-ins), so
// `resolveJournalConfig` computes it instead of storing it. Adding either
// here would silently change that behaviour.
export function defaultJournalConfig (): JournalConfig {
  return {
    enabled: false,
    snapshotInterval: DEFAULT_SNAPSHOT_INTERVAL,
    contractIDs: [],
    redactions: []
  }
}

function resolveJournalConfig (cfg: JournalConfig | null | undefined): {
  enabled: boolean;
  snapshotInterval: number;
  contractIDs: Set<string> | null;
  redactions: JournalRedaction[];
  markRedactedChanges: boolean;
  diff: (b: unknown, a: unknown) => JournalPatch[];
  applyPatch: (s: unknown, p: JournalPatch[]) => unknown;
} {
  // `chelonia/_init` populates `this.config.journal` with all of the
  // documented defaults so the policy lives in exactly one place. We still
  // tolerate a missing / partial config here because the public selectors
  // (`chelonia/journal/reconstruct`, `chelonia/journal/get`) can be invoked
  // via SBP from anywhere — including before `_init` has run in tests or
  // in unusual reset orderings — and a missing field must not crash.
  const enabled = cfg?.enabled === true
  const snapshotInterval = typeof cfg?.snapshotInterval === 'number'
    ? cfg.snapshotInterval
    : DEFAULT_SNAPSHOT_INTERVAL
  const contractIDs = cfg?.contractIDs && cfg.contractIDs.length > 0
    ? new Set(cfg.contractIDs)
    : null
  const redactions = cfg?.redactions ?? []
  const diff = cfg?.diff ?? defaultDiff
  const applyPatch = cfg?.applyPatch ?? defaultApplyPatch
  // Opt-out rather than opt-in: a change hidden behind a constant redactor
  // is indistinguishable from "nothing happened", which defeats the point
  // of keeping a journal. But default on only while both halves of the
  // patch pipeline are the built-ins: markers are always emitted as
  // RFC-6901 pointer `replace` operations, which would be meaningless (or
  // actively harmful) inside a foreign patch format. An explicit boolean
  // always wins.
  const markRedactedChanges = cfg?.markRedactedChanges ?? (
    diff === defaultDiff && applyPatch === defaultApplyPatch
  )
  return {
    enabled,
    snapshotInterval,
    contractIDs,
    redactions,
    markRedactedChanges,
    diff,
    applyPatch
  }
}

function indexOfLastSnapshot (entries: JournalEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].kind === 'snapshot') return i
  }
  return -1
}

// True for a snapshot that carries no state to seed a replay from.
//
// `state` is `null` whenever no projection could be produced for the event:
// the contract's post-state was `undefined` (a first message whose
// processing threw), or the configured `redactions` threw while projecting
// it. Such an entry is a faithful record of the event — it keeps the
// `error` / `redactionError` detail — but it is *not* a checkpoint: a
// following patch applied to a `null` root is rejected by
// `defaultApplyPatch` ("cannot apply … to non-container root"), which would
// turn a journal-side degradation into a `reconstruct` failure. Contract
// state is always a container, so a `null` snapshot state is unambiguously
// a placeholder and never a legitimate value.
//
// Both the recorder (which re-seeds instead of emitting a patch on top of
// one) and `chelonia/journal/reconstruct` (which refuses to seed from one)
// go through this single predicate, so the two can never disagree.
function isPlaceholderSnapshot (entry: JournalEntry): boolean {
  return entry.kind === 'snapshot' && entry.state == null
}

// Index of the most recent snapshot usable as a replay seed, or -1.
// Placeholders are skipped rather than trusted: an older real snapshot
// still reconstructs to something, since patch entries form one continuous
// chain across the window and snapshots are redundant checkpoints within
// it, whereas a placeholder seed reconstructs to nothing at all.
function indexOfLastSeedSnapshot (entries: JournalEntry[]): number {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]
    if (entry.kind === 'snapshot' && !isPlaceholderSnapshot(entry)) return i
  }
  return -1
}

// Resolves the state a snapshot boundary should check-point. Invoked with
// the window *including* the entry that reached the boundary, and only once
// a boundary was actually reached, so an expensive recovery path costs
// nothing on the common route. Returning `null` skips the snapshot, exactly
// like passing `null` for the resolver itself.
type SnapshotStateResolver = (
  window: JournalEntry[]
) => { state: unknown; replayed?: true } | null

// Recover a usable boundary state by replaying the window onto its most
// recent seed snapshot — i.e. exactly what `chelonia/journal/reconstruct`
// computes for the window's HEAD. Used when the boundary event's own
// after-projection failed and therefore cannot be snapshotted.
//
// This is replay-equivalent by construction: `reconstruct` returns the same
// value before and after the window is trimmed down to the snapshot this
// produces, because the snapshot holds the replay of everything the trim
// discards. Anchoring on the seed snapshot's state *as-is* would not be:
// any healthy patches recorded between the seed and the boundary would be
// trimmed away and their changes silently lost.
//
// Returns `null` when no replay is possible (no seed snapshot yet, or the
// configured applier rejected a recorded patch). The caller then skips the
// snapshot, and `dropOldestNoOpPatches` keeps the window bounded instead.
function replayBoundaryState (
  window: JournalEntry[],
  applyPatch: (state: unknown, patches: JournalPatch[]) => unknown
): { state: unknown; replayed: true } | null {
  const seedIdx = indexOfLastSeedSnapshot(window)
  if (seedIdx < 0) return null
  const seed = window[seedIdx] as Extract<JournalEntry, { kind: 'snapshot' }>
  let state: unknown = seed.state
  try {
    for (let i = seedIdx + 1; i < window.length; i++) {
      const e = window[i]
      // Snapshots in the tail are redundant check-points on the same patch
      // chain, and an empty patch is a no-op, so both are skipped. Mirrors
      // the walk in `chelonia/journal/reconstruct`.
      if (e.kind !== 'patch' || e.patch.length === 0) continue
      state = applyPatch(state, e.patch)
    }
  } catch (e) {
    logJournalError('boundary snapshot replay failed', e)
    return null
  }
  if (state == null) return null
  // Clone so the new snapshot cannot alias the seed's state object, which
  // is what `state` still is when the window held no applicable patches.
  return { state: cloneValue(state), replayed: true }
}

// Last-resort bound enforcement: drop the oldest no-op patch entries until
// the window fits within `maxEntries`.
//
// Reached only when the window has no snapshot to trim to, i.e. when every
// boundary snapshot was skipped for want of a state and
// `replayBoundaryState` could not recover one either. Removing empty
// patches is always replay-equivalent: they contribute nothing to
// `reconstruct`. The trade-off is diagnostic, not correctness — the dropped
// entries carried `error` / `redactionError` detail, so we drop the oldest
// and keep the newest, leaving the tail as evidence of an ongoing failure.
//
// Entries are only ever removed from index 1 onwards: index 0 is the seed
// snapshot every replay starts from.
function dropOldestNoOpPatches (entries: JournalEntry[], maxEntries: number): void {
  let excess = entries.length - maxEntries
  if (excess <= 0) return
  for (let i = 1; i < entries.length && excess > 0;) {
    const e = entries[i]
    if (e.kind === 'patch' && e.patch.length === 0) {
      entries.splice(i, 1)
      excess--
    } else {
      i++
    }
  }
}

function appendAndTrim (
  entries: JournalEntry[],
  entry: JournalEntry,
  snapshotInterval: number,
  // When non-null, resolves the current redacted state to snapshot at the
  // X-boundary. Passing null skips snapshot insertion (used for the very
  // first entry, which is itself a snapshot).
  resolveSnapshotState: SnapshotStateResolver | null
): JournalEntry[] {
  // Allocate a fresh array on every call so the array's identity changes
  // in lock-step with the `_journal` wrapper swap performed by
  // `recordEvent` via `reactiveSet`. This means consumers that destructure
  // (`const { entries } = _journal`) and reactive frameworks observing
  // `_journal.entries` directly see a single atomic transition per event
  // rather than a mid-tick `push` followed by a `splice` trim — they will
  // never observe the array at length `2X+1` between the push and the
  // trim. The O(window) copy is bounded by `2 * snapshotInterval` and
  // happens at most once per processed event.
  entries = entries.slice()
  entries.push(entry)
  // If this push reached snapshotInterval patches since the most recent
  // snapshot, append a snapshot entry as well. We derive the identifying
  // fields from `entry` itself so the snapshot can never drift away from
  // the patch it accompanies.
  if (resolveSnapshotState && entry.kind === 'patch') {
    const lastSnapIdx = indexOfLastSnapshot(entries)
    const patchesSinceSnap = entries.length - 1 - lastSnapIdx
    if (patchesSinceSnap >= snapshotInterval) {
      // Resolved lazily: only a boundary needs a state, and the recovery
      // path (see `replayBoundaryState`) is not free.
      const resolved = resolveSnapshotState(entries)
      // The `state != null` gate keeps us from materializing a placeholder
      // snapshot (see `isPlaceholderSnapshot`) when an errored event or a
      // failed projection lands on the boundary and no state could be
      // recovered for it; in that case the auto-snapshot is simply
      // deferred to the next event that has a usable state.
      if (resolved && resolved.state != null) {
        const snap = Object.create(null) as Extract<JournalEntry, { kind: 'snapshot' }>
        snap.kind = 'snapshot'
        snap.hash = entry.hash
        snap.height = entry.height
        snap.opType = entry.opType
        snap.description = entry.description
        snap.state = resolved.state
        // Flag a state that was recovered by replay rather than taken from
        // this event's own post-state, so consumers do not read it as the
        // state at this event's height. See `replayBoundaryState`.
        if (resolved.replayed) {
          snap.replayed = true
        }
        // If the patch entry that triggered this auto-snapshot was itself
        // an errored event, carry the error detail forward onto the
        // snapshot too. Otherwise, once `appendAndTrim` collapses the
        // window past the most recent snapshot, the `error` information
        // (which currently lives only on the trimmed-away patch entry)
        // would be lost. Keeping the snapshot and the patch in sync
        // guarantees error detail survives trimming on every code path.
        // The journal-side failure fields ride along for the same reason.
        if (entry.error !== undefined) {
          snap.error = entry.error
        }
        if (entry.diffError !== undefined) {
          snap.diffError = entry.diffError
        }
        if (entry.redactionError !== undefined) {
          snap.redactionError = entry.redactionError
        }
        entries.push(snap)
      }
    }
  }
  // Trim: if total length exceeded 2X, drop everything before the most
  // recent snapshot. The splice operates on the fresh copy allocated
  // above, so external observers of the previous `entries` array are
  // unaffected.
  if (entries.length > 2 * snapshotInterval) {
    const lastSnapIdx = indexOfLastSnapshot(entries)
    if (lastSnapIdx > 0) {
      entries.splice(0, lastSnapIdx)
    } else {
      // No snapshot to trim to: every boundary snapshot in this window was
      // skipped for want of a state. Enforce the bound the only other way
      // that cannot change what `reconstruct` returns.
      dropOldestNoOpPatches(entries, 2 * snapshotInterval)
    }
  }
  return entries
}

function logJournalError (label: string, e: unknown): void {
  console.warn(`[chelonia][journal] ${label}:`, e)
}

// Normalize an arbitrary throwable into `{ name, message }`. Used for
// every error detail the journal records — the contract's own processing
// failure as well as journal-side ones (a throwing `diff` or redactor).
// Mirrors the leniency of the JS `throw` statement: any value can be
// raised, so the journal must not assume an `Error` instance. We
// intentionally avoid `JSON.stringify` (cycles, BigInt, Symbol → throws)
// and use `String(...)` for value coercion. `Symbol` is a special case: its
// `String()` form is the readable `Symbol(...)` representation, which
// is exactly what we want for a debug breadcrumb.
function normalizeErrorDetail (e: unknown): { name: string; message: string } {
  // Object-shaped throwables (Error instances or plain objects).
  if (e !== null && typeof e === 'object') {
    const obj = e as { name?: unknown; message?: unknown }
    const rawName = obj.name
    const rawMessage = obj.message
    let name: string
    if (typeof rawName === 'string') {
      name = rawName
    } else if (rawName === undefined) {
      // Default to the JS-conventional "Error" only when no name was
      // supplied at all. For non-Error values we'd already be in the
      // `else` branch below.
      name = e instanceof Error ? 'Error' : (e.constructor?.name ?? 'Object')
    } else {
      try { name = String(rawName) } catch { name = 'Error' }
    }
    let message: string
    if (typeof rawMessage === 'string') {
      message = rawMessage
    } else if (rawMessage === undefined) {
      message = ''
    } else {
      try { message = String(rawMessage) } catch { message = '' }
    }
    return { name, message }
  }
  // Primitive throwables (string, number, boolean, bigint, symbol).
  // Surface the type as `name` so consumers can tell at a glance that
  // a non-`Error` was raised, and stuff the value into `message`.
  let message: string
  try { message = String(e) } catch { message = '' }
  return { name: typeof e, message }
}

export default sbp('sbp/selectors/register', {
  // Internal: record a single event in the contract's journal. Called from
  // `handleEvent.applyProcessResult`. MUST NOT throw — failures here are
  // debug-only and must never break event processing.
  'chelonia/private/journal/recordEvent': function (
    this: CheloniaContext,
    contractID: string,
    message: SPMessage,
    beforeState: ChelContractState | undefined,
    afterState: ChelContractState | undefined,
    processingErrored: boolean,
    // Captured throwable from `processMutation`; only meaningful when
    // `processingErrored` is true. Typed as `unknown` because JS lets
    // anything be thrown — strings, numbers, plain objects, `null`,
    // `undefined`, even `Symbol`s — and `processMutation`'s catch sees
    // whatever the contract author / lower-level code raised. The
    // recorder normalizes that into `{ name, message }` before storing.
    processingError?: unknown
  ): void {
    try {
      const cfg = resolveJournalConfig(this.config.journal)
      if (!cfg.enabled) return
      if (cfg.contractIDs && !cfg.contractIDs.has(contractID)) return

      const rootState = sbp(this.config.stateSelector) as ChelRootState
      if (!rootState || !rootState.contracts || !rootState.contracts[contractID]) {
        // No contracts bookkeeping entry yet — there's nowhere to attach
        // the journal. This can happen for messages discarded very early.
        console.debug(
          `[chelonia][journal] skipping recordEvent for ${contractID}: no contracts bookkeeping entry`
        )
        return
      }

      const hash = message.hash()
      const height = message.height()
      const opType = String(message.opType())
      let description: string | undefined
      try { description = message.description() } catch { /* optional */ }

      const contractMeta = rootState.contracts[contractID]
      // Contract name (a.k.a. contract type, e.g. `gi.contracts/group`)
      // passed to user-supplied redactors so a single redaction directive
      // can branch on which contract the value comes from. Falls back to
      // an empty string if the bookkeeping entry has no `type` yet.
      const contractName = contractMeta.type ?? ''
      const existing = contractMeta._journal?.entries
      const lastEntry = existing && existing.length > 0
        ? existing[existing.length - 1]
        : undefined

      // Re-sync detection: when the contract has been re-processed from
      // scratch (`_volatile.dirty` triggered a resync, etc.) the incoming
      // height moves strictly backwards relative to the last journalled
      // entry. In that unambiguous case we drop the stale window and
      // re-seed with a fresh snapshot.
      //
      // The duplicate-arrival case (`hash === lastEntry.hash` at the
      // same height) is *not* a resync — it just means the same event
      // was delivered twice (retry-on-publish, web-socket replay, etc.).
      // We ignore the duplicate so the perfectly valid prior window is
      // preserved. Note how narrow this exemption is: it takes the hash
      // to match too, because a *different* event at that height is a
      // rewritten chain (handled as a resync below).
      if (lastEntry !== undefined &&
          lastEntry.hash === hash &&
          height === lastEntry.height) {
        return
      }
      // A strictly backwards height is the unambiguous resync signal
      // (the contract has been re-processed from scratch). We additionally
      // treat a strictly forward height *gap* as a resync: under normal
      // operation Chelonia journals every event at the current height,
      // so seeing the chain skip from height M to M+2+ means we missed
      // entries (e.g. journaling was disabled and re-enabled, or the
      // `contractIDs` filter changed to re-include this contract). The
      // before-state for this incoming event no longer matches the state
      // captured by `lastEntry`, so producing a patch on top of it would
      // silently corrupt `reconstruct`. Drop the stale window and re-seed
      // with a fresh snapshot in that case.
      //
      // A *different* event at the height we already journalled is the
      // third variant of the same problem: heights identify positions in
      // the chain, so two hashes at one height mean the chain was rewritten
      // under us (the duplicate-arrival check above already consumed the
      // benign same-hash case). The recorded window describes the abandoned
      // branch, so it gets dropped rather than patched onto.
      const isBackwards = lastEntry !== undefined && height < lastEntry.height
      const isForwardGap = lastEntry !== undefined && height > lastEntry.height + 1
      const isRewrite = lastEntry !== undefined && height === lastEntry.height
      const isResync = isBackwards || isForwardGap || isRewrite
      // A placeholder seed cannot carry a patch stream (see
      // `isPlaceholderSnapshot`), so re-seed with a snapshot on the next
      // event instead of anchoring patches on `null`. Unlike a resync this
      // is not a sign that the recorded window is stale, so the placeholder
      // is kept and the new snapshot appended after it: the failed event
      // stays on the record with its `error` / `redactionError` detail.
      const reseedAfterPlaceholder = lastEntry !== undefined &&
        !isResync &&
        isPlaceholderSnapshot(lastEntry)
      const isFirstOrResync = !existing || existing.length === 0 ||
        isResync || reseedAfterPlaceholder
      // When the contract errored we will emit an empty-patch entry that
      // doesn't need either redacted projection — skip the work.
      const willEmitEmptyPatch = !isFirstOrResync && processingErrored

      // Compute redacted before/after defensively. We can skip the
      // `before` projection when we know the diff will be empty
      // (processingErrored on a chain that already has entries) or when
      // we're going to emit a snapshot. We must always compute
      // `after` for non-first/non-resync events so `appendAndTrim` has a
      // value to materialize a boundary snapshot from — without it, a
      // long run of errored events would keep pushing empty patches and
      // never be trimmed, growing the journal without bound.
      let redactedBefore: unknown
      let redactedAfter: unknown
      // Redacted-leaf bookkeeping, used to detect changes that the redacted
      // projections hide (constant redactors such as `() => '[REDACTED]'`).
      // Only allocated when it can actually be used.
      //
      // These maps hold live references into `beforeState` / `afterState`
      // (see `applyRedactions`), so they MUST be consumed before this
      // function yields. Keep the path from the projections below to
      // `synthesizeRedactedChangeOps` synchronous: an `await` in between
      // would let the states move under the recorded originals.
      const trackRedactedChanges = cfg.markRedactedChanges &&
        cfg.redactions.length > 0 &&
        !willEmitEmptyPatch &&
        !isFirstOrResync
      const beforeSites: RedactionSiteMap | undefined =
        trackRedactedChanges ? new Map() : undefined
      const afterSites: RedactionSiteMap | undefined =
        trackRedactedChanges ? new Map() : undefined
      // A throwing `redactions` set is a journal-side failure, not a
      // contract failure. Capture it so the entry can say so instead of
      // silently degrading into an entry that looks like a real change:
      // diffing against a missing projection emits a whole-root `add`
      // (before failed) or a whole-root replace-to-`null` (after failed),
      // the latter actively corrupting `reconstruct`. The two flags are
      // tracked separately because only an after-failure invalidates the
      // snapshot state hint below.
      let redactionError: unknown = null
      let redactionAfterFailed = false
      if (!willEmitEmptyPatch && !isFirstOrResync) {
        try {
          redactedBefore = beforeState === undefined
            ? undefined
            : applyRedactions(
              beforeState,
              cfg.redactions,
              contractName,
              beforeSites
            )
        } catch (e) {
          logJournalError('redaction (before) failed', e)
          redactedBefore = undefined
          if (redactionError == null) redactionError = e
        }
      }
      try {
        redactedAfter = afterState === undefined
          ? null
          : applyRedactions(
            afterState,
            cfg.redactions,
            contractName,
            afterSites
          )
      } catch (e) {
        logJournalError('redaction (after) failed', e)
        redactedAfter = null
        redactionAfterFailed = true
        if (redactionError == null) redactionError = e
      }

      let nextEntries: JournalEntry[]
      if (isFirstOrResync) {
        // First event for this contract OR a resync: emit a snapshot only.
        // If processing errored on this event we still attach the
        // normalized `{ name, message }` so the failure detail isn't lost
        // on the first-event / resync paths (patch entries preserve it
        // via `entry.error`; snapshots need the same affordance to keep
        // the journal a faithful record of every event).
        const snap = Object.create(null) as Extract<JournalEntry, { kind: 'snapshot' }>
        snap.kind = 'snapshot'
        snap.hash = hash
        snap.height = height
        snap.opType = opType
        snap.description = description
        snap.state = redactedAfter
        if (processingErrored && processingError != null) {
          snap.error = normalizeErrorDetail(processingError)
        }
        // A projection failure leaves `state: null`. Label it, or the
        // snapshot is indistinguishable from the legitimate "post-state
        // was undefined because the mutation threw" null. Either way the
        // entry is a placeholder, so the *next* event re-seeds again (see
        // `reseedAfterPlaceholder`) instead of stacking patches on it.
        if (redactionError != null) {
          snap.redactionError = normalizeErrorDetail(redactionError)
        }
        // A resync invalidates everything recorded so far, so the window
        // collapses to this snapshot alone. Re-seeding after a placeholder
        // does not: the recorded history is still valid, we just need a
        // usable checkpoint, so the snapshot is appended (and the window
        // trimmed as usual, which bounds a run of failing events).
        nextEntries = reseedAfterPlaceholder && existing
          ? appendAndTrim(existing, snap, cfg.snapshotInterval, null)
          : [snap]
      } else {
        let patch: JournalPatch[]
        let diffError: unknown = null
        if (processingErrored) {
          // Empty patch is itself a diagnostic signal. Skip redaction
          // entirely above by short-circuiting the diff here.
          patch = []
        } else if (redactionError != null) {
          // One of the projections is missing. Diffing against it would
          // fabricate a whole-root operation: an `add` of the entire
          // state (before failed) or a replace-to-`null` that wipes the
          // reconstructed state (after failed). Record nothing and let
          // `entry.redactionError` carry the reason instead.
          patch = []
        } else {
          let diffFailed = false
          try {
            patch = cfg.diff(redactedBefore, redactedAfter)
          } catch (e) {
            logJournalError('diff failed', e)
            patch = []
            diffFailed = true
            diffError = e
          }
          // A value that changed behind a constant redactor produces no
          // diff at all. Record it explicitly so the journal can tell
          // "redacted value changed" apart from "event did nothing" and
          // from "event failed". The appended operations are identity
          // writes, so `reconstruct` is unaffected — but only if the diff
          // they ride on is itself trustworthy, hence the `diffFailed`
          // guard: on a failed diff the replayed state is already stale
          // and a marker could then target a location that doesn't exist.
          if (trackRedactedChanges && !diffFailed && beforeSites && afterSites) {
            try {
              patch = synthesizeRedactedChangeOps(
                patch,
                beforeSites,
                afterSites,
                redactedAfter
              )
            } catch (e) {
              logJournalError('redacted-change marking failed', e)
            }
          }
        }
        const entry = Object.create(null) as Extract<JournalEntry, { kind: 'patch' }>
        entry.kind = 'patch'
        entry.hash = hash
        entry.height = height
        entry.opType = opType
        entry.description = description
        entry.patch = patch
        // Attach error detail when we have one. JS allows *anything*
        // to be thrown (strings, numbers, plain objects, `null`, even
        // `undefined`), so we normalize the raw throwable into a
        // JSON-safe `{ name, message }` pair. Rules:
        //   - `Error`-like objects: pull `name` / `message` if they are
        //     strings, else stringify them.
        //   - Plain objects with `name` / `message` string fields:
        //     same.
        //   - Everything else: derive `name` from `typeof`, stuff the
        //     stringified value into `message`.
        // `null` / `undefined` are treated as "no error detail" — the
        // catch site only forwards a value when it actually caught
        // something, but a paranoid extra check costs nothing.
        if (processingErrored && processingError != null) {
          entry.error = normalizeErrorDetail(processingError)
        }
        // Journal-side failures. Both mean "the journal could not record
        // what changed", which `patch: []` alone cannot express — it is
        // also what a no-op event records. `diffError` and
        // `redactionError` are mutually exclusive: a redaction failure
        // skips the diff entirely. `error` is orthogonal and never
        // co-occurs with `diffError` (an errored event skips the diff),
        // but it *can* co-occur with `redactionError`: only the
        // before-projection is skipped for an errored event, while the
        // after-projection always runs so `appendAndTrim` has a state to
        // materialize a boundary snapshot from — a throwing redactor is
        // therefore still reachable and labels the entry as well.
        if (diffError != null) {
          entry.diffError = normalizeErrorDetail(diffError)
        }
        if (redactionError != null) {
          entry.redactionError = normalizeErrorDetail(redactionError)
        }
        nextEntries = appendAndTrim(
          existing,
          entry,
          cfg.snapshotInterval,
          // A failed *after*-projection means `redactedAfter` is a
          // placeholder `null`, not the real state: snapshotting it would
          // anchor `reconstruct` on a bogus state once trimming discards
          // everything before it. Recover the boundary state by replaying
          // the window instead, which check-points exactly what
          // `reconstruct` already returns and so keeps the window bounded
          // without inventing a state. A failed before-projection leaves
          // `redactedAfter` valid and usable.
          redactionAfterFailed
            ? (window) => replayBoundaryState(window, cfg.applyPatch)
            : () => ({ state: redactedAfter })
        )
      }

      const wrapper = Object.create(null) as { entries: JournalEntry[] }
      wrapper.entries = nextEntries
      this.config.reactiveSet(contractMeta, '_journal', wrapper)
    } catch (e) {
      // The recorder is contractually "MUST NOT throw": any failure here
      // is debug-only and must never propagate up into event handling.
      // Log with the journal-specific prefix and swallow.
      logJournalError('recordEvent unexpected error', e)
    }
  },

  // Public: return a deep clone of the journal for a contract, or undefined
  // if no journal exists.
  'chelonia/journal/get': function (
    this: CheloniaContext,
    contractID: string
  ): { entries: JournalEntry[] } | undefined {
    const rootState = sbp(this.config.stateSelector) as ChelRootState
    const j = rootState?.contracts?.[contractID]?._journal
    if (!j) return undefined
    // Use the shared structural clone so `undefined` values inside
    // snapshots / patch payloads survive (a JSON round-trip would drop
    // them) and so any pathological references cannot throw the way
    // `JSON.stringify` would on cycles.
    return cloneValue(j)
  },

  // Public: rebuild the redacted contract state at the journal's HEAD by
  // walking from the most recent snapshot and applying subsequent patches.
  // Returns `undefined` if no journal exists (or the journal exists but is
  // empty / has no snapshot with a usable state to seed from — see
  // `isPlaceholderSnapshot`). Throws `ChelErrorJournalCorrupt`
  // if a recorded patch fails to apply: this is a debugging tool and a
  // self-check, so a loud failure is preferable to silently returning
  // `undefined` (which would be indistinguishable from "no journal"). The
  // thrown error's `cause` is the underlying applier error and its
  // `entryIndex` property points at the offending entry for inspection.
  'chelonia/journal/reconstruct': function (
    this: CheloniaContext,
    contractID: string
  ): unknown {
    const cfg = resolveJournalConfig(this.config.journal)
    const rootState = sbp(this.config.stateSelector) as ChelRootState
    const entries = rootState?.contracts?.[contractID]?._journal?.entries
    if (!entries || entries.length === 0) return undefined
    // Placeholder snapshots are skipped rather than replayed from: their
    // `null` state would make the very next patch throw
    // `ChelErrorJournalCorrupt`, reporting corruption for what is only a
    // recorded gap. Returning the older reconstruction (or `undefined`)
    // keeps the promised behaviour of a journal-side failure: stale data,
    // never a spurious error. Journals written by earlier versions of this
    // module can contain such a snapshot mid-window, hence the search
    // rather than a check of the last one.
    const startIdx = indexOfLastSeedSnapshot(entries)
    if (startIdx < 0) return undefined
    const snap = entries[startIdx] as Extract<JournalEntry, { kind: 'snapshot' }>
    let state: unknown = snap.state
    for (let i = startIdx + 1; i < entries.length; i++) {
      const e = entries[i]
      // Snapshots in the tail are redundant checkpoints on the same patch
      // chain (or skipped placeholders), so replaying past them is safe.
      if (e.kind !== 'patch') continue
      try {
        state = cfg.applyPatch(state, e.patch)
      } catch (err) {
        logJournalError(`reconstruct failed at entry ${i}`, err)
        const corruptErr = new ChelErrorJournalCorrupt(
          `journal reconstruct failed for contract ${contractID} at entry ${i}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
          { cause: err }
        ) as Error & { entryIndex?: number; contractID?: string }
        corruptErr.entryIndex = i
        corruptErr.contractID = contractID
        throw corruptErr
      }
    }
    return state
  },

  // Public: clear the journal for one contract, or all if `contractID` is
  // omitted. Returns the number of journals cleared.
  'chelonia/journal/clear': function (
    this: CheloniaContext,
    contractID?: string
  ): number {
    const rootState = sbp(this.config.stateSelector) as ChelRootState
    if (!rootState?.contracts) return 0
    if (contractID) {
      const meta = rootState.contracts[contractID]
      if (meta?._journal) {
        this.config.reactiveDel(meta, '_journal')
        return 1
      }
      return 0
    }
    let count = 0
    for (const id of Object.keys(rootState.contracts)) {
      const meta = rootState.contracts[id]
      if (meta?._journal) {
        this.config.reactiveDel(meta, '_journal')
        count++
      }
    }
    return count
  }
}) as string[]
