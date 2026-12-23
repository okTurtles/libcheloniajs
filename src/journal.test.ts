import * as assert from 'node:assert'
import { describe, it } from 'node:test'
import { inspect } from 'node:util'
import { cloneValue, deepEqualJSONType } from 'turtledash'
import {
  type Alignment,
  jsonEqual,
  jsonEqualWithin
} from './journal-equal.js'
import {
  DEFAULT_SNAPSHOT_INTERVAL,
  REDACTION_ERROR_SENTINEL,
  REDACTION_NON_JSON_SAFE_SENTINEL,
  applyRedactions,
  defaultApplyPatch,
  defaultDiff,
  defaultJournalConfig,
  escapePointerSegment,
  hasHiddenChange,
  parseDottedPath,
  pointerToSegments,
  segmentsToPointer,
  shortHashRedactor,
  synthesizeRedactedChangeOps,
  unescapePointerSegment
} from './journal.js'
import { asMultiset, jsonCopy } from './test-utils.js'
import type { JournalPatch, JournalRedaction, RedactionSiteMap } from './types.js'

// The `n` integers from `lo` on.
const range = (lo: number, n: number) => Array.from({ length: n }, (_, i) => lo + i)

// `n` fields: `k0` holding `tag`, `k1` holding `tag + 1` and so on.
const fields = (n: number, tag: number): Record<string, unknown> =>
  Object.fromEntries(range(0, n).map((i) => [`k${i}`, tag + i]))

// A proxy of `obj` adding to `count.n` the keys it lists and the values it
// reads.
const count = { n: 0 }
const counted = (obj: object): object => new Proxy(obj, {
  ownKeys (target) {
    const keys = Reflect.ownKeys(target)
    count.n += keys.length
    return keys
  },
  get (target, key, receiver) {
    count.n++
    return Reflect.get(target, key, receiver)
  }
})

// `defaultDiff` gives `expected` both for `before` -> `after` and for their
// JSON copies, and each of the two patches turns the JSON copy of `before`
// into that of `after`. With `unordered`, compared as multisets.
const assertDiffsAsJSON = (
  before: unknown, after: unknown, expected: JournalPatch[], unordered = false
): void => {
  const label = `${JSON.stringify(before).slice(0, 200)} -> ${JSON.stringify(after).slice(0, 200)}`
  const view = unordered ? asMultiset : (p: unknown) => p
  for (const patch of [
    jsonCopy(defaultDiff(before, after)),
    defaultDiff(jsonCopy(before), jsonCopy(after))
  ]) {
    assert.deepStrictEqual(view(patch), view(expected), label)
    assert.deepStrictEqual(defaultApplyPatch(jsonCopy(before), patch), jsonCopy(after), label)
  }
}

// Random numbers in [0, 1) from a seed (mulberry32), so a failure
// reproduces. Each suite makes its own generator, so that it also does when
// the suite runs alone (`--test-name-pattern`).
const seededRandom = (seed: number) => (): number => {
  seed = (seed + 0x6D2B79F5) >>> 0
  let x = seed
  x = Math.imul(x ^ (x >>> 15), x | 1)
  x ^= x + Math.imul(x ^ (x >>> 7), x | 61)
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296
}

describe('journal: JSON-Pointer helpers', () => {
  it('escapes and unescapes RFC 6901 special characters', () => {
    assert.strictEqual(escapePointerSegment('a/b'), 'a~1b')
    assert.strictEqual(escapePointerSegment('a~b'), 'a~0b')
    assert.strictEqual(escapePointerSegment('a~/b'), 'a~0~1b')
    assert.strictEqual(unescapePointerSegment('a~0~1b'), 'a~/b')
  })

  it('round-trips segments through pointers, including special chars', () => {
    const samples: string[][] = [
      [],
      ['a'],
      ['a', 'b', 'c'],
      ['weird/key', 'with~tilde'],
      ['0', '1', '2']
    ]
    for (const s of samples) {
      assert.deepStrictEqual(pointerToSegments(segmentsToPointer(s)), s)
    }
  })

  it('throws on malformed pointer', () => {
    assert.throws(() => pointerToSegments('no-leading-slash'))
  })

  it('parses dotted redaction paths', () => {
    assert.deepStrictEqual(parseDottedPath('a.b.c'), ['a', 'b', 'c'])
    assert.deepStrictEqual(parseDottedPath(''), [])
    assert.deepStrictEqual(parseDottedPath('a.*.c'), ['a', '*', 'c'])
  })
})

// The seed for every journal config in the codebase. Its *omissions* are
// load-bearing, so they are asserted rather than left to a comment.
describe('journal: defaultJournalConfig', () => {
  it('returns the documented defaults', () => {
    assert.deepStrictEqual(defaultJournalConfig(), {
      enabled: false,
      snapshotInterval: DEFAULT_SNAPSHOT_INTERVAL,
      contractIDs: [],
      redactions: []
    })
  })

  it('omits the fields whose defaults are derived elsewhere', () => {
    // `markRedactedChanges` is derived from which `diff` / `applyPatch`
    // pair is active (markers are RFC-6901 ops, valid only for the
    // built-ins), and the function fields would not survive `configure`'s
    // JSON deep-clone. Setting any of them here would silently break both
    // behaviours, so pin their absence.
    const cfg = defaultJournalConfig() as Record<string, unknown>
    for (const field of ['markRedactedChanges', 'diff', 'applyPatch']) {
      assert.ok(!(field in cfg), `${field} must not be seeded`)
    }
  })

  it('hands every caller its own arrays', () => {
    // Three call sites share this factory; a shared literal would let one
    // consumer's `contractIDs.push` show up in another's config.
    const a = defaultJournalConfig()
    const b = defaultJournalConfig()
    assert.notStrictEqual(a, b)
    assert.notStrictEqual(a.contractIDs, b.contractIDs)
    assert.notStrictEqual(a.redactions, b.redactions)
  })
})

describe('journal: defaultDiff', () => {
  it('returns [] for identical values', () => {
    assert.deepStrictEqual(defaultDiff(1, 1), [])
    assert.deepStrictEqual(defaultDiff('x', 'x'), [])
    assert.deepStrictEqual(defaultDiff(null, null), [])
    assert.deepStrictEqual(defaultDiff({ a: 1 }, { a: 1 }), [])
    assert.deepStrictEqual(defaultDiff([1, 2, 3], [1, 2, 3]), [])
  })

  it('emits add for undefined-before, replace-with-null for undefined-after at root', () => {
    assert.deepStrictEqual(
      defaultDiff(undefined, { a: 1 }),
      [{ op: 'add', path: '', value: { a: 1 } }]
    )
    // RFC 6902 does not define `remove` at the document root, so the
    // strict-subset producer emits `replace` with `null` instead.
    assert.deepStrictEqual(
      defaultDiff({ a: 1 }, undefined),
      [{ op: 'replace', path: '', value: null }]
    )
  })

  it('removes a key whose value becomes undefined', () => {
    assert.deepStrictEqual(
      defaultDiff({ a: 1, b: 2 }, { a: 1, b: undefined }),
      [{ op: 'remove', path: '/b' }]
    )
  })

  it('adds and removes a key named as an inherited property', () => {
    // Without an own-key check, `constructor` is found on the prototype of
    // the side lacking it: the `add` turns into a `replace`, which throws
    // when applied, and the `remove` is lost.
    assertDiffsAsJSON({}, { constructor: 1 }, [{ op: 'add', path: '/constructor', value: 1 }])
    assertDiffsAsJSON({ constructor: 1 }, {}, [{ op: 'remove', path: '/constructor' }])
  })

  it('emits replace at root for primitive change or shape change', () => {
    assert.deepStrictEqual(defaultDiff(1, 2), [{ op: 'replace', path: '', value: 2 }])
    assert.deepStrictEqual(
      defaultDiff({ a: 1 }, [1, 2]),
      [{ op: 'replace', path: '', value: [1, 2] }]
    )
    assert.deepStrictEqual(
      defaultDiff([1], { 0: 1 }),
      [{ op: 'replace', path: '', value: { 0: 1 } }]
    )
  })

  it('diffs nested object leaves with add/remove/replace', () => {
    const before = { a: 1, b: { c: 2, d: 3 } }
    const after = { a: 1, b: { c: 9, e: 4 } }
    const patch = defaultDiff(before, after)
    // Compared sorted: keys are independent, so the order of operations
    // within one object is unspecified (a key that became `undefined` is
    // removed among the `add`s). Only the order within an array is fixed.
    assert.deepStrictEqual(asMultiset(patch), asMultiset([
      { op: 'replace', path: '/b/c', value: 9 },
      { op: 'remove', path: '/b/d' },
      { op: 'add', path: '/b/e', value: 4 }
    ]))
  })

  it('diffs an element replaced in place and adds a tail element', () => {
    assert.deepStrictEqual(
      defaultDiff([1, 2, 3], [1, 9, 3, 4]),
      [
        { op: 'replace', path: '/1', value: 9 },
        { op: 'add', path: '/3', value: 4 }
      ]
    )
  })

  it('diffs arrays with removes when shrinking (tail down)', () => {
    assert.deepStrictEqual(
      defaultDiff([1, 2, 3, 4], [1, 2]),
      [
        { op: 'remove', path: '/3' },
        { op: 'remove', path: '/2' }
      ]
    )
  })

  it('escapes JSON-Pointer special characters in keys', () => {
    assert.deepStrictEqual(
      defaultDiff({ 'a/b': 1 }, { 'a/b': 2 }),
      [{ op: 'replace', path: '/a~1b', value: 2 }]
    )
    assert.deepStrictEqual(
      defaultDiff({ 'x~y': 1 }, { 'x~y': 2 }),
      [{ op: 'replace', path: '/x~0y', value: 2 }]
    )
  })

  it('treats NaN as equal to NaN (no spurious diff)', () => {
    assert.deepStrictEqual(defaultDiff({ a: NaN }, { a: NaN }), [])
  })

  it('does not include patches for null vs undefined parity inside objects', () => {
    // null and undefined are distinct values; null at a key is a real value.
    const patch = defaultDiff({ a: null }, { a: null })
    assert.deepStrictEqual(patch, [])
  })

  it('treats an array hole as null instead of an absent index', () => {
    // A hole read as "absent" would produce an add/remove, and those are
    // applied with `splice`, shifting every later element and desyncing the
    // reconstructed array from the real one.
    const holeBefore: unknown[] = ['a', 'x']
    delete holeBefore[0]
    assert.deepStrictEqual(
      defaultDiff(holeBefore, ['a', 'x']),
      [{ op: 'replace', path: '/0', value: 'a' }]
    )

    const holeAfter: unknown[] = ['a', 'x']
    delete holeAfter[0]
    assert.deepStrictEqual(
      defaultDiff(['a', 'x'], holeAfter),
      [{ op: 'replace', path: '/0', value: null }]
    )

    // Two holes at the same index are not a change at all.
    const otherHole: unknown[] = ['b', 'x']
    delete otherHole[0]
    assert.deepStrictEqual(defaultDiff(holeAfter, otherHole), [])

    // Tail extension carries the hole across as null, not as `undefined`
    // (which `defaultApplyPatch` rejects as a missing patch value).
    const grown: unknown[] = ['a', 'b', 'c']
    delete grown[2]
    assert.deepStrictEqual(
      defaultDiff(['a', 'b'], grown),
      [{ op: 'add', path: '/2', value: null }]
    )
  })

  it('treats an undefined array element as null, as JSON does', () => {
    // `JSON.stringify` writes `null` for it, like for a hole. Read as
    // absent, it got an `add` or `remove` that shifted every later element,
    // or an `add` whose `value` a JSON round trip drops.
    assert.deepStrictEqual(defaultDiff([0, 0, 0], [undefined, 0, 1]), [
      { op: 'replace', path: '/0', value: null },
      { op: 'replace', path: '/2', value: 1 }
    ])
    assert.deepStrictEqual(defaultDiff([undefined, 0], [1, 0]), [
      { op: 'replace', path: '/0', value: 1 }
    ])
    assert.deepStrictEqual(defaultDiff(['a'], ['a', undefined]), [
      { op: 'add', path: '/1', value: null }
    ])
    assert.deepStrictEqual(defaultDiff([undefined, 'x'], [null, 'x']), [])
    const before = { list: [1, 0, 0] }
    const after = { list: [undefined, undefined, 1] }
    const patch = defaultDiff(before, after)
    assert.deepStrictEqual(defaultApplyPatch(jsonCopy(before), jsonCopy(patch)), jsonCopy(after))
    assert.deepStrictEqual(defaultApplyPatch(before, patch), { list: [null, null, 1] })
  })

  it('records nothing for a key added or removed while it holds undefined', () => {
    // `JSON.stringify` drops such a key: an `add` of it loses its `value`
    // in a JSON round trip, and a `remove` of it finds no key in the state
    // reloaded from JSON.
    assert.deepStrictEqual(defaultDiff({ a: 1 }, { a: 1, b: undefined }), [])
    assert.deepStrictEqual(defaultDiff({ a: 1, b: undefined }, { a: 1 }), [])
    assert.deepStrictEqual(defaultDiff({ a: undefined }, { a: 2 }), [
      { op: 'add', path: '/a', value: 2 }
    ])
  })

  it('records a copy of an added element or a new value, not the live one', () => {
    // The after-state is live: changed later, it must not change the patch.
    // Nor must a change to a value nested in it.
    const cases: Array<[unknown, (live: number[][]) => unknown, JournalPatch]> = [
      [[0], (live) => [0, live], { op: 'add', path: '/1', value: [[1]] }],
      [{ v: 0 }, (live) => ({ v: live }), { op: 'replace', path: '/v', value: [[1]] }],
      [{}, (live) => ({ v: live }), { op: 'add', path: '/v', value: [[1]] }],
      [undefined, (live) => live, { op: 'add', path: '', value: [[1]] }]
    ]
    for (const [before, after, expected] of cases) {
      const live = [[1]]
      const patch = defaultDiff(before, after(live))
      live[0].push(2)
      live.push([3])
      assert.deepStrictEqual(patch, [expected])
    }
  })
})

describe('journal: defaultDiff array alignment', () => {
  // A chat-message-shaped element; `msg(i)` is a fresh object every call,
  // as in recorded states, so no comparison can short-circuit on identity.
  const msg = (i: number) => ({ hash: `h${i}`, height: i, from: `u${i % 3}`, text: `text ${i}` })
  const msgs = (start: number, n: number) => Array.from({ length: n }, (_, k) => msg(start + k))
  const hashes = (start: number, n: number) => msgs(start, n).map((m) => m.hash)
  // 30 fields, named after `p`.
  const keys = (p: string) => Object.fromEntries(range(0, 30).map((i) => [`${p}${i}`, i]))

  const assertRoundTrip = (before: unknown, after: unknown): JournalPatch[] => {
    const patch = defaultDiff(before, after)
    assert.deepStrictEqual(defaultApplyPatch(before, patch), cloneValue(after))
    assert.deepStrictEqual(defaultApplyPatch(jsonCopy(before), jsonCopy(patch)), jsonCopy(after))
    return patch
  }

  it('encodes a ring-buffer shift of objects as remove + add', () => {
    assert.deepStrictEqual(assertRoundTrip({ messages: msgs(0, 5) }, { messages: msgs(1, 5) }), [
      { op: 'remove', path: '/messages/0' },
      { op: 'add', path: '/messages/4', value: msg(5) }
    ])
    assert.deepStrictEqual(assertRoundTrip({ messages: msgs(0, 5) }, { messages: msgs(2, 5) }), [
      { op: 'remove', path: '/messages/1' },
      { op: 'remove', path: '/messages/0' },
      { op: 'add', path: '/messages/3', value: msg(5) },
      { op: 'add', path: '/messages/4', value: msg(6) }
    ])
  })

  it('encodes a ring-buffer shift of strings as remove + add', () => {
    assert.deepStrictEqual(assertRoundTrip(hashes(0, 100), hashes(1, 100)), [
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/99', value: 'h100' }
    ])
    assert.deepStrictEqual(assertRoundTrip(hashes(0, 100), hashes(2, 100)), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/98', value: 'h100' },
      { op: 'add', path: '/99', value: 'h101' }
    ])
  })

  it('removes a middle element and adds a prepended one without touching the rest', () => {
    const after = msgs(0, 6)
    after.splice(3, 1)
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 6), after), [
      { op: 'remove', path: '/3' }
    ])
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 6), [msg(99), ...msgs(0, 6)]), [
      { op: 'add', path: '/0', value: msg(99) }
    ])
  })

  it('keeps field-level operations for an element changed while the array shifts', () => {
    // msg 1 is edited in the same event that drops msg 0, so it lands on the
    // index the `remove` names. It must still be diffed against its own old
    // version, not removed and re-added.
    const after = msgs(1, 4)
    after[0].text = 'edited'
    after[2].text = 'edited too'
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 4), after), [
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/text', value: 'edited' },
      { op: 'replace', path: '/2/text', value: 'edited too' },
      { op: 'add', path: '/3', value: msg(4) }
    ])
  })

  it('keeps the patch order when an array that kept its length is edited across indices', () => {
    // As above, but the unchanged last message stops the array counting as
    // a ring, so the alignment's patch is weighed against the positional
    // one before it is emitted. Removes still come first, descending, then
    // the rest by after-index: msg 2's edit (diffed across indices), the
    // two adds, then msg 5's edit at its own index.
    const after = [...msgs(2, 3), msg(9), msg(10), msg(5), msg(6)]
    after[0].text = 'edited'
    after[5].text = 'edited too'
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 7), after), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/text', value: 'edited' },
      { op: 'add', path: '/3', value: msg(9) },
      { op: 'add', path: '/4', value: msg(10) },
      { op: 'replace', path: '/5/text', value: 'edited too' }
    ])
  })

  it('emits the operations of each element diffed across indices once', () => {
    // Weighed against the positional patch too: the operations of the lists
    // that moved up are built first, then emitted list by list. Each list
    // gets its own, not its neighbour's, and the last one is not left out.
    assert.deepStrictEqual(assertRoundTrip([0, [1], [1], 0], [2, 0, [1, 0], [1, 0]]), [
      { op: 'remove', path: '/3' },
      { op: 'add', path: '/0', value: 2 },
      { op: 'add', path: '/2/1', value: 0 },
      { op: 'add', path: '/3/1', value: 0 }
    ])
    assert.deepStrictEqual(assertRoundTrip([1, [2], 2], [0, 1, [2, 1]]), [
      { op: 'remove', path: '/2' },
      { op: 'add', path: '/0', value: 0 },
      { op: 'add', path: '/2/1', value: 1 }
    ])
  })

  it('pairs a changed element with the most similar one in its gap', () => {
    // Deleting msg 2 rewrites the reply right after it; the reply is paired
    // with its old version whichever side of the gap it is on.
    const before = msgs(0, 5)
    const after = msgs(0, 5)
    after.splice(2, 1)
    after[2].text = 'quote removed'
    assert.deepStrictEqual(assertRoundTrip(before, after), [
      { op: 'remove', path: '/2' },
      { op: 'replace', path: '/2/text', value: 'quote removed' }
    ])
    const edited = msgs(0, 5)
    edited[2].text = 'edited'
    edited.splice(3, 1)
    assert.deepStrictEqual(assertRoundTrip(before, edited), [
      { op: 'remove', path: '/3' },
      { op: 'replace', path: '/2/text', value: 'edited' }
    ])
  })

  it('pairs a changed element with its old version past an inserted one', () => {
    const after = msgs(0, 4)
    after[1].text = 'edited'
    after.splice(1, 0, msg(9))
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 4), after), [
      { op: 'add', path: '/1', value: msg(9) },
      { op: 'replace', path: '/2/text', value: 'edited' }
    ])
  })

  it('pairs two unequal primitives next to a removed element', () => {
    // Values other than two objects or two arrays are always alike: `a`
    // is replaced by `B`, and only `b` is removed.
    assert.deepStrictEqual(assertRoundTrip(['a', 'b', 'c', 'd'], ['B', 'c', 'd', 'e']), [
      { op: 'remove', path: '/1' },
      { op: 'replace', path: '/0', value: 'B' },
      { op: 'add', path: '/3', value: 'e' }
    ])
  })

  it('removes and adds an unrelated element that took the slot next to a removed one', () => {
    // Dropping msg 0 while msg 9 replaces msg 1 in one event: msg 9 shares
    // half its fields with msg 1 (`from`, `text`), which is not enough.
    const next = [{ ...msg(9), from: msg(1).from, text: msg(1).text }, msg(2), msg(3)]
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 4), next), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/0', value: next[0] }
    ])
  })

  it('diffs elements replaced in place field by field', () => {
    // As many elements on each side: each is diffed with the one in its
    // place, as index by index, however many of its fields changed.
    const job = (status: string) => ({ payload: 'x'.repeat(2000), status })
    assert.deepStrictEqual(assertRoundTrip({ jobs: [job('pending')] }, { jobs: [job('done')] }), [
      { op: 'replace', path: '/jobs/0/status', value: 'done' }
    ])
    assert.deepStrictEqual(assertRoundTrip({ a: [{ v: 1 }] }, { a: [{ v: 2 }] }), [
      { op: 'replace', path: '/a/0/v', value: 2 }
    ])
    assert.deepStrictEqual(
      asMultiset(assertRoundTrip([{ id: 'm0', text: 'a' }], [{ id: 'm1', text: 'b' }])),
      asMultiset([
        { op: 'replace', path: '/0/id', value: 'm1' },
        { op: 'replace', path: '/0/text', value: 'b' }
      ])
    )
    const edited = { ...msg(1), text: 'edited', updatedDate: 5 }
    assert.deepStrictEqual(
      asMultiset(assertRoundTrip([msg(0), msg(1)], [msg(0), edited])),
      asMultiset([
        { op: 'replace', path: '/1/text', value: 'edited' },
        { op: 'add', path: '/1/updatedDate', value: 5 }
      ])
    )
    const changed = msgs(0, 300).map((m) => ({ ...m, text: 'changed' }))
    assert.deepStrictEqual(
      assertRoundTrip(msgs(0, 300), changed),
      changed.map((_, i) => ({ op: 'replace', path: `/${i}/text`, value: 'changed' }))
    )
  })

  it('pairs an element whose nested array shifted with its old version', () => {
    // Next to a removed element, a room is still its old version when its
    // messages shifted, even though its name changed too.
    const room = (id: string, name: string, start: number) =>
      ({ id, name, messages: msgs(start, 20) })
    assert.deepStrictEqual(
      asMultiset(assertRoundTrip([room('r0', 'x', 100), room('r1', 'a', 0)], [room('r1', 'b', 1)])),
      asMultiset([
        { op: 'remove', path: '/0' },
        { op: 'replace', path: '/0/name', value: 'b' },
        { op: 'remove', path: '/0/messages/0' },
        { op: 'add', path: '/0/messages/19', value: msg(20) }
      ])
    )
    assert.deepStrictEqual(assertRoundTrip([['x'], hashes(0, 5)], [hashes(1, 5)]), [
      { op: 'remove', path: '/0' },
      { op: 'remove', path: '/0/0' },
      { op: 'add', path: '/0/4', value: 'h5' }
    ])
    // A list that gained an item still holds half of its items in order.
    assert.deepStrictEqual(assertRoundTrip([['x'], ['a']], [['a', 'b']]), [
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/0/1', value: 'b' }
    ])
  })

  it('pairs a changed list with the one it shares most items with', () => {
    // It shares enough with both to be paired with either: 2 items of 4
    // with the first, 3 with the second.
    assert.deepStrictEqual(assertRoundTrip([[1, 2, 8, 9], [1, 2, 3, 4]], [[1, 2, 3, 5]]), [
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/3', value: 5 }
    ])
  })

  it('aligns arrays with holes and duplicates', () => {
    const holey: unknown[] = ['a', 'x', 'y']
    delete holey[0]
    assert.deepStrictEqual(assertRoundTrip(holey, ['x', 'y', 'z']), [
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/2', value: 'z' }
    ])
    const prepended: unknown[] = ['b', 'x']
    delete prepended[0]
    assert.deepStrictEqual(assertRoundTrip(['x'], prepended), [
      { op: 'add', path: '/0', value: null }
    ])
    assert.deepStrictEqual(assertRoundTrip([1, 1, 2, 1, 1], [1, 2, 1, 1, 1]), [
      { op: 'remove', path: '/1' },
      { op: 'add', path: '/2', value: 1 }
    ])
    const dup = (n: number) => ({ v: n % 2 })
    const ring = (start: number) => Array.from({ length: 30 }, (_, i) => dup(start + i))
    const patch = assertRoundTrip(ring(0), ring(1))
    assert.deepStrictEqual(patch.map((p) => p.op).sort(), ['add', 'remove'])
  })

  it('returns [] for equal arrays of distinct objects', () => {
    assert.deepStrictEqual(defaultDiff({ messages: msgs(0, 20) }, { messages: msgs(0, 20) }), [])
  })

  it('aligns a ring of large elements that dropped one and appended one', () => {
    // One remove and one add, not every element's values replaced in
    // place, whether the elements differ in a few of their values
    // (documents sharing one large body) or in nearly all of them.
    const doc = (i: number) => ({ ...msg(i), body: Array.from({ length: 20000 }, (_, k) => k) })
    const docs = (start: number) => Array.from({ length: 5 }, (_, k) => doc(start + k))
    assert.deepStrictEqual(assertRoundTrip(docs(0), docs(1)), [
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/4', value: doc(5) }
    ])
    const entry = (i: number) => ({
      kind: 'x',
      data: Object.fromEntries(Array.from({ length: 10000 }, (_, k) => [`k${k}`, i * 1e6 + k]))
    })
    const entries = (start: number) => Array.from({ length: 5 }, (_, k) => entry(start + k))
    const patch = defaultDiff(entries(0), entries(1))
    assert.strictEqual(patch.length, 2)
    assert.deepStrictEqual(patch, [
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/4', value: entry(5) }
    ])
  })

  it('falls back to positional pairing for inputs too costly to align', () => {
    // Reversal and a large array cut down to one element exceed the
    // alignment budget; the patch must stay valid.
    const big = msgs(0, 300)
    const reversed = assertRoundTrip(big, big.slice().reverse())
    // Aligned, it would be 299 removes and 299 adds.
    assert.ok(reversed.every((p) => p.op === 'replace'), 'a reversal is paired by position')
    // 4 field replaces on /0 and 4999 removes, not the 4999 removes that
    // keep msg 2500.
    assert.strictEqual(assertRoundTrip(msgs(0, 5000), [msg(2500)]).length, 4 + 4999)
    // Pairing a gap by similarity compares every element with every other;
    // past a budget, the gap pairs by position instead.
    const run = (i: number) => Array.from({ length: 50 }, (_, k) => i * 50 + k)
    const edited = (i: number) => [...run(i).slice(0, 49), -1]
    assert.deepStrictEqual(assertRoundTrip([run(0), run(1)], [edited(1)]), [
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/49', value: -1 }
    ])
    const runs = Array.from({ length: 16 }, (_, i) => run(i))
    const shifted = Array.from({ length: 15 }, (_, i) => edited(i + 1))
    assert.deepStrictEqual(assertRoundTrip(runs, shifted)[0], { op: 'remove', path: '/15' })
  })

  it('tracks what a log kept when it dropped a batch of entries', () => {
    // The LCS cannot afford these. One operation per message dropped,
    // appended or edited, where pairing by position rewrote every message
    // kept (319 operations for the first).
    const edit = (list: unknown[], i: number) =>
      list.map((m, k) => (k === i ? { ...(m as object), text: 'edited' } : m))
    const drops = (n: number) =>
      Array.from({ length: n }, (_, k) => ({ op: 'remove', path: `/${n - 1 - k}` }))
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 100), msgs(28, 73)), [
      ...drops(28), { op: 'add', path: '/72', value: msg(100) }
    ])
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 200), edit(msgs(100, 101), 60)), [
      ...drops(100),
      { op: 'replace', path: '/60/text', value: 'edited' },
      { op: 'add', path: '/100', value: msg(200) }
    ])
    // Newest first: one prepended, the oldest dropped from the end.
    const newestFirst = (start: number, n: number) => msgs(start, n).reverse()
    assert.deepStrictEqual(assertRoundTrip(newestFirst(0, 200), newestFirst(100, 101)), [
      ...Array.from({ length: 100 }, (_, k) => ({ op: 'remove', path: `/${199 - k}` })),
      { op: 'add', path: '/0', value: msg(200) }
    ])
    // Nothing appended, but the last message edited.
    for (const k of [82, 90, 100]) {
      const kept = 200 - k
      assert.deepStrictEqual(assertRoundTrip(msgs(0, 200), edit(msgs(k, kept), kept - 1)), [
        ...drops(k), { op: 'replace', path: `/${kept - 1}/text`, value: 'edited' }
      ])
    }
    // Entries that repeat are not matched themselves, but by the ones around
    // them: every third one here.
    const entries = (start: number, n: number) =>
      msgs(start, n).map((m) => (m.height % 3 === 0 ? { text: 'joined' } : m))
    assert.strictEqual(assertRoundTrip(entries(0, 200), entries(100, 101)).length, 101)
  })

  it('tracks the kept entries when others moved past them', () => {
    // The longest run in order is kept, not the first one found: the oldest
    // entry kept, 101, moved to the end, past all the others.
    const patch = assertRoundTrip(msgs(0, 200), [...msgs(102, 98), msg(101)])
    assert.deepStrictEqual(patch, [
      ...Array.from({ length: 102 }, (_, k) => ({ op: 'remove', path: `/${101 - k}` })),
      { op: 'add', path: '/98', value: msg(101) }
    ])
  })

  it('takes no longer per character for long entries of one length', () => {
    // V8 hashes strings past 16383 characters by their length alone, which
    // made looking such entries up take quadratic time (see `lookupKey`).
    const time = (length: number) => {
      const doc = 'x'.repeat(length)
      const log = (start: number, n: number) =>
        Array.from({ length: n }, (_, k) => ({ doc, id: 10000 + start + k }))
      const before = log(0, 800)
      const after = log(400, 401)
      const start = performance.now()
      assert.strictEqual(defaultDiff(before, after).length, 401)
      return performance.now() - start
    }
    const short = time(15000)
    // The faster of two, so that one stall of the machine does not fail it.
    const long = Math.min(time(20000), time(20000))
    assert.ok(long < 5 * short + 500, `${long} ms, against ${short} ms for shorter entries`)
  })

  it('tells apart kept entries that JSON writes alike', () => {
    // Past what the LCS affords, entries are looked up by their JSON, which
    // has `null` for `NaN`.
    const log = (start: number, n: number, x: unknown) =>
      msgs(start, n).map((m) => (m.height === 150 ? { ...m, x } : m))
    const patch = assertRoundTrip(log(0, 200, NaN), log(100, 101, null))
    assert.strictEqual(patch.length, 102)
    assert.deepStrictEqual(
      patch.filter((p) => p.op === 'replace'), [{ op: 'replace', path: '/50/x', value: null }]
    )
  })

  it('does not throw for a dropped entry that JSON cannot write', () => {
    // The entry is told apart by its hash and dropped, so the diff need not
    // read the rest of it. The log is then paired by position, as nothing
    // is looked up by its JSON (see `uniqueMatches`).
    const cyclic: Record<string, unknown> = { hash: 'x' }
    cyclic.self = cyclic
    const throwing = { hash: 'x', get text () { throw new Error('unreadable') } }
    // Written as the JSON of an entry in the new log, but it cannot be
    // compared with that entry.
    const hiding: unknown[] = msgs(0, 200)
    hiding[150] = Object.defineProperty(
      { ...msg(-1), get text () { throw new Error('unreadable') } },
      'toJSON', { value: () => msg(-1) }
    )
    const kept = msgs(100, 101)
    kept[50] = msg(-1)
    assert.doesNotThrow(() => defaultDiff(hiding, kept))
    const after = msgs(100, 101).filter((m) => m.height !== 150)
    for (const entry of [cyclic, throwing, { hash: 'x', size: 1n }]) {
      const before: unknown[] = msgs(0, 200)
      before[150] = entry
      const patch = defaultDiff(before, after)
      assert.deepStrictEqual(patch[0], { op: 'remove', path: '/199' })
      assert.strictEqual(patch.filter((p) => p.op === 'remove').length, 100)
    }
  })

  it('pairs a ring by position once too many entries were dropped and appended', () => {
    const assertLimits = (make: (i: number) => unknown, limits: Array<[number, number]>) => {
      const ring = (start: number, n: number) =>
        Array.from({ length: n }, (_, k) => make(start + k))
      for (const [n, k] of limits) {
        const aligned = defaultDiff(ring(0, n), ring(k - 1, n))
        assert.strictEqual(aligned.length, 2 * (k - 1))
        assert.ok(aligned.every((p) => p.op !== 'replace'), `${k - 1} of ${n} aligned`)
        assert.ok(
          defaultDiff(ring(0, n), ring(k, n)).every(
            ({ op, path }) => op === 'replace' && /^\/\d+\/\w+$/.test(path)
          ),
          `${k} of ${n} by position`
        )
      }
    }
    // Those of 20, 100 and 1000 are quoted next to `LCS_BUDGET_PER_ELEMENT`.
    // Past what the LCS affords, messages are matched by their JSON, until
    // more than half of them were replaced.
    assertLimits(msg, [[20, 11], [21, 11], [22, 12], [100, 51], [1000, 501]])
    // What the LCS affords by itself: JSON cannot write a BigInt, so these
    // are only matched by comparing them. The rings of 28 and 114 pin
    // `LCS_BUDGET_BASE`: at 255, 11 of 28 would no longer be aligned, and at
    // 257, 17 of 114 would be.
    assertLimits(
      (i) => ({ ...msg(i), size: 1n }),
      [[20, 11], [28, 12], [100, 17], [114, 17], [1000, 46]]
    )
    // The same for elements that share a large part ahead of their ids:
    // comparing them costs the alignment no more than comparing messages.
    const job = (i: number) =>
      ({ payload: Array.from({ length: 300 }, (_, k) => k), id: BigInt(i) })
    const jobs = (start: number) => Array.from({ length: 100 }, (_, k) => job(start + k))
    assert.strictEqual(defaultDiff(jobs(0), jobs(1)).length, 2)
    const alignedJobs = defaultDiff(jobs(0), jobs(16))
    assert.strictEqual(alignedJobs.length, 2 * 16)
    assert.ok(alignedJobs.every((p) => p.op !== 'replace'), '16 of 100 jobs aligned')
    assert.deepStrictEqual(
      defaultDiff(jobs(0), jobs(17)),
      jobs(17).map((j, k) => ({ op: 'replace', path: `/${k}/id`, value: j.id }))
    )
  })

  it('pairs a reversed array of messages by position from 12 of them', () => {
    // Messages, not numbers or strings: those are paired by position in
    // shorter arrays too, as one `replace` each is fewer operations than
    // the alignment's removes and adds.
    const aligned = assertRoundTrip(msgs(0, 11), msgs(0, 11).reverse())
    assert.strictEqual(aligned.length, 2 * 10)
    assert.ok(aligned.every((p) => p.op !== 'replace'), '11 aligned')
    // From 12 the LCS gives up, and the one match in order is too few for
    // `uniqueMatches`. 4 fields each, but for 4 messages that land on one
    // with their `from`.
    const byPosition = assertRoundTrip(msgs(0, 12), msgs(0, 12).reverse())
    assert.strictEqual(byPosition.length, 12 * 4 - 4)
    assert.ok(byPosition.every((p) => p.op === 'replace'), '12 by position')
  })

  it('pairs a gap by position past 256 before x after elements', () => {
    // One message, edited, with many new ones inserted ahead of it.
    const edited = { ...msg(0), text: 'edited' }
    const replaces = (inserted: number) =>
      assertRoundTrip([msg(0)], [...msgs(100, inserted), edited])
        .filter((p) => p.op === 'replace').map((p) => p.path)
    assert.deepStrictEqual(replaces(255), ['/255/text'])
    assert.deepStrictEqual(replaces(256).sort(), ['/0/from', '/0/hash', '/0/height', '/0/text'])
  })

  it('pairs an edited record with its old version next to a removed one, however large', () => {
    // The pairing budget grows with the values of the removed record too,
    // so comparing the two stays within it. Diffed with the removed record
    // instead, every field would be replaced.
    const record = (id: number, text: string, n: number) => {
      const r: Record<string, unknown> = { id }
      for (let i = 0; i < n; i++) r[`f${i}`] = `${id}.${i}`
      r.text = text
      return r
    }
    for (const n of [510, 511, 1000]) {
      assert.deepStrictEqual(
        assertRoundTrip([record(0, 'a', n), record(1, 'a', n)], [record(1, 'b', n)]),
        [{ op: 'remove', path: '/0' }, { op: 'replace', path: '/0/text', value: 'b' }],
        `${n} fields`
      )
    }
  })

  it('pairs a gap by position once its elements are too large to compare', () => {
    // `PAIRING_BUDGET_*`: two edited records of 512 fields next to a removed
    // one are paired with their old versions; of 513, each is diffed with
    // the record in its place.
    const record = (id: number, text: string, n: number) => {
      const r: Record<string, unknown> = { id }
      for (let i = 0; i < n; i++) r[`f${i}`] = `v${i}`
      r.text = text
      return r
    }
    const diff = (n: number) => assertRoundTrip(
      [record(0, 'a', n), record(1, 'a', n), record(2, 'a', n)],
      [record(1, 'b', n), record(2, 'b', n)]
    )
    assert.deepStrictEqual(diff(512), [
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/text', value: 'b' },
      { op: 'replace', path: '/1/text', value: 'b' }
    ])
    assert.deepStrictEqual(asMultiset(diff(513)), asMultiset([
      { op: 'remove', path: '/2' },
      { op: 'replace', path: '/0/id', value: 1 },
      { op: 'replace', path: '/0/text', value: 'b' },
      { op: 'replace', path: '/1/id', value: 2 },
      { op: 'replace', path: '/1/text', value: 'b' }
    ]))
  })

  it('pairs a gap of lists by position once they are too long to compare', () => {
    // The same for lists, which `pairWeight` aligns: it charges every
    // element of both, then what the alignment compares. An edited list of
    // 1008 numbers next to two removed ones is paired with its old version;
    // one of 1009 is diffed with the first removed one.
    const run = (i: number, n: number) => Array.from({ length: n }, (_, k) => i * n + k)
    const edited = (n: number) => [...run(2, n).slice(0, n - 1), -1]
    const diff = (n: number) => assertRoundTrip([run(0, n), run(1, n), run(2, n)], [edited(n)])
    assert.deepStrictEqual(diff(1008), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/1007', value: -1 }
    ])
    assert.deepStrictEqual(diff(1009), [
      { op: 'remove', path: '/2' },
      { op: 'remove', path: '/1' },
      ...edited(1009).map((value, k) => ({ op: 'replace', path: `/0/${k}`, value }))
    ])
  })

  it('keeps in-place edits in place in arrays of repeated values', () => {
    // Aligning can match an edited element with an equal neighbour, which
    // would record each edit as a remove and an add.
    assert.deepStrictEqual(
      assertRoundTrip([1, 0, 0, 1, 0, 0, 0, 0, 0, 0], [1, 1, 0, 1, 1, 0, 0, 0, 0, 0]),
      [{ op: 'replace', path: '/1', value: 1 }, { op: 'replace', path: '/4', value: 1 }]
    )
    const todos = (done: number[]) => done.map((d) => ({ title: 'todo', done: d === 1 }))
    assert.deepStrictEqual(assertRoundTrip(todos([1, 0, 0, 1, 0, 0]), todos([1, 1, 0, 1, 1, 0])), [
      { op: 'replace', path: '/1/done', value: true },
      { op: 'replace', path: '/4/done', value: true }
    ])
    // Not when pairing by position rewrites more: a short ring that dropped
    // and appended most of its messages still gets removes and adds.
    assert.deepStrictEqual(assertRoundTrip(msgs(0, 3), msgs(2, 3)), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/1', value: msg(3) },
      { op: 'add', path: '/2', value: msg(4) }
    ])
    // Nor when the fields that differ hold nested ones: pairing this ring
    // by position would replace 50 fields of `data` per record.
    const record = (i: number) => ({
      kind: 'entry',
      data: Object.fromEntries(Array.from({ length: 50 }, (_, k) => [`f${k}`, `${i}.${k}`]))
    })
    assert.deepStrictEqual(assertRoundTrip([0, 1, 2].map(record), [2, 3, 4].map(record)), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/1', value: record(3) },
      { op: 'add', path: '/2', value: record(4) }
    ])
  })

  it('takes an array for a ring only if every match shifted by the same offset', () => {
    // Changed at both ends, with an object as last match, like a ring; but
    // the object moved from index 3 to 2, and `0` from 0 to 1. So the
    // shorter patch is kept, not the alignment's 2 removes and 2 adds.
    assert.deepStrictEqual(assertRoundTrip([0, 0, 2, { v: 0 }], [1, 0, { v: 0 }, 2]), [
      { op: 'replace', path: '/0', value: 1 },
      { op: 'replace', path: '/2', value: { v: 0 } },
      { op: 'replace', path: '/3', value: 2 }
    ])
  })

  it('counts every item by which nested lists differ in length when pairing by position', () => {
    // Paired by position, each thread would be diffed with the one in its
    // place, with an `add` or a `remove` per item by which their lengths
    // differ: 153 operations, where the alignment takes 4.
    const thread = (items: number[]) => ({ type: 'thread', items })
    const before = [[0], range(1, 10), range(200, 11), range(100, 51)].map(thread)
    const after = [[0], range(100, 51), range(300, 41), range(400, 61)].map(thread)
    assert.deepStrictEqual(assertRoundTrip(before, after), [
      { op: 'remove', path: '/2' },
      { op: 'remove', path: '/1' },
      { op: 'add', path: '/2', value: after[2] },
      { op: 'add', path: '/3', value: after[3] }
    ])
    // Also when the shorter one is a prefix of the longer: paired by
    // position, these grown threads would take 8 `add`s.
    const grown = [[0], [1], range(1, 5), range(1, 9)].map(thread)
    assert.deepStrictEqual(assertRoundTrip(grown.slice(0, 3), [grown[0], ...grown.slice(2)]), [
      { op: 'remove', path: '/1' },
      { op: 'add', path: '/2', value: grown[3] }
    ])
    // An element the alignment diffs in place too costs the same either
    // way and counts on neither side. Counted only when pairing by position,
    // `[1, 0, 1]` -> `[]` would make that 4 operations against 2, and the
    // alignment would remove `[]` and add `[3]`: 5 operations instead of 4.
    const lists = [[], [], [2, 2, 1], [], [], [1, 0, 1]]
    assert.deepStrictEqual(assertRoundTrip(lists, [[3], [], [2, 2, 1], [], [], []]), [
      { op: 'add', path: '/0/0', value: 3 },
      { op: 'remove', path: '/5/2' },
      { op: 'remove', path: '/5/1' },
      { op: 'remove', path: '/5/0' }
    ])
    // Counted on one side only, the two replaced here would make pairing
    // by position look cheaper: 5 operations instead of 4.
    assert.deepStrictEqual(assertRoundTrip([1, 2, 3, 4, 5, 6], [7, 8, 4, 5, 9, 6]), [
      { op: 'remove', path: '/2' },
      { op: 'replace', path: '/0', value: 7 },
      { op: 'replace', path: '/1', value: 8 },
      { op: 'add', path: '/4', value: 9 }
    ])
    // Only a position the alignment diffs at that same index counts on
    // neither side: here it pairs 1 with 1 two places away, which counts.
    assert.deepStrictEqual(assertRoundTrip([1, 0, 3, 2, 4, 0], [0, 0, 1, 2, 3, 4]), [
      { op: 'replace', path: '/0', value: 0 },
      { op: 'replace', path: '/2', value: 1 },
      { op: 'replace', path: '/4', value: 3 },
      { op: 'replace', path: '/5', value: 4 }
    ])
  })

  it('counts the items nested lists of other lengths do not share when pairing by position', () => {
    // Each list here is one item longer or shorter than the one in its
    // place, but shares no item with it. Counted by their difference in
    // length alone, each pair would look one operation apart, and the array
    // would be paired by position, rewriting every item of every list: 19
    // operations, where the alignment takes 9.
    const record = (edited: number) => ({
      id: 'x',
      ...Object.fromEntries(range(0, 6).map((j) => [`f${j}`, j < edited ? `new${j}` : `v${j}`]))
    })
    const shape = (item: (i: number) => unknown) => {
      const list = (lo: number, n: number) => range(lo, n).map(item)
      return [
        ['head', record(0), list(1000, 3), list(2000, 3), list(3000, 4), list(4000, 3)],
        ['head', record(3), list(5000, 4), list(3000, 4), list(6000, 3), list(7000, 4)]
      ]
    }
    const [before, after] = shape((i) => i)
    const patch = assertRoundTrip(before, after)
    const removes = [5, 3, 2].map((i) => ({ op: 'remove', path: `/${i}` }))
    // Applying the patch does not check that all of them come first.
    assert.deepStrictEqual(patch.slice(0, 3), removes)
    assert.deepStrictEqual(asMultiset(patch), asMultiset([
      ...removes,
      { op: 'replace', path: '/1/f0', value: 'new0' },
      { op: 'replace', path: '/1/f1', value: 'new1' },
      { op: 'replace', path: '/1/f2', value: 'new2' },
      { op: 'add', path: '/2', value: range(5000, 4) },
      { op: 'add', path: '/4', value: range(6000, 3) },
      { op: 'add', path: '/5', value: range(7000, 4) }
    ]))
    // Whatever the items: objects, strings in them, arrays, fractions.
    const items = [
      (i: number) => ({ id: i }),
      (i: number) => ({ id: `u${i}` }),
      (i: number) => [i, `s${i}`],
      (i: number) => ({ x: i / 1e5 })
    ]
    for (const item of items) {
      const [b, a] = shape(item)
      assert.strictEqual(assertRoundTrip(b, a).length, 9)
    }
    // With the record unchanged too, only lists change: [r, A1, A2, M, B1]
    // -> [r, C1, M, C2, C3]. Paired by position, every list but M would be
    // rewritten: 16 operations, where the alignment takes 6.
    const lists = [record(0), range(1000, 3), range(2000, 3), range(3000, 4), range(4000, 3)]
    const moved = [record(0), range(5000, 4), range(3000, 4), range(6000, 3), range(7000, 4)]
    assert.deepStrictEqual(assertRoundTrip(lists, moved), [
      { op: 'remove', path: '/4' },
      { op: 'remove', path: '/2' },
      { op: 'remove', path: '/1' },
      { op: 'add', path: '/1', value: range(5000, 4) },
      { op: 'add', path: '/3', value: range(6000, 3) },
      { op: 'add', path: '/4', value: range(7000, 4) }
    ])
  })

  it('counts each item one nested list lacks of the other, whichever side grew', () => {
    // Paired by position, [] -> [60, 61, 62] takes 3 operations and [0] ->
    // [51, 50] 2, so the alignment (4 operations) wins, which it does not if
    // only the items the before side lacks (or only the after side) count.
    assert.strictEqual(assertRoundTrip(
      [[40, 41], [], [0, 1], 0], [[], [], [60, 61, 62], 0]
    ).length, 4)
    assert.strictEqual(assertRoundTrip(
      [[0], [0, 1], [0], [60, 61]], [[51, 50], [0, 1, 2], [0], [0]]
    ).length, 4)
    // However many items differ: [] -> [0, 1, 2, 3, 4] counts 5, not 2 or 3.
    assert.strictEqual(assertRoundTrip(
      [[0, 1], [], [0], 'n'], ['n', [0, 1, 2, 3, 4], [], []]
    ).length, 6)
    assert.strictEqual(assertRoundTrip(
      ['m', [40, 41], [0], [70, 71, 72, 73, 74], 'n'], ['n', 'm', [], [], [71, 70]]
    ).length, 8)
    // Items the lists share do not count, nor does their length: these two
    // swapped places, and pairing by position adds and removes one item.
    assert.deepStrictEqual(assertRoundTrip(
      ['m', [0, 1, 2], 'm', [0, 1, 2, 3]], ['m', [0, 1, 2, 3], 'm', [0, 1, 2]]
    ), [
      { op: 'add', path: '/1/3', value: 3 },
      { op: 'remove', path: '/3/3' }
    ])
  })

  it('matches the items of nested lists as JSON has them when pairing by position', () => {
    // Items equal as JSON match whatever their key order, keys holding
    // `undefined` or -0. Otherwise these lists would look further apart than
    // they are, and the array would be aligned instead: in one more
    // operation, or live in another patch than that of the JSON copies.
    const item = (id: number, v: number) => ({ id, v })
    assertDiffsAsJSON(
      [[item(0, 0)], [item(0, 0)], [item(0, 0), item(1, 1), item(2, 0)], 0],
      [0, [], [{ v: 1, id: 1 }, { v: 0, id: 0 }], []],
      [
        { op: 'replace', path: '/0', value: 0 },
        { op: 'remove', path: '/1/0' },
        { op: 'remove', path: '/2/0' },
        { op: 'replace', path: '/2/1/id', value: 0 },
        { op: 'replace', path: '/3', value: [] }
      ]
    )
    // Pairing this one by position takes 8 operations too, so it keeps the
    // alignment, in its JSON copy as well.
    const u = (n: number) => ({ id: `u${n}` })
    assertDiffsAsJSON(
      ['m', [], [], [], [2, 1, 0].map((n) => ({ ...u(n), x: undefined })), []],
      [[], 'm', [u(0)], [], [u(0), u(1)], [u(0), u(1)]],
      [
        { op: 'remove', path: '/5' },
        { op: 'remove', path: '/4' },
        { op: 'remove', path: '/3' },
        { op: 'remove', path: '/2' },
        { op: 'add', path: '/0', value: [] },
        { op: 'add', path: '/2', value: [u(0)] },
        { op: 'add', path: '/4', value: [u(0), u(1)] },
        { op: 'add', path: '/5', value: [u(0), u(1)] }
      ]
    )
    const five = () => [0, 1, 2, 3, 4]
    assertDiffsAsJSON(
      [[1, 2, 3, 4, 5, 0], five(), [1, 2, 3, 4, 5, 6, 7, -0], [], [], 0],
      [five(), five(), five(), [0], [0], 0],
      [
        { op: 'remove', path: '/0/5' },
        { op: 'remove', path: '/0/4' },
        { op: 'add', path: '/0/0', value: 0 },
        { op: 'remove', path: '/2/7' },
        { op: 'remove', path: '/2/6' },
        { op: 'remove', path: '/2/5' },
        { op: 'remove', path: '/2/4' },
        { op: 'add', path: '/2/0', value: 0 },
        { op: 'add', path: '/3/0', value: 0 },
        { op: 'add', path: '/4/0', value: 0 }
      ]
    )
  })

  it('pairs by position when that is shorter than an alignment diffing records across indices', () => {
    // The alignment pairs the record with its edited version one place
    // away (3 operations) and takes 6 more for the lists around it, where
    // pairing by position takes 8 operations.
    const record = (edited: number) => ({
      id: 'r',
      ...Object.fromEntries(
        [0, 1, 2, 3, 4, 5, 6, 7].map((j) => [`f${j}`, j < edited ? `n${j}` : j])
      )
    })
    assert.deepStrictEqual(assertRoundTrip(
      ['h', record(0), [100], [200], [300, 301], [400]],
      ['h', [500, 501], record(3), [300, 301], [600], [700, 701]]
    ), [
      { op: 'replace', path: '/1', value: [500, 501] },
      { op: 'replace', path: '/2', value: record(3) },
      { op: 'replace', path: '/3/0', value: 300 },
      { op: 'add', path: '/3/1', value: 301 },
      { op: 'remove', path: '/4/1' },
      { op: 'replace', path: '/4/0', value: 600 },
      { op: 'replace', path: '/5/0', value: 700 },
      { op: 'add', path: '/5/1', value: 701 }
    ])
  })

  it('keeps the alignment\'s patch for arrays inside the patches it compares', () => {
    // Inside the two patches compared for an array (pairing it by position
    // or not), an array that kept its length is not decided again: it gets
    // the alignment's patch, so the comparison never nests. `inCandidate`
    // diffs `before` -> `after` there, in a record that the array holding it
    // pairs across indices (pairing that one by position would take 64
    // operations), and returns the operations within the record's list.
    const inCandidate = (before: unknown, after: unknown): JournalPatch[] => {
      const outer = assertRoundTrip(
        [{ id: 'gone' }, 'z', { id: 'room', list: before, ...keys('g') }],
        ['z', { id: 'room', list: after, ...keys('g') }, { id: 'new', ...keys('h') }]
      )
      assert.deepStrictEqual(outer[0], { op: 'remove', path: '/0' })
      assert.deepStrictEqual(outer.at(-1), { op: 'add', path: '/2', value: { id: 'new', ...keys('h') } })
      return outer.slice(1, -1).map((o) => {
        assert.ok(o.path.startsWith('/1/list/'), o.path)
        return { ...o, path: o.path.slice('/1/list'.length) }
      })
    }
    // Where the alignment's patch is the shorter one, the array gets the
    // same patch there as on its own.
    const sameInCandidate = (before: unknown, after: unknown, ops: number) => {
      const patch = assertRoundTrip(before, after)
      assert.strictEqual(patch.length, ops)
      assert.deepStrictEqual(inCandidate(before, after), patch)
    }
    // The counting example of the docs: 3 removes and 3 adds, or 28
    // operations by position, with list items differing only in a value
    // nested in them, in key names, in the middle of a string, by a boolean.
    const counting = (item: (n: number) => unknown) => [
      ['x', [1, 2, 3], [4, 5, 6], [7, 8, 9, 10], [11, 12, 13]],
      ['x', [14, 15, 16, 17], [7, 8, 9, 10], [18, 19, 20], [21, 22, 23, 24]]
    ].map((arr) => arr.map((x) => (Array.isArray(x) ? x.map(item) : x)))
    const items = [
      (n: number) => ({ p: [n] }),
      (n: number) => ({ p: { n } }),
      (n: number) => [[n]],
      (n: number) => ({ [`k${n}`]: 1 }),
      (n: number) => ({ s: `prefix${String(n).padStart(4, '0')}suffix` })
    ]
    for (const item of items) {
      const [before, after] = counting(item)
      sameInCandidate(before, after, 6)
    }
    const flags = (b: boolean, n: number) => Array.from({ length: n }, () => ({ id: 0, b }))
    sameInCandidate(
      ['x', flags(false, 3), flags(false, 3), flags(true, 4), flags(false, 3)],
      ['x', flags(true, 4), flags(true, 4), flags(true, 3), flags(true, 4)],
      6
    )
    // By position, each reversed list here would be rewritten: 30
    // operations where the alignment takes 9.
    const record = (edited: number) => ({
      id: 'x', ...Object.fromEntries(range(0, 6).map((j) => [`f${j}`, j < edited ? `n${j}` : j]))
    })
    const rev = (xs: number[]) => xs.slice().reverse()
    const [A, B, D] = [range(1000, 4), range(2000, 4), range(4000, 4)]
    const C = [...rev(B), 9999]
    sameInCandidate(
      ['head', record(0), A, B, C, D],
      ['head', record(3), [...rev(A), 8888], C, rev(C).slice(1), [...rev(D), 7777]],
      9
    )
    sameInCandidate(['m', [1, 1, 3, 2], [3, 4], [0, 4]], [[1, 1, 2, 3, 2], [3, 3, 3], [1, 4], 'm'], 6)
    sameInCandidate(
      [[1, 0, 2, 0, 2], [3, 1, 3, 3, 2, 0], [0, 0, 4, 4], 'm'],
      [[3, 1, 3, 3, 2, 0], [1, 3, 4, 3, 2, 0, 3], 'm', [1, 0, 2, 0, 2]],
      8
    )
    // Where pairing by position is shorter, the array is paired by position
    // on its own, and keeps the alignment's patch inside: 2 replaces, or 2
    // removes and 2 adds.
    assert.deepStrictEqual(assertRoundTrip([1, 0, 0, 1, 0], [1, 1, 0, 1, 1]), [
      { op: 'replace', path: '/1', value: 1 },
      { op: 'replace', path: '/4', value: 1 }
    ])
    assert.deepStrictEqual(inCandidate([1, 0, 0, 1, 0], [1, 1, 0, 1, 1]), [
      { op: 'remove', path: '/2' },
      { op: 'remove', path: '/1' },
      { op: 'add', path: '/3', value: 1 },
      { op: 'add', path: '/4', value: 1 }
    ])
    // Lists the alignment diffs across indices: 9 operations by position,
    // 11 aligned.
    const lists = [[], [13, 6], 'm', [18, 12, 5, 0, 4], 'm', [19, 12, 7, 2, 9]]
    const moved = ['m', [11], 'm', [18, 12, 5, 0, 4], [], [13, 6]]
    assert.strictEqual(assertRoundTrip(lists, moved).length, 9)
    assert.deepStrictEqual(inCandidate(lists, moved), [
      { op: 'remove', path: '/5' },
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' },
      { op: 'remove', path: '/1/4' },
      { op: 'remove', path: '/1/3' },
      { op: 'remove', path: '/1/2' },
      { op: 'remove', path: '/1/1' },
      { op: 'replace', path: '/1/0', value: 11 },
      { op: 'add', path: '/3', value: [18, 12, 5, 0, 4] },
      { op: 'add', path: '/4', value: [] },
      { op: 'add', path: '/5', value: [13, 6] }
    ])
    // A list of another length diffed across indices: 4 by position, 5
    // aligned; lists holding an item more than once: 4 by position, 6
    // aligned.
    assert.strictEqual(assertRoundTrip(['m', [1], 'm', [0]], [[1, 1, 1], 'm', [2, 2, 2], 'm']).length, 4)
    assert.deepStrictEqual(inCandidate(['m', [1], 'm', [0]], [[1, 1, 1], 'm', [2, 2, 2], 'm']), [
      { op: 'remove', path: '/3' },
      { op: 'add', path: '/0', value: [1, 1, 1] },
      { op: 'replace', path: '/2/0', value: 2 },
      { op: 'add', path: '/2/1', value: 2 },
      { op: 'add', path: '/2/2', value: 2 }
    ])
    assert.strictEqual(assertRoundTrip([[0], 'm', [0, 1, 3, 0], 'm'], ['m', [3, 3, 1], 'm', [1]]).length, 4)
    assert.deepStrictEqual(inCandidate([[0], 'm', [0, 1, 3, 0], 'm'], ['m', [3, 3, 1], 'm', [1]]), [
      { op: 'remove', path: '/0' },
      { op: 'remove', path: '/1/1' },
      { op: 'remove', path: '/1/0' },
      { op: 'replace', path: '/1/1', value: 3 },
      { op: 'add', path: '/1/2', value: 1 },
      { op: 'add', path: '/3', value: [1] }
    ])
    // An element the alignment diffs at its own index is diffed outside the
    // two patches, once the choice is made, so the arrays in it are decided:
    // here the list of the record, paired by position, whether the array
    // holding the record keeps the alignment or is paired by position.
    const own = (list: number[]) => ({ id: 'own', list })
    assert.deepStrictEqual(assertRoundTrip(
      ['p', own([1, 0, 0, 1, 0]), 'q', 'r', 's'],
      ['p', own([1, 1, 0, 1, 1]), 'q', 's', 't']
    ), [
      { op: 'remove', path: '/3' },
      { op: 'replace', path: '/1/list/1', value: 1 },
      { op: 'replace', path: '/1/list/4', value: 1 },
      { op: 'add', path: '/4', value: 't' }
    ])
    assert.deepStrictEqual(assertRoundTrip(
      [1, 0, 0, 1, 0, own([1, 0, 0, 1, 0])],
      [1, 1, 0, 1, 1, own([1, 1, 0, 1, 1])]
    ), [
      { op: 'replace', path: '/1', value: 1 },
      { op: 'replace', path: '/4', value: 1 },
      { op: 'replace', path: '/5/list/1', value: 1 },
      { op: 'replace', path: '/5/list/4', value: 1 }
    ])
  })

  it('keeps the alignment\'s patch inside the patches it compares whatever the list items', () => {
    // Inside the patches compared for an outer array, lists of items that
    // differ only in the middle of long strings, in one of many values or
    // in one of many fields keep the alignment's patch: a few operations,
    // not a patch growing with the lists (as when such lists were decided
    // there by counting their items). A record whose list X became X2
    // moved one place.
    const fields = range(0, 129).map((k) => `f${k}`)
    const kinds: Array<(i: number) => unknown> = [
      (i: number) => 'x'.repeat(40) + String(i).padStart(8, '0') + 'y'.repeat(40),
      (i: number) => [...range(0, 290), i],
      (i: number) => ({ id: i, ...Object.fromEntries(fields.map((f) => [f, 0])) })
    ]
    for (const item of kinds) {
      const list = (lo: number, n: number) => range(lo, n).map(item)
      const X = [list(9900, 11), list(100, 10), 'N', 't']
      const X2 = [[...list(100, 10), item(9000), item(9001)], 'N', 'u', 't']
      assert.strictEqual(assertRoundTrip(X, X2).length, 4)
      assert.strictEqual(assertRoundTrip(
        ['h', { id: 'a', tag: 1, list: X }, { id: 'a', tag: 2, list: X }, 'M', 'z'],
        ['h', { id: 'a', tag: 2, list: X2 }, 'M', 'c', 'z']
      ).length, 6)
    }
    // A list holding 5 records of 50 fields next to one holding 6 others
    // (`P` and `Q`), in a record moved one place: 14 operations, where
    // pairing the list by position rewrote every field of 5 records.
    const rec = (tag: string, id: number) => ({
      id, ...Object.fromEntries(range(0, 50).map((j) => [`f${j}`, `${tag}${j}`]))
    })
    const P = range(0, 5).map((i) => rec('p', i))
    const Q = range(0, 6).map((i) => rec('q', i))
    const X = Object.fromEntries(range(0, 10).map((j) => [`x${j}`, j]))
    const X2 = Object.fromEntries(range(0, 10).map((j) => [`x${j}`, -j - 1]))
    const inRoom = (before: unknown, after: unknown) => assertRoundTrip(
      [{ id: 'gone', ...keys('x') }, 'z', { id: 'room', list: before, ...keys('g') }],
      ['z', { id: 'room', list: after, ...keys('g') }, { id: 'new', ...keys('h') }]
    )
    assert.strictEqual(inRoom(['h', P, Q, X, 'n'], ['h', Q, X2, 'n', 'r1']).length, 14)
    // Lists of strings differing only in their middle next to a record
    // edited in 9 fields, in the same record: 17 operations, where
    // pairing two of the lists by position rewrote their items.
    const mid = (n: number) => 'x'.repeat(40) + String(n).padStart(8, '0') + 'y'.repeat(40)
    const strings = (lo: number, n: number) => range(lo, n).map(mid)
    const edited = (e: number) => ({
      id: 'x', ...Object.fromEntries(range(0, 20).map((j) => [`f${j}`, j < e ? `new${j}` : `v${j}`]))
    })
    const M = strings(3000, 6)
    assert.strictEqual(inRoom(
      ['head', edited(0), strings(1000, 5), strings(2000, 5), M, strings(4000, 5)],
      ['head', edited(9), strings(5000, 6), M, strings(6000, 5), strings(7000, 6)]
    ).length, 17)
  })

  it('builds the positional patch of an array whatever a count of it by position says', () => {
    // Counted index by index, the rotated list would take 20 operations,
    // and the alignment takes 22: removing the first record and diffing
    // the second with the new one across indices. Pairing by position
    // takes 7, aligning the rotated list.
    const LA = Array.from({ length: 20 }, (_, i) => i)
    const LB = Array.from({ length: 20 }, (_, i) => 100 + i)
    assert.deepStrictEqual(asMultiset(assertRoundTrip(
      [{ id: 2, a: 2, b: 2, list: [...LB.slice(1), LB[0]] }, { id: 1, a: 1, b: 1, list: LA }, 'k'],
      [{ id: 1, a: 1, b: 1, list: LB }, 'k', 'w']
    )), asMultiset([
      { op: 'replace', path: '/0/id', value: 1 },
      { op: 'replace', path: '/0/a', value: 1 },
      { op: 'replace', path: '/0/b', value: 1 },
      { op: 'remove', path: '/0/list/19' },
      { op: 'add', path: '/0/list/0', value: 100 },
      { op: 'replace', path: '/1', value: 'k' },
      { op: 'replace', path: '/2', value: 'w' }
    ]))
  })

  it('reads each value a bounded number of times whatever the depth of the arrays it compares', () => {
    // Each level holds two records of S fields that moved one place, each
    // next to its edited copy, and the next level: the alignment diffs the
    // copies across indices, pairing by position diffs every record with
    // another one and the next level by position. Comparing the two patches
    // at each level, within each other, would read the values of a level
    // about once more per level above it.
    const S = 100
    let reads = 0
    const record = (tag: string, change = -1) => {
      const o = {}
      for (let j = 0; j < S; j++) {
        const v = j === change ? `${tag}!` : `${tag}${j}`
        Object.defineProperty(o, `k${j}`, { enumerable: true, get: () => { reads++; return v } })
      }
      return o
    }
    const readsPerValue = (depth: number) => {
      let before: unknown = { leaf: 0 }
      let after: unknown = { leaf: 1 }
      for (let d = 0; d < depth; d++) {
        const [m, n] = [record(`${d}m`), record(`${d}n`)]
        before = ['h', { next: before }, record(`${d}m`, 0), m, record(`${d}n`, 1), n]
        after = ['h', { next: after }, m, record(`${d}m`, 2), n, record(`${d}n`, 3)]
      }
      reads = 0
      defaultDiff(before, after)
      return reads / (depth * 6 * S)
    }
    const perValue = [10, 20, 40].map(readsPerValue)
    assert.ok(perValue.every((r) => r < 6), `${perValue} reads per value at depths 10, 20, 40`)
    assert.ok(perValue[2] < 1.25 * perValue[0], `${perValue} reads per value at depths 10, 20, 40`)
  })

  it('compares the patches without compounding the work with depth', () => {
    // Arrays that keep their length, nested 4 and 8 deep, 2 in each:
    // pairing each by position diffs its first nested array with the
    // second one's new version, and aligning it diffs each with its own.
    // Deciding the arrays inside those patches by comparing two patches too
    // would compound with depth: about 86 times as many reads at depth 8 as
    // at depth 4, instead of the 16 times that its number of leaves explains.
    let reads = 0
    const leaf = (v: number) => Object.defineProperty({ id: 'L', w: v }, 'v', {
      enumerable: true,
      get: () => { reads++; return v }
    })
    const tree = (depth: number): [unknown, unknown] => {
      if (depth === 0) return [leaf(0), leaf(1)]
      const [lb, la] = tree(depth - 1)
      const [rb, ra] = tree(depth - 1)
      return [['s', 'm0', lb, rb, 'm1'], ['m0', la, ra, 'm1', 't']]
    }
    const readsAt = (depth: number) => {
      const [before, after] = tree(depth)
      reads = 0
      defaultDiff(before, after)
      return reads
    }
    const [shallow, deep] = [readsAt(4), readsAt(8)]
    assert.ok(deep < 24 * shallow, `${deep} reads at depth 8, ${shallow} at depth 4`)
  })

  it('stops pairing by position once that patch is as long as the alignment\'s', () => {
    // A list of records shifted by one between unchanged ends: the
    // alignment removes the first record and adds the last, and pairing by
    // position would diff every record with the next one. Built only until
    // it is as long as the alignment's, that patch reads a few records
    // whatever the length of the list; built in full, it would read every
    // value of the list twice.
    let reads = 0
    const record = (i: number) => {
      const o = {}
      for (let j = 0; j < 4; j++) {
        const v = `${i}-${j}`
        Object.defineProperty(o, `k${j}`, { enumerable: true, get: () => { reads++; return v } })
      }
      return o
    }
    const readsAt = (n: number) => {
      const records = Array.from({ length: n + 1 }, (_, i) => record(i))
      reads = 0
      const patch = defaultDiff(['a', ...records.slice(0, n), 'z'], ['a', ...records.slice(1), 'z'])
      const count = reads
      assert.deepStrictEqual(patch.map((p) => `${p.op} ${p.path}`), ['remove /1', `add /${n}`])
      return count
    }
    const [short, long] = [readsAt(100), readsAt(2000)]
    assert.ok(long <= short && long < 100, `${long} reads for 2000 records, ${short} for 100`)
  })

  it('raises no redacted-change marker in list items it does not change', () => {
    // Pairing the lists by position would rewrite their items, the
    // redacted ones too, marking a hidden change where there is none: the
    // items differ only in values nested in them.
    const record = (edited: number) => ({
      id: 'x',
      ...Object.fromEntries([0, 1, 2, 3, 4, 5].map((j) => [`f${j}`, j < edited ? `n${j}` : j]))
    })
    const items = (lo: number, n: number) => Array.from({ length: n }, (_, i) => ({
      secret: `s${lo + i}`, from: 'alice', p: [lo + i]
    }))
    const before = {
      list: ['head', record(0), items(10, 2), items(20, 2), items(30, 3), items(40, 2)]
    }
    const after = {
      list: ['head', record(3), items(50, 3), items(30, 3), items(60, 2), items(70, 3)]
    }
    const redactions = [{ path: 'list.*.*.secret', redact: () => '[R]' }]
    const beforeSites: RedactionSiteMap = new Map()
    const afterSites: RedactionSiteMap = new Map()
    const b = applyRedactions(before, redactions, 'c', beforeSites)
    const a = applyRedactions(after, redactions, 'c', afterSites)
    const patch = synthesizeRedactedChangeOps(assertRoundTrip(b, a), beforeSites, afterSites, a)
    assert.strictEqual(patch.length, 9)
    assert.deepStrictEqual(patch.filter((o) => o.redacted), [])
  })

  it('pairs an element holding empty objects with its edited version next to a removed one', () => {
    // Empty objects nested in the two count as alike, as JSON has them.
    assert.deepStrictEqual(assertRoundTrip(
      [{ id: 0 }, { e: {}, f: {}, x: 1 }], [{ e: {}, f: {}, x: 2 }]
    ), [
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/x', value: 2 }
    ])
  })

  it('aligns and pairs elements as JSON has them, a key holding undefined absent', () => {
    // Chelonia records an event on a JSON copy of the previous state, so the
    // `undefined` an event writes is in the next event's before-state only.
    // The alignment, the in-place rule and the pairing read an `undefined`
    // element as `null`, as JSON does, and a key holding `undefined` as
    // absent. Read otherwise, elements fail to match their copy or to pair
    // with their edited version, and the patch is not the one the reloaded
    // state gets (most often a longer one: the array is rewritten).
    const optional = { replyTo: undefined, editedAt: undefined, pinned: undefined }
    // Records of n fields, the before ones with 30 optional ones holding
    // `undefined`.
    const large = (ids: number[], text: string, n: number, withOptional: boolean) =>
      ids.map((id) => {
        const r: Record<string, unknown> = { id }
        for (let i = 0; i < n; i++) r[`f${i}`] = `v${i}`
        if (withOptional) for (let i = 0; i < 30; i++) r[`o${i}`] = undefined
        r.text = text
        return r
      })
    // `true` last: compared unordered, as the operations fall under several
    // keys of one object.
    const cases: Array<[unknown, unknown, JournalPatch[], boolean?]> = [
      // Common suffix, an `undefined` nested in it, and an added element.
      [[[undefined]], [undefined, [null]], [{ op: 'add', path: '/0', value: null }]],
      // Common suffix: matching it leaves the edited element to be paired
      // with its old version.
      [[{ id: 0, n: 1, t: 'a' }, undefined], [null, { id: 0, n: 1, t: 'b' }, null], [
        { op: 'add', path: '/0', value: null },
        { op: 'replace', path: '/1/t', value: 'b' }
      ]],
      // Longest common subsequence.
      [[undefined], [0, null, 0], [
        { op: 'add', path: '/0', value: 0 },
        { op: 'add', path: '/2', value: 0 }
      ]],
      // In-place rule: operations counted by position.
      [[undefined, undefined, undefined], [0, null, 0], [
        { op: 'replace', path: '/0', value: 0 },
        { op: 'replace', path: '/2', value: 0 }
      ]],
      // Common prefix and suffix, with an `undefined` nested in them.
      [[undefined, undefined, [undefined]], [undefined, [undefined], [null]], [
        { op: 'replace', path: '/1', value: [null] }
      ]],
      [
        [undefined, undefined, { id: 0, x: undefined }],
        [undefined, { id: 0, x: undefined }, { id: 0 }],
        [{ op: 'replace', path: '/1', value: { id: 0 } }]
      ],
      [
        [undefined, undefined, { id: 0 }],
        [undefined, { id: 0 }, { id: 0, x: undefined }],
        [{ op: 'replace', path: '/1', value: { id: 0 } }]
      ],
      [[[[undefined], [1]]], [[[2], [1]], [[null], [1]]], [
        { op: 'add', path: '/0', value: [[2], [1]] }
      ]],
      // In-place rule, counting inside elements that differ: a key or an
      // element holding `undefined` is no operation. Counted as one, the
      // alignment wins the tie and takes 3 operations.
      [[undefined, undefined, { id: 1, x: undefined }], [0, undefined, { id: 0 }], [
        { op: 'replace', path: '/0', value: 0 },
        { op: 'replace', path: '/2/id', value: 0 }
      ]],
      [[undefined, undefined, { id: 0 }], [0, undefined, { id: 1, x: undefined }], [
        { op: 'replace', path: '/0', value: 0 },
        { op: 'replace', path: '/2/id', value: 1 }
      ]],
      [[undefined, undefined, [0, undefined]], [0, undefined, [1, null]], [
        { op: 'replace', path: '/0', value: 0 },
        { op: 'replace', path: '/2/0', value: 1 }
      ]],
      // The same where the alignment removes and adds instead (4
      // operations): pairing by position takes 3.
      [[[7], [0, undefined], [5], [9]], [[5], [1, null], [6], [9]], [
        { op: 'replace', path: '/0/0', value: 5 },
        { op: 'replace', path: '/1/0', value: 1 },
        { op: 'replace', path: '/2/0', value: 6 }
      ]],
      // Pairing by similarity, elements of nested arrays: the first element
      // is the old version of the new one, which pairs with it, not with 'a'.
      [[[[undefined, 1, 0], null, 1], 'a'], [[[null, 1, 0], null]], [
        { op: 'remove', path: '/1' },
        { op: 'remove', path: '/0/2' }
      ]],
      // Whole elements that differ only by a key holding `undefined`: a ring
      // of them that dropped one and appended one.
      [msgs(0, 5).map((m) => ({ ...m, unread: undefined })), msgs(1, 5), [
        { op: 'remove', path: '/0' },
        { op: 'add', path: '/4', value: msg(5) }
      ]],
      // An append after one, both messages holding optional keys as
      // `undefined`, which pairing counted as entries the two have in common.
      [[{ id: 1, ...optional }], [{ id: 1 }, { id: 2, ...optional }], [
        { op: 'add', path: '/1', value: { id: 2 } }
      ]],
      // The same JSON, with the `undefined` moved to the other element.
      [[{ x: undefined }, {}], [{}, { x: undefined }], []],
      [[[undefined], [null]], [[null], [undefined]], []],
      // An edited message next to a removed one: keys holding `undefined`
      // do not count toward its size.
      [[msg(0), { ...msg(1), ...optional }], [{ ...msg(1), text: 'edited' }], [
        { op: 'remove', path: '/0' },
        { op: 'replace', path: '/0/text', value: 'edited' }
      ]],
      // Nor in the items of a list inside it, aligned while pairing.
      [
        [{ id: 0, list: [] }, { id: 1, list: [1, 2, 3].map((k) => ({ k, z: undefined })), t: 'a' }],
        [{ id: 1, list: [1, 2, 3, 4].map((k) => ({ k })), t: 'b' }],
        [
          { op: 'remove', path: '/0' },
          { op: 'add', path: '/0/list/3', value: { k: 4 } },
          { op: 'replace', path: '/0/t', value: 'b' }
        ],
        true
      ],
      // Nor in the budget of pairing, which gives up on two edited records
      // of 513 fields next to a removed one: neither charged nor counted,
      // they leave the records paired as in the JSON copy, by similarity at
      // 512 fields and by position at 513.
      [large([0, 1, 2], 'a', 512, true), large([1, 2], 'b', 512, false), [
        { op: 'remove', path: '/0' },
        { op: 'replace', path: '/0/text', value: 'b' },
        { op: 'replace', path: '/1/text', value: 'b' }
      ]],
      [large([0, 1, 2], 'a', 513, true), large([1, 2], 'b', 513, false), [
        { op: 'remove', path: '/2' },
        { op: 'replace', path: '/0/id', value: 1 },
        { op: 'replace', path: '/0/text', value: 'b' },
        { op: 'replace', path: '/1/id', value: 2 },
        { op: 'replace', path: '/1/text', value: 'b' }
      ], true]
    ]
    for (const [before, after, expected, unordered] of cases) {
      assertDiffsAsJSON(before, after, expected, unordered)
    }
    // Common prefix. Read as `undefined`, the first element only changes
    // which of two equal elements is removed, so that patch is not pinned:
    // it only has to be the one the reloaded state gets.
    const patch = jsonCopy(defaultDiff([undefined, null], [null]))
    assert.deepStrictEqual(patch, defaultDiff([null, null], [null]))
    assert.deepStrictEqual(defaultApplyPatch([null, null], patch), [null])
  })
})

// What pairing a gap by similarity counts into its budget, what it charges,
// and that it does no other work than listing each object's keys once (see
// `PAIRING_BUDGET_PER_VALUE`).
describe('journal: pairing budget', () => {
  // A record of `n` fields, then the keys of `extra`, then `text`.
  const record = (id: number, text: string, n: number, extra: object = {}) => {
    const r: Record<string, unknown> = { id }
    for (let i = 0; i < n; i++) r[`f${i}`] = `v${i}`
    Object.assign(r, extra)
    r.text = text
    return r
  }
  const records = (ids: number[], text: string, n: number, extra: () => object = () => ({})) =>
    ids.map((id) => record(id, text, n, extra()))
  // `n` keys holding `undefined`.
  const undefinedKeys = (n: number) =>
    Object.fromEntries(range(0, n).map((i) => [`u${i}`, undefined]))

  it('counts the values of a removed element larger than the edited one', () => {
    // Counting the after side's values in their place, walking the fields
    // of the removed record would spend the budget, and the message would
    // be diffed with the record, replacing 2000 fields.
    const before = [record(0, 'a', 2000), { id: 1, x: 1, text: 'a' }]
    assertDiffsAsJSON(before, [{ id: 1, x: 1, text: 'b' }], [
      { op: 'remove', path: '/0' },
      { op: 'replace', path: '/0/text', value: 'b' }
    ])
  })

  it('charges each key of the after-side objects that nested lists compare', () => {
    // An edited list of m records next to six removed lists of five: pairing
    // aligns it with each of them, at a unit per comparison plus one per
    // key of the after-side record compared. The list keeps its old version
    // up to 77 records; from 78 the gap is paired by position. Without the
    // charge for keys, comparing records of any size would cost two units.
    const list = (ids: number[]) => ids.map((id) => ({ id, f1: 'v1', text: 'a' }))
    const diff = (m: number) => defaultDiff(
      [...range(1, 6).map((r) => list(range(1000 * r, 5))), list(range(0, m))],
      [[...list(range(0, m - 1)), { id: -1, f1: 'v1', text: 'z' }]]
    )
    const paired = diff(77)
    const removes = [5, 4, 3, 2, 1, 0].map((i) => ({ op: 'remove', path: `/${i}` }))
    // `diff` does not apply the patch, so their order is checked here.
    assert.deepStrictEqual(paired.slice(0, 6), removes)
    assert.deepStrictEqual(asMultiset(paired), asMultiset([
      ...removes,
      { op: 'replace', path: '/0/76/id', value: -1 },
      { op: 'replace', path: '/0/76/text', value: 'z' }
    ]))
    const patch = diff(78)
    assert.deepStrictEqual(patch.slice(0, 7), [
      ...[6, 5, 4, 3, 2, 1].map((i) => ({ op: 'remove', path: `/${i}` })),
      { op: 'replace', path: '/0/0/id', value: 0 }
    ])
    assert.strictEqual(patch.length, 84)
  })

  it('pairs a state as its JSON copy, whichever keys hold undefined', () => {
    // A key holding `undefined`, which the JSON copy does not have, is
    // neither counted into the budget nor charged, on either side and at any
    // depth, so the live diff and the diff of the JSON copies pair the same
    // elements at every size. `[before, after, operations]`; two edited
    // records next to a removed one are paired with their old versions up
    // to the budget's limit (3 operations), and by position past it (5).
    const sub = (n: number) => () => ({ sub: { a: 1, ...undefinedKeys(n) } })
    const list = (ids: number[], extra: object = {}) =>
      ids.map((id) => ({ id, f1: 'v1', ...extra, text: 'a' }))
    const cases: Array<[unknown, unknown, number]> = [
      // If after-side keys holding `undefined` were charged as keys read, the
      // live diff would pair by position from 423 fields (65 with three edited
      // records next to a removed one), where the JSON copy pairs up to 512
      // (100); from 483 (83) if they were also counted, as they once were.
      [records([0, 1, 2], 'a', 500), records([1, 2], 'b', 500, () => undefinedKeys(30)), 3],
      [records([0, 1, 2, 3], 'a', 90), records([1, 2, 3], 'b', 90, () => undefinedKeys(30)), 4],
      // Counted into the budget but not charged, they would pair live past 512.
      [records([0, 1, 2], 'a', 513), records([1, 2], 'b', 513, () => undefinedKeys(30)), 5],
      // If before-side keys holding `undefined` were skipped only as many times
      // as the budget has units, the live diff would pair by position at every
      // size up to 95 fields, where the JSON copy pairs up to 100.
      [records([0, 1, 2, 3], 'a', 80, () => undefinedKeys(200)), records([1, 2, 3], 'b', 80), 4],
      // Keys of a nested object, on either side: the JSON copies pair up to
      // 507 fields.
      [records([0, 1, 2], 'a', 507, sub(100)), records([1, 2], 'b', 507, sub(0)), 3],
      [records([0, 1, 2], 'a', 508, sub(100)), records([1, 2], 'b', 508, sub(0)), 5],
      [records([0, 1, 2], 'a', 507, sub(0)), records([1, 2], 'b', 507, sub(100)), 3],
      [records([0, 1, 2], 'a', 508, sub(0)), records([1, 2], 'b', 508, sub(100)), 5],
      // Keys of the after-side records of a nested list, which the alignment
      // compares while pairing: if they were charged, the list would be diffed
      // with the first removed one.
      [
        [list(range(100, 5)), list(range(200, 5)), list(range(0, 20))],
        [[...list(range(0, 19), undefinedKeys(30)), { id: -1, f1: 'v1', text: 'z' }]],
        4
      ],
      // An after-side key holding `undefined` where the before-side record
      // holds a value: told apart without comparing anything.
      [
        [...range(1, 6).map((r) => list(range(1000 * r, 5))), list(range(0, 94))],
        [[...list(range(0, 93), { f1: undefined, g: 'x' }), { id: -1, f1: 'v1', text: 'z' }]],
        8
      ]
    ]
    for (const [before, after, ops] of cases) {
      const label = `${JSON.stringify(before).slice(0, 80)} -> ${JSON.stringify(after).slice(0, 80)}`
      const patch = jsonCopy(defaultDiff(before, after))
      const fromJSON = defaultDiff(jsonCopy(before), jsonCopy(after))
      assert.deepStrictEqual(asMultiset(patch), asMultiset(fromJSON), label)
      assert.strictEqual(patch.length, ops, label)
      assert.deepStrictEqual(defaultApplyPatch(jsonCopy(before), patch), jsonCopy(after), label)
    }
  })

  it('lists the keys of an object once per pairing, however often it compares it', () => {
    // Pairing compares an element with many others (aligning nested lists,
    // each item of one with up to every item of the other). Listing the
    // keys of a large object at each comparison made pairing quadratic in
    // its size, so they are listed once per pairing, and each comparison
    // reads only the keys not holding `undefined`. Counted on proxies of the
    // large objects: the keys listed plus the values read stay within a few
    // per key, where listing them at each comparison takes about 70 here.
    // Removed lists, each holding a large object (of 300 keys), next to a
    // list of 500 small objects whose last one changed: it keeps its old
    // version. Three lists only when the objects hold one value as JSON
    // has them, so that they fund pairing the rest.
    const kept = range(0, 500).map((id) => ({ id }))
    const edited = [...kept.slice(0, 499).map((x) => ({ ...x })), { id: -1 }]
    const large: Array<[string, number, (r: number) => object]> = [
      ['large objects', 8, (r) => fields(300, r)],
      ['large objects holding `id` too', 8, (r) => ({ id: r, ...fields(299, r) })],
      ['one key and many holding undefined', 3, (r) => ({ id: 1000 + r, ...undefinedKeys(299) })]
    ]
    for (const [label, n, make] of large) {
      const objects = range(0, n).map((r) => counted(make(r)))
      count.n = 0
      assert.deepStrictEqual(defaultDiff([...objects.map((o) => [o]), kept], [edited]), [
        ...range(0, n).reverse().map((i) => ({ op: 'remove', path: `/${i}` })),
        { op: 'replace', path: '/0/499/id', value: -1 }
      ], label)
      assert.ok(count.n <= 10 * n * 300, `${label}: ${count.n} keys listed and values read`)
    }
    // Pairing reads the keys of a before-side object for each after-side
    // one: two records whose nested object holds one key and many holding
    // `undefined`, each compared with 128 records, none alike.
    const before = range(0, 2).map((id) => ({ id, sub: counted({ id, ...undefinedKeys(299) }) }))
    const after = range(10, 128).map((id) => ({ id, sub: { id }, list: range(0, 20) }))
    count.n = 0
    const patch = defaultDiff(before, after)
    assert.deepStrictEqual(patch.slice(0, 2), [
      { op: 'remove', path: '/1' },
      { op: 'remove', path: '/0' }
    ])
    assert.strictEqual(patch.length, 130)
    assert.ok(count.n <= 10 * 2 * 300, `${count.n} keys listed and values read`)
  })
})

describe('journal: alignment cost', () => {
  const small = (n: number) => range(0, n).map((id) => ({ id }))
  // `obj` emptied, then holding only `id`.
  const becomeId = (obj: Record<string, unknown>, id: number) => {
    for (const k of Object.keys(obj)) delete obj[k]
    obj.id = id
  }
  // An object whose keys cannot be listed.
  const trap = new Proxy({}, { ownKeys () { throw new Error('no keys') } })

  it('lists the keys of a large object once per alignment, however many elements it meets', () => {
    // Aligning compares an element with others until its budget runs out,
    // here a large object with about 70 of 500 small ones. Comparing two
    // objects lists the keys of both, and reads the values of the larger
    // one when their counts differ, so it cost about 140 reads per key of
    // the large object. Counted on a proxy of it: keys listed plus values
    // read stay within a few per key (5 to 8), mostly to diff it.
    const undefinedKeys = Object.fromEntries(range(0, 299).map((i) => [`u${i}`, undefined]))
    // `[label, large object of 300 keys, [before, after] holding it, operations]`
    const cases: Array<[string, object, (big: object) => [unknown, unknown], number]> = [
      ['removed', fields(300, 0), (big) => [[big], small(500)], 800],
      // With a second element, both are also written as JSON (2 reads per key).
      ['with another', fields(300, 0), (big) => [[big, fields(300, 1000)], small(500)], 1100],
      ['added', fields(300, 0), (big) => [small(500), [big]], 800],
      ['in an object', fields(300, 0), (big) => [[{ x: big }], small(500).map((x) => ({ x }))], 800],
      ['in an array', fields(300, 0), (big) => [[[big]], small(500).map((x) => [x])], 800],
      ['holding undefined but its id', { ...undefinedKeys, id: -1 }, (big) => [[big], small(500)], 500]
    ]
    for (const [label, big, shape, ops] of cases) {
      const [before, after] = shape(counted(big))
      count.n = 0
      const patch = defaultDiff(before, after)
      assert.ok(count.n <= 10 * 300, `${label}: ${count.n} keys listed and values read`)
      assert.strictEqual(patch.length, ops, label)
      assert.deepStrictEqual(
        defaultApplyPatch(jsonCopy(before), jsonCopy(patch)), jsonCopy(after), label
      )
    }
  })

  it('writes each element as JSON once, and only past what the alignment affords', () => {
    // `uniqueMatches` reads the elements between the common ends in full.
    // Counted by the `toJSON` that `JSON.stringify` looks up on each.
    let written = 0
    const log = (start: number, n: number) => range(start, n).map((id) => new Proxy({ id, x: id }, {
      get (target, key, receiver) {
        if (key === 'toJSON') written++
        return Reflect.get(target, key, receiver)
      }
    }))
    // `[label, before, after, operations, elements written]`
    const cases: Array<[string, unknown[], unknown[], number, number]> = [
      ['27 dropped, 1 appended', log(0, 100), log(27, 74), 28, 0],
      ['28 dropped, 1 appended', log(0, 100), log(28, 73), 29, 100 + 73],
      ['the same after 50 pinned', log(0, 150), [...log(0, 50), ...log(78, 73)], 29, 100 + 73],
      ['all replaced', log(0, 100), log(1000, 100), 200, 100 + 100]
    ]
    for (const [label, before, after, ops, elements] of cases) {
      written = 0
      assert.strictEqual(defaultDiff(before, after).length, ops, label)
      assert.strictEqual(written, elements, label)
    }
  })

  it('reads objects afresh after each alignment, even one that threw', () => {
    // Keys listed once are dropped when the alignment ends: a live object
    // may change before the next diff, or before `jsonEqual` compares it
    // outside an alignment, where it lists keys at each comparison.
    const after = small(5)
    const replaced = (value: unknown) => [{ op: 'remove', path: '/0' }, { op: 'add', path: '/0', value }]
    const adds = after.slice(1).map((value, i) => ({ op: 'add', path: `/${i + 1}`, value }))
    assert.deepStrictEqual(defaultDiff([fields(300, 0)], after), [...replaced({ id: 0 }), ...adds])
    Object.assign(after[0], { x: 1 })
    assert.deepStrictEqual(defaultDiff([{ id: 0 }], after), [...replaced({ id: 0, x: 1 }), ...adds])
    const other = fields(300, 0)
    assert.strictEqual(jsonEqual(other, { id: 0 }), false)
    becomeId(other, 0)
    assert.strictEqual(jsonEqual(other, { id: 0 }), true)
    // `trap` makes the alignment throw, after it compared `third` with a
    // small object.
    const third = fields(300, 0)
    assert.throws(() => defaultDiff([third], [...small(5), trap]), /no keys/)
    becomeId(third, 0)
    assert.strictEqual(jsonEqual(third, { id: 0 }), true)
  })

  it('matches elements as JSON has them once it lists keys once', () => {
    // Comparing the large object with a small one makes the alignment list
    // keys once; it still matches records that differ only in what JSON
    // drops or does not tell apart: key order, keys holding `undefined`,
    // -0. The whole array shifted, so the alignment is kept.
    const big = fields(300, 0)
    const record = (id: number) => ({ id, x: undefined, list: [0, { a: 1, b: undefined }] })
    const asJSON = (id: number) => ({ list: [-0, { a: 1 }], id })
    assertDiffsAsJSON(
      [big, record(1), record(2), record(3)],
      [asJSON(1), asJSON(2), asJSON(3), { ...big }],
      [{ op: 'remove', path: '/0' }, { op: 'add', path: '/3', value: big }]
    )
  })

  it('keeps the keys of objects of 64 keys or more only, once it lists keys once', () => {
    // Keeping the keys of every object compared once the switch is on cost
    // several times the time and memory of aligning many small objects
    // after a large one. `s` stands for the state of an alignment, which
    // `diffArrays` passes to `jsonEqual`.
    const s: Alignment = { keys: null }
    assert.strictEqual(jsonEqual(fields(200, 0), { id: 0 }, s), false)
    const withUndefined = { ...fields(63, 0), u: undefined }
    const compared = [
      ...small(50), ...small(50).map((x) => ({ x, list: [x] })),
      fields(63, 0), withUndefined, fields(64, 0), { list: [fields(64, 1)] }
    ]
    for (const obj of compared) assert.strictEqual(jsonEqual(obj, jsonCopy(obj), s), true)
    const kept = [...(s.keys ?? new Map<object, string[]>()).entries()]
    // The 200-key object, `withUndefined` (64 keys listed), and the 64-key
    // ones and their copies.
    assert.strictEqual(kept.length, 6)
    for (const [obj, keys] of kept) {
      const rec = obj as Record<string, unknown>
      const all = Object.keys(rec)
      assert.ok(all.length >= 64, `kept ${all.length} keys`)
      assert.deepStrictEqual(keys, all.filter((k) => rec[k] !== undefined))
    }
  })

  it('answers as jsonEqual once it lists keys once, from kept keys too', () => {
    // Objects are then compared by `jsonEqualListed`; each pair is compared
    // twice, the second time from the keys kept, if any. `withProto` has an
    // own `__proto__` key (as `JSON.parse` makes) where `withZ` has `z`.
    const u = undefined
    const withProto = (n: number): unknown =>
      JSON.parse(`{"__proto__":{},${JSON.stringify(fields(n - 1, 0)).slice(1)}`)
    const values = (n: number): unknown[] => [
      fields(n, 0), { ...fields(n, 0), x: u }, { x: u, ...fields(n, 0) }, { ...fields(n, 0), x: 1 },
      fields(n, 1), { ...fields(n - 1, 0), y: n - 1 }, withProto(n), { ...fields(n - 1, 0), z: {} },
      { list: [fields(n, 0), -0, null] }, { list: [fields(n, 0), 0, u] }, [fields(n, 0)], 'x', null
    ]
    for (const n of [2, 64, 70]) {
      const s: Alignment = { keys: null }
      assert.strictEqual(jsonEqual(fields(200, 0), { id: 0 }, s), false)
      const vs = values(n)
      for (const b of vs) {
        for (const a of vs) {
          const want = jsonEqual(b, a)
          for (let r = 0; r < 2; r++) {
            assert.strictEqual(jsonEqual(b, a, s), want, `${n}: ${inspect(b)} vs ${inspect(a)}`)
          }
        }
      }
    }
  })

  it('starts a diff run during an alignment afresh, as any other call', () => {
    // A getter the alignment reads adds a key to an object whose keys the
    // alignment kept, then diffs that object and compares it with
    // `jsonEqual`: both see the new key. Each alignment's state is its own:
    // the outer patch is the one it gives when the getter only adds the key.
    const outer = (nested: boolean) => {
      const X = fields(70, 0)
      const inner: Array<[unknown, unknown, JournalPatch[], boolean]> = []
      const G = { id: 'g' }
      Object.defineProperty(G, 'v', {
        enumerable: true,
        get () {
          if (!('extra' in X)) {
            X.extra = 1
            const [b, a] = [['q', X], [fields(70, 0)]]
            if (nested) {
              inner.push([jsonCopy(b), jsonCopy(a), defaultDiff(b, a), jsonEqual(X, a[0])])
            }
          }
          return 1
        }
      })
      const before = [fields(200, 0), { id: 'g', v: 1 }, X]
      const patch = defaultDiff(before, [{ a: 1 }, G, fields(70, 0)])
      return { patch, inner }
    }
    const { patch, inner } = outer(true)
    assert.strictEqual(inner.length, 1)
    const [b, a, p, equal] = inner[0]
    assert.deepStrictEqual(p, defaultDiff(b, a))
    assert.deepStrictEqual(defaultApplyPatch(jsonCopy(b), jsonCopy(p)), a)
    assert.strictEqual(equal, false)
    assert.deepStrictEqual(patch, outer(false).patch)
  })

  it('keeps listing keys once past a diff run during the alignment that returned or threw', () => {
    // A getter of the first small object the large one meets runs a diff
    // that returns, or throws before or after it lists keys once: the outer
    // alignment still lists the large object's keys once, so it lists and
    // reads exactly as much as when the getter runs nothing.
    const nested: Array<[string, () => unknown]> = [
      ['returned', () => assert.strictEqual(defaultDiff([fields(100, 0)], small(3)).length, 4)],
      ['threw', () => assert.throws(() => defaultDiff([{ id: 0 }], [trap]), /no keys/)],
      [
        'threw once listing keys once',
        () => assert.throws(() => defaultDiff([fields(100, 0)], [...small(3), trap]), /no keys/)
      ]
    ]
    const work = (label: string, run: () => unknown): number => {
      let calls = 0
      const first = { id: 0 }
      Object.defineProperty(first, 'x', {
        enumerable: true,
        get () {
          if (calls++ === 0) run()
          return 1
        }
      })
      const before = [counted(fields(300, 0))]
      const after = [first, ...small(500).slice(1)]
      count.n = 0
      const patch = defaultDiff(before, after)
      const listed = count.n
      assert.ok(calls > 0, label)
      assert.deepStrictEqual(
        defaultApplyPatch(jsonCopy(before), jsonCopy(patch)), jsonCopy(after), label
      )
      return listed
    }
    const alone = work('nothing', () => {})
    assert.ok(alone <= 10 * 300, `${alone} keys listed and values read`)
    for (const [label, run] of nested) assert.strictEqual(work(label, run), alone, label)
    // Comparisons of one alignment: the large object's keys, kept at the
    // first, are not listed again.
    const big = counted(fields(300, 0))
    const s: Alignment = { keys: null }
    assert.strictEqual(jsonEqual(big, { id: 0 }, s), false)
    count.n = 0
    assert.strictEqual(jsonEqual(big, { id: 1 }, s), false)
    assert.strictEqual(count.n, 0)
    // An error ends the alignment after it kept the keys of `other`; the
    // next one starts afresh, so it matches `other` as it is now.
    const other = fields(300, 0)
    assert.throws(() => defaultDiff([other], [{ id: 0 }, trap]), /no keys/)
    becomeId(other, 0)
    assert.deepStrictEqual(defaultDiff([other], [{ id: 1 }, { id: 0 }]), [
      { op: 'add', path: '/0', value: { id: 1 } }
    ])
  })

  it('starts a diff run during a pairing afresh, as any other call', () => {
    // The pairing pairs the edited record with its old version, behind a
    // removed one. A getter of the record runs, at each read, a diff whose
    // own pairing gives up (large edited objects next to a removed one):
    // neither changes the other.
    const record = (id: number) => ({ id, ...fields(10, id * 100), g: 1 })
    const innerB = range(0, 3).map((i) => fields(600, i * 1000))
    const innerA = [{ ...innerB[0], k0: -1 }, { ...innerB[2], k0: -1 }]
    const expected = defaultDiff(jsonCopy(innerB), jsonCopy(innerA))
    // By position: it would take 3 operations had the pairing not given up.
    assert.strictEqual(expected.length, 602)
    const outer = (nested: boolean) => {
      const edited = { ...record(1), k3: 'edited' }
      let reads = 0
      Object.defineProperty(edited, 'g', {
        enumerable: true,
        get () {
          reads++
          if (nested) assert.deepStrictEqual(defaultDiff(innerB, innerA), expected)
          return 1
        }
      })
      const patch = defaultDiff(['h', record(2), record(1), 't'], ['h', edited, 't'])
      return { patch, reads }
    }
    const { patch, reads } = outer(true)
    assert.ok(reads > 0)
    assert.deepStrictEqual(patch, outer(false).patch)
    assert.deepStrictEqual(patch, [
      { op: 'remove', path: '/1' },
      { op: 'replace', path: '/1/k3', value: 'edited' }
    ])
  })
})

describe('journal: defaultApplyPatch', () => {
  it('round-trips: applying diff(before, after) yields after', () => {
    const fixtures: Array<[unknown, unknown]> = [
      [{}, { a: 1 }],
      [{ a: 1 }, { a: 1, b: 2 }],
      [{ a: 1, b: 2 }, { a: 1 }],
      [{ a: { b: 1 } }, { a: { b: 2, c: 3 } }],
      [[1, 2, 3], [1, 9, 3, 4]],
      [[1, 2, 3, 4], [1, 2]],
      [1, 'x'],
      [null, { a: null }],
      [{ 'a/b': 1, 'x~y': 2 }, { 'a/b': 9, 'x~y': 2, c: 3 }]
    ]
    for (const [before, after] of fixtures) {
      const patch = defaultDiff(before, after)
      const out = defaultApplyPatch(before, patch)
      assert.deepStrictEqual(out, after, `failed for ${JSON.stringify(before)} -> ${JSON.stringify(after)}`)
    }
  })

  it('does not mutate the input', () => {
    const before = { a: { b: 1 }, arr: [1, 2, 3] }
    const snapshot = JSON.parse(JSON.stringify(before))
    const patch = defaultDiff(before, { a: { b: 2 }, arr: [1, 2] })
    defaultApplyPatch(before, patch)
    assert.deepStrictEqual(before, snapshot)
  })

  it('replays states containing array holes without shifting later elements', () => {
    // Regression: the diff used to read a hole as an absent index, so this
    // pair produced `add`/`remove` ops that `splice` applied at the wrong
    // offset — the reconstructed array came back a different length than
    // the state it was supposed to reproduce.
    const withHole = (source: unknown[], index: number): unknown[] => {
      const out = source.slice()
      delete out[index]
      return out
    }
    const fixtures: Array<[unknown, unknown]> = [
      [withHole(['a', 'b'], 0), ['a', 'b']],
      [['a', 'b'], withHole(['a', 'b'], 0)],
      [withHole(['a', 'b', 'c'], 1), ['a', 'b', 'c']],
      [{ arr: withHole(['a', 'b'], 1) }, { arr: ['a', 'b'] }],
      [withHole(['a'], 0), ['a', 'b']]
    ]
    for (const [before, after] of fixtures) {
      const out = defaultApplyPatch(before, defaultDiff(before, after))
      // `deepStrictEqual` reads a hole as `undefined`, so compare through
      // the JSON-shaped equality used by `defaultDiff`: it is the notion
      // `reconstruct` ultimately has to satisfy.
      assert.ok(
        deepEqualJSONType(out, after),
        `failed for ${JSON.stringify(before)} -> ${JSON.stringify(after)}`
      )
      assert.deepStrictEqual(
        JSON.parse(JSON.stringify(out)),
        JSON.parse(JSON.stringify(after))
      )
    }
  })

  it('rejects unknown ops', () => {
    assert.throws(() =>
      defaultApplyPatch({ a: 1 }, [{ op: 'frob', path: '/a', value: 2 } as unknown as JournalPatch])
    )
  })

  it('rejects unknown ops even at the document root (no silent root replace)', () => {
    // Regression: previously the root-path branch only special-cased
    // `remove`, so an unknown op like `frob` at `path: ''` would silently
    // be treated as a whole-root replace using `patch.value`.
    assert.throws(
      () =>
        defaultApplyPatch({ a: 1 }, [
          { op: 'frob', path: '', value: { hijacked: true } } as unknown as JournalPatch
        ]),
      /Unsupported patch op/
    )
  })

  it('throws on patches whose intermediate path is missing', () => {
    assert.throws(() =>
      defaultApplyPatch({}, [{ op: 'replace', path: '/a/b', value: 1 }])
    )
  })

  it('supports whole-root add and replace; rejects whole-root remove', () => {
    assert.deepStrictEqual(
      defaultApplyPatch({ a: 1 }, [{ op: 'replace', path: '', value: null }]),
      null
    )
    assert.deepStrictEqual(
      defaultApplyPatch(undefined, [{ op: 'add', path: '', value: { a: 1 } }]),
      { a: 1 }
    )
    // RFC 6902 does not define `remove` at the document root.
    assert.throws(() =>
      defaultApplyPatch({ a: 1 }, [{ op: 'remove', path: '' }])
    )
  })

  it("rejects 'replace' on a missing object key (RFC 6902 §4.3)", () => {
    assert.throws(() =>
      defaultApplyPatch({}, [{ op: 'replace', path: '/missing', value: 1 }])
    )
  })

  it("rejects 'remove' on a missing object key (RFC 6902 §4.2)", () => {
    // RFC 6902 §4.2 requires the target location to exist for the patch
    // to be applied successfully. JavaScript's `delete` on a missing key
    // is a no-op, so without an explicit existence check the bug would
    // silently accept malformed external patches.
    assert.throws(() =>
      defaultApplyPatch({ a: 1 }, [{ op: 'remove', path: '/missing' }])
    )
    // Inherited keys (e.g. `toString`) are not own properties and must
    // also be rejected — otherwise an attacker-crafted patch could
    // claim to remove `Object.prototype` members.
    assert.throws(() =>
      defaultApplyPatch({}, [{ op: 'remove', path: '/toString' }])
    )
    // Sanity: a present own key still removes successfully.
    assert.deepStrictEqual(
      defaultApplyPatch({ a: 1, b: 2 }, [{ op: 'remove', path: '/a' }]),
      { b: 2 }
    )
  })

  it('does not pollute Object.prototype via __proto__ / constructor segments', () => {
    // Final-segment `__proto__`: writing via defineProperty must define an
    // OWN data property literally named "__proto__" that shadows the
    // accessor inherited from Object.prototype, NOT re-parent the object
    // and NOT mutate Object.prototype.
    const target1 = defaultApplyPatch(
      {},
      [{ op: 'add', path: '/__proto__', value: { polluted: 'yes' } }]
    ) as Record<string, unknown>
    // Object.prototype must be untouched.
    assert.strictEqual(
      (Object.prototype as Record<string, unknown>).polluted,
      undefined,
      'Object.prototype was polluted via final-segment __proto__'
    )
    assert.strictEqual(
      ({} as Record<string, unknown>).polluted,
      undefined,
      'fresh {} sees a polluted property'
    )
    // The target should still descend from Object.prototype (i.e. the
    // assignment-form __proto__ setter did not fire).
    assert.strictEqual(Object.getPrototypeOf(target1), Object.prototype)
    // And it should have an own "__proto__" data property carrying the value.
    assert.ok(Object.prototype.hasOwnProperty.call(target1, '__proto__'))
    const protoKey = '__proto__'
    assert.deepStrictEqual(
      (target1 as { [k: string]: unknown })[protoKey],
      { polluted: 'yes' }
    )
  })
  it('does not allow traversing through __proto__ to write on Object.prototype', () => {
    // Intermediate `__proto__`: own-property checks in the walk mean we
    // never index through Object.prototype, so this must throw. Either
    // way, Object.prototype must remain clean.
    assert.throws(() =>
      defaultApplyPatch(
        {},
        [{ op: 'add', path: '/__proto__/polluted', value: 1 }]
      )
    )
    assert.strictEqual(
      (Object.prototype as Record<string, unknown>).polluted,
      undefined,
      'Object.prototype was polluted via intermediate __proto__'
    )
  })
  it('does not allow traversing through constructor to write on Object.prototype', () => {
    assert.throws(() =>
      defaultApplyPatch(
        {},
        [{ op: 'add', path: '/constructor/prototype/polluted', value: 1 }]
      )
    )
    assert.strictEqual(
      (Object.prototype as Record<string, unknown>).polluted,
      undefined,
      'Object.prototype was polluted via constructor/prototype'
    )
  })

  it('uses own-property semantics when walking (inherited keys do not count)', () => {
    // `toString` is inherited from Object.prototype but not own, so both
    // `replace` (requires existence) and walking through it must throw.
    assert.throws(() =>
      defaultApplyPatch({}, [{ op: 'replace', path: '/toString', value: 1 }])
    )
    assert.throws(() =>
      defaultApplyPatch({}, [{ op: 'add', path: '/toString/x', value: 1 }])
    )
  })

  it("accepts the RFC 6901 '-' token for 'add' on arrays", () => {
    assert.deepStrictEqual(
      defaultApplyPatch([1, 2], [{ op: 'add', path: '/-', value: 3 }]),
      [1, 2, 3]
    )
    // Nested-array tail-append is well-defined too.
    assert.deepStrictEqual(
      defaultApplyPatch({ a: [1] }, [{ op: 'add', path: '/a/-', value: 9 }]),
      { a: [1, 9] }
    )
  })

  it("rejects out-of-bounds 'add' on arrays (RFC 6902 §4.1)", () => {
    // `splice(idx, 0, v)` silently clamps `idx` to `length`, so without an
    // explicit upper-bound check a patch like `{ op:'add', path:'/999' }`
    // would be accepted as an append — diverging from any conformant
    // RFC 6902 consumer. Index === length is still a valid append.
    assert.throws(() =>
      defaultApplyPatch([1, 2], [{ op: 'add', path: '/999', value: 9 }])
    )
    assert.throws(() =>
      defaultApplyPatch([1, 2], [{ op: 'add', path: '/3', value: 9 }])
    )
    assert.deepStrictEqual(
      defaultApplyPatch([1, 2], [{ op: 'add', path: '/2', value: 9 }]),
      [1, 2, 9]
    )
    assert.deepStrictEqual(
      defaultApplyPatch([1, 2], [{ op: 'add', path: '/0', value: 9 }]),
      [9, 1, 2]
    )
  })

  it("rejects the '-' token for 'replace' / 'remove'", () => {
    assert.throws(() =>
      defaultApplyPatch([1, 2], [{ op: 'replace', path: '/-', value: 9 } as JournalPatch])
    )
    assert.throws(() =>
      defaultApplyPatch([1, 2], [{ op: 'remove', path: '/-' }])
    )
  })

  it("rejects 'add' / 'replace' whose 'value' is absent", () => {
    assert.throws(() =>
      defaultApplyPatch({ a: 1 }, [
        { op: 'add', path: '/b' } as unknown as JournalPatch
      ])
    )
    assert.throws(() =>
      defaultApplyPatch({ a: 1 }, [
        { op: 'replace', path: '/a' } as unknown as JournalPatch
      ])
    )
  })
})

// The patch of a random array to an edited copy of it, replayed, gives the
// copy, whichever way its elements were aligned, paired and diffed. The
// edits are many and small on purpose: most arrays keep their length, and
// most of those hold edited or new lists or records, some next to others
// that moved, as the alignment's patch is then weighed against the
// positional one (see `decideInPlace`). Keep it
// so when changing the generator: with fewer edits, some seeds missed bugs
// there.
describe('journal: defaultDiff round-trips random arrays', () => {
  const next = seededRandom(0x6a50)
  const int = (n: number) => Math.floor(next() * n)
  const leaf = () => [0, 1, 2, 'a', null, undefined][int(6)]
  const gen = (depth: number): unknown => {
    const kind = depth === 0 ? 0 : int(3)
    if (kind === 0) return leaf()
    const list = Array.from({ length: int(6) }, () => gen(depth - 1))
    return kind === 1 ? list : { id: int(9), a: leaf(), b: leaf(), list }
  }
  // A copy with some elements edited, removed and inserted.
  const editList = (list: unknown[], depth: number): unknown[] => {
    const out = list.map((x) => next() < 0.5 ? edit(x, depth - 1) : x)
    for (let n = int(3); n > 0; n--) {
      if (next() < 0.9) out.splice(int(out.length + 1), 1)
      if (next() < 0.9) out.splice(int(out.length + 1), 0, gen(Math.max(depth - 1, 0)))
    }
    return out
  }
  const edit = (v: unknown, depth: number): unknown => {
    if (Array.isArray(v)) return editList(v, depth)
    if (v === null || typeof v !== 'object') return leaf()
    const record = v as { list: unknown[] }
    return next() < 0.5
      ? { ...record, a: leaf() }
      : { ...record, list: editList(record.list, depth - 1) }
  }

  it('replays to the after value', () => {
    for (let i = 0; i < 3000; i++) {
      const before = Array.from({ length: 2 + int(7) }, () => gen(2))
      // Cloned, so that no comparison can short-circuit on identity.
      const after = structuredClone(editList(before, 3))
      const show = (v: unknown) => inspect(v, { depth: null, breakLength: Infinity })
      const label = `pair ${i}: ${show(before)} -> ${show(after)}`
      let replayed: unknown
      assert.doesNotThrow(() => {
        const patch = jsonCopy(defaultDiff(before, after))
        replayed = defaultApplyPatch(jsonCopy(before), patch)
      }, label)
      assert.deepStrictEqual(replayed, jsonCopy(after), label)
    }
  })
})

describe('journal: applyRedactions', () => {
  it('redacts a literal path leaf', () => {
    const out = applyRedactions(
      { a: { b: 'secret', c: 'ok' } },
      [{ path: 'a.b', redact: () => 'REDACTED' }],
      'test/contract'
    )
    assert.deepStrictEqual(out, { a: { b: 'REDACTED', c: 'ok' } })
  })

  it('redacts via `*` glob across object keys', () => {
    const out = applyRedactions(
      { keys: { k1: { data: 'sec1' }, k2: { data: 'sec2' } } },
      [{ path: 'keys.*.data', redact: (v) => `R(${v})` }],
      'test/contract'
    )
    assert.deepStrictEqual(out, {
      keys: { k1: { data: 'R(sec1)' }, k2: { data: 'R(sec2)' } }
    })
  })

  it('redacts via `*` glob across array indices', () => {
    const out = applyRedactions(
      { arr: [{ s: 'a' }, { s: 'b' }] },
      [{ path: 'arr.*.s', redact: () => 'x' }],
      'test/contract'
    )
    assert.deepStrictEqual(out, { arr: [{ s: 'x' }, { s: 'x' }] })
  })

  it('silently skips non-existent paths', () => {
    const before = { a: 1 }
    const out = applyRedactions(before, [
      { path: 'does.not.exist', redact: () => 'x' }
    ], 'test/contract')
    assert.deepStrictEqual(out, { a: 1 })
  })

  it('substitutes the sentinel when a redactor throws', () => {
    const orig = console.warn
    let warned = 0
    console.warn = () => { warned++ }
    try {
      const out = applyRedactions(
        { a: 'v' },
        [{ path: 'a', redact: () => { throw new Error('boom') } }],
        'test/contract'
      )
      assert.deepStrictEqual(out, { a: REDACTION_ERROR_SENTINEL })
      assert.strictEqual(warned, 1)
    } finally {
      console.warn = orig
    }
  })

  it('substitutes the sentinel for non-JSON-safe redactor results', () => {
    // A marker or snapshot carrying any of these would corrupt
    // `reconstruct` after JSON persistence: `JSON.stringify` drops
    // `undefined` members (so the patch loses its `value`), renders
    // `NaN` / `Infinity` as `null`, and throws on `BigInt`.
    const orig = console.warn
    let warned = 0
    console.warn = () => { warned++ }
    try {
      const results: unknown[] = [
        undefined,
        BigInt(1),
        Symbol('s'),
        () => 'x',
        NaN,
        Infinity,
        new Date(0)
      ]
      for (const result of results) {
        const out = applyRedactions(
          { a: 'v' },
          [{ path: 'a', redact: () => result }],
          'test/contract'
        ) as { a: unknown }
        assert.strictEqual(out.a, REDACTION_NON_JSON_SAFE_SENTINEL)
      }
      assert.strictEqual(warned, results.length)
    } finally {
      console.warn = orig
    }
  })

  it('warns once per projection, not once per offending leaf', () => {
    // A misbehaving redaction set misbehaves at *every* matched leaf, and
    // the recorder projects twice per event, so per-leaf logging turned a
    // large state into a log flood. The aggregate must still be actionable:
    // it names the count and the first offending path.
    const warnings: string[] = []
    const orig = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const state = { keys: { k1: 'a', k2: 'b', k3: 'c' }, other: { n1: 'd', n2: 'e' } }
      const out = applyRedactions(
        state,
        [
          { path: 'keys.*', redact: () => { throw new Error('boom') } },
          { path: 'other.*', redact: () => undefined }
        ],
        'test/contract'
      )
      assert.deepStrictEqual(out, {
        keys: {
          k1: REDACTION_ERROR_SENTINEL,
          k2: REDACTION_ERROR_SENTINEL,
          k3: REDACTION_ERROR_SENTINEL
        },
        other: {
          n1: REDACTION_NON_JSON_SAFE_SENTINEL,
          n2: REDACTION_NON_JSON_SAFE_SENTINEL
        }
      })
      // One warning per failure *category*, not per leaf: 5 offending
      // leaves, 2 warnings.
      assert.strictEqual(warnings.length, 2, `unexpected warnings: ${warnings.join(' | ')}`)
      assert.ok(warnings[0].includes("path 'keys.k1'"), warnings[0])
      assert.ok(warnings[0].includes('2 more leaves'), warnings[0])
      assert.ok(warnings[0].includes('boom'), warnings[0])
      assert.ok(warnings[1].includes("path 'other.n1'"), warnings[1])
      assert.ok(warnings[1].includes('1 more leaf'), warnings[1])
      // The value itself is what the redactor was asked to hide, so only
      // its shape may appear.
      assert.ok(!warnings.join(' ').includes('"a"'))
    } finally {
      console.warn = orig
    }
  })

  it('substitutes the sentinel for cyclic redactor results', () => {
    const orig = console.warn
    console.warn = () => {}
    try {
      const cyclic: Record<string, unknown> = { keep: 1 }
      cyclic.self = cyclic
      const out = applyRedactions(
        { a: 'v' },
        [{ path: 'a', redact: () => cyclic }],
        'test/contract'
      ) as { a: unknown }
      // The cycle back-reference is replaced; the JSON-safe remainder of
      // the structure is preserved.
      assert.deepStrictEqual(out, {
        a: { keep: 1, self: REDACTION_NON_JSON_SAFE_SENTINEL }
      })
      // Whatever comes out must serialize.
      JSON.stringify(out)
    } finally {
      console.warn = orig
    }
  })

  it('normalizes unsafe leaves inside an otherwise JSON-safe result', () => {
    // Deep substitution preserves the JSON-safe structure around an
    // unsafe leaf instead of rejecting the whole result.
    const orig = console.warn
    console.warn = () => {}
    try {
      const out = applyRedactions(
        { a: 'v' },
        [{ path: 'a', redact: () => ({ ok: 1, bad: undefined, list: [1, BigInt(2)] }) }],
        'test/contract'
      )
      assert.deepStrictEqual(out, {
        a: {
          ok: 1,
          bad: REDACTION_NON_JSON_SAFE_SENTINEL,
          list: [1, REDACTION_NON_JSON_SAFE_SENTINEL]
        }
      })
    } finally {
      console.warn = orig
    }
  })

  it('densifies holes in a sparse redactor result', () => {
    // A hole survives `JSON.stringify` as `null`, so storing one would mean
    // the journal changed shape across a reload. Each hole gets the
    // sentinel, which also flags the caller-side bug that produced it.
    const warnings: string[] = []
    const orig = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(String(args[0])) }
    try {
      const sparse: unknown[] = ['keep', 'x']
      delete sparse[0]
      const out = applyRedactions(
        { a: 'v' },
        [{ path: 'a', redact: () => sparse }],
        'test/contract'
      ) as unknown as { a: unknown[] }
      assert.deepStrictEqual(out.a, [REDACTION_NON_JSON_SAFE_SENTINEL, 'x'])
      assert.ok(0 in out.a)
      // Storing it and reading it back must yield the same value.
      assert.ok(deepEqualJSONType(JSON.parse(JSON.stringify(out)), out))
      assert.ok(warnings.some(w => w.includes('sparse array')))
    } finally {
      console.warn = orig
    }
  })

  it('densifies array holes in the state it clones', () => {
    // Holes in *state* are data, not caller error, so they take the
    // lossless JSON equivalent (`null`) rather than the sentinel. Either
    // way the projection handed to the diff is dense.
    const state: { arr: unknown[] } = { arr: ['a', 'b', 'c'] }
    delete state.arr[1]
    const out = applyRedactions(
      state,
      [{ path: 'arr.0', redact: () => 'X' }],
      'test/contract'
    ) as { arr: unknown[] }
    assert.deepStrictEqual(out.arr, ['X', null, 'c'])
    assert.ok(1 in out.arr)
    // The clone primitive behaves the same on its own, including nested.
    const nested: unknown[] = [['a', 'b']]
    delete (nested[0] as unknown[])[0]
    assert.deepStrictEqual(cloneValue(nested), [[null, 'b']])
  })

  it('reads undefined as JSON does: skips a key holding it, passes null for an element', () => {
    // The next event sees the state through a JSON round trip, which drops
    // such a key and writes `null` for such an element. Redacting the key,
    // or the element as `undefined`, gave a projection that the next event
    // did not reproduce, so it recorded a change that never happened.
    const seen: unknown[] = []
    const redact = (v: unknown) => {
      seen.push(v)
      return '[R]'
    }
    const sites: RedactionSiteMap = new Map()
    const out = applyRedactions(
      { meta: { a: undefined, b: 1 }, tags: [undefined, 'x'], lit: { k: undefined } },
      [
        { path: 'meta.*', redact },
        { path: 'tags.*', redact },
        { path: 'lit.k', redact }
      ],
      'test/contract',
      sites
    )
    assert.deepStrictEqual(seen, [1, null, 'x'])
    assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), {
      meta: { b: '[R]' },
      tags: ['[R]', '[R]'],
      lit: {}
    })
    assert.deepStrictEqual([...sites.entries()], [
      ['/meta/b', { original: 1, replacement: '[R]' }],
      ['/tags/0', { original: null, replacement: '[R]' }],
      ['/tags/1', { original: 'x', replacement: '[R]' }]
    ])
  })

  it('reads an undefined source element as null under an earlier directive', () => {
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      { tags: [undefined, 'x'] },
      [{ path: 'tags', redact: () => ['w', 'x'] }, { path: 'tags.*', redact: () => '[R]' }],
      'test/contract',
      sites
    )
    assert.deepStrictEqual(sites.get('/tags/0'), { original: null, replacement: '[R]' })
  })

  it('passes JSON-safe redactor results through unchanged', () => {
    const out = applyRedactions(
      { a: 'v' },
      [{ path: 'a', redact: () => ({ s: 'x', n: 0, b: false, nil: null, arr: [1] }) }],
      'test/contract'
    )
    assert.deepStrictEqual(out, { a: { s: 'x', n: 0, b: false, nil: null, arr: [1] } })
  })

  it('does not let a redactor corrupt site bookkeeping by mutating the path', () => {
    // The callback receives a disposable copy: mutating it must not
    // change where the site is recorded (or where the marker later
    // resolves).
    const sites: RedactionSiteMap = new Map()
    const out = applyRedactions(
      { a: { b: 'secret' } },
      [{
        path: 'a.b',
        redact: (v: unknown, path: string[]) => {
          path.reverse()
          path.push('EXTRA')
          return '[R]'
        }
      }],
      'test/contract',
      sites
    )
    assert.deepStrictEqual(out, { a: { b: '[R]' } })
    assert.deepStrictEqual([...sites.keys()], ['/a/b'])
  })

  it('does not mutate the input', () => {
    const before = { a: { b: 'secret' } }
    const snapshot = JSON.parse(JSON.stringify(before))
    applyRedactions(before, [{ path: 'a.b', redact: () => 'x' }], 'test/contract')
    assert.deepStrictEqual(before, snapshot)
  })

  it('returns a clone even with no redactions', () => {
    const before = { a: 1 }
    const out = applyRedactions(before, [], 'test/contract')
    assert.deepStrictEqual(out, before)
    assert.notStrictEqual(out, before)
  })

  it('records each redacted leaf in the optional sites map', () => {
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      { keys: { k1: { data: 'sec1' }, k2: { data: 'sec2' } } },
      [{ path: 'keys.*.data', redact: () => 'R' }],
      'test/contract',
      sites
    )
    assert.deepStrictEqual([...sites.entries()], [
      ['/keys/k1/data', { original: 'sec1', replacement: 'R' }],
      ['/keys/k2/data', { original: 'sec2', replacement: 'R' }]
    ])
  })

  it('ignores a literal segment naming an array\'s non-index own property', () => {
    // `'arr.length'` matches: `length` *is* an own property of an array. But
    // it has no JSON Pointer location, so writing it would corrupt the
    // projection (and recording it would report a redaction that never
    // happened). The `*` glob is unaffected — it enumerates indices only.
    const sites: RedactionSiteMap = new Map()
    const out = applyRedactions(
      { arr: [1, 2, 3] },
      [{ path: 'arr.length', redact: () => '[R]' }],
      'test/contract',
      sites
    )
    assert.deepStrictEqual(out, { arr: [1, 2, 3] })
    assert.strictEqual(sites.size, 0)
    assert.deepStrictEqual(
      applyRedactions(
        { arr: [1, 2, 3] },
        [{ path: 'arr.*', redact: () => '[R]' }],
        'test/contract'
      ),
      { arr: ['[R]', '[R]', '[R]'] }
    )
  })

  it('escapes site pointers and covers array indices', () => {
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      { 'a/b': [{ 'c~d': 'sec' }] },
      [{ path: 'a/b.*.c~d', redact: () => 'R' }],
      'test/contract',
      sites
    )
    assert.deepStrictEqual([...sites.keys()], ['/a~1b/0/c~0d'])
  })

  it('keeps the raw original and the last replacement for overlapping directives', () => {
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      { a: 'raw' },
      [
        { path: 'a', redact: () => 'first' },
        { path: 'a', redact: () => 'second' }
      ],
      'test/contract',
      sites
    )
    assert.deepStrictEqual([...sites.entries()], [
      ['/a', { original: 'raw', replacement: 'second' }]
    ])
  })

  it('captures an ancestor original before an earlier leaf redaction', () => {
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      { a: { secret: 'raw' } },
      [
        { path: 'a.secret', redact: () => '[HIDDEN]' },
        { path: 'a', redact: () => '[WHOLE]' }
      ],
      'test/contract',
      sites
    )
    assert.deepStrictEqual(sites.get('/a'), {
      original: { secret: 'raw' },
      replacement: '[WHOLE]'
    })
  })

  it('does not record sites for paths that do not exist', () => {
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      { a: 1 },
      [{ path: 'does.not.exist', redact: () => 'R' }],
      'test/contract',
      sites
    )
    assert.strictEqual(sites.size, 0)
  })

  it('does not mutate the input while tracking sites', () => {
    // The no-sites path is covered above; site tracking takes a different
    // branch (it resolves originals from the input itself), so pin it too.
    const before = { a: { b: 'secret', keep: 1 }, arr: [{ s: 'x' }] }
    const snapshot = JSON.parse(JSON.stringify(before))
    applyRedactions(
      before,
      [
        { path: 'a.b', redact: () => 'R' },
        { path: 'arr.*.s', redact: () => 'R' }
      ],
      'test/contract',
      new Map()
    )
    assert.deepStrictEqual(before, snapshot)
  })

  it('never writes through the input when tracking sites (frozen input)', () => {
    // Site tracking reads pre-redaction originals straight out of the
    // caller's state instead of cloning it, so "we only ever write into the
    // clone" has to hold mechanically, not just by convention. Modules are
    // strict mode, so any write through the input throws here. Overlapping
    // leaf + ancestor directives exercise the ancestor-original path too.
    const deepFreeze = <T>(v: T): T => {
      if (v === null || typeof v !== 'object') return v
      Object.values(v as Record<string, unknown>).forEach(deepFreeze)
      return Object.freeze(v)
    }
    const frozen = deepFreeze({
      a: { secret: 'raw', keep: 1 },
      list: [{ s: 'one' }, { s: 'two' }]
    })
    const sites: RedactionSiteMap = new Map()
    const out = applyRedactions(
      frozen,
      [
        { path: 'a.secret', redact: () => '[HIDDEN]' },
        { path: 'a', redact: () => '[WHOLE]' },
        { path: 'list.*.s', redact: () => '[R]' }
      ],
      'test/contract',
      sites
    )
    assert.deepStrictEqual(out, {
      a: '[WHOLE]',
      list: [{ s: '[R]' }, { s: '[R]' }]
    })
    assert.deepStrictEqual(sites.get('/a'), {
      original: { secret: 'raw', keep: 1 },
      replacement: '[WHOLE]'
    })
  })

  it('records originals as live references into the input, not copies', () => {
    // Deliberate: `original` is only ever compared (and then dropped), so
    // it aliases the caller's state rather than paying for a second
    // full-state clone per projection. Re-introducing a clone here would be
    // a conscious perf regression, hence the identity assertion.
    const input = { a: { secret: 'raw' } }
    const sites: RedactionSiteMap = new Map()
    applyRedactions(
      input,
      [{ path: 'a', redact: () => '[WHOLE]' }],
      'test/contract',
      sites
    )
    assert.strictEqual(sites.get('/a')!.original, input.a)
  })
})

// The acceptance check and the deep rewrite behind the sentinel are two
// separate traversals; they must classify every value identically or the
// journal either persists something lossy or mangles something safe. These
// cases pin the agreement so the two cannot drift apart silently.
describe('journal: JSON-safety acceptance and normalization agree', () => {
  const cyclic: Record<string, unknown> = { keep: 1 }
  cyclic.self = cyclic
  const shared = { s: 1 }
  // Built by deleting an index rather than written as `[, 'x']`, which the
  // linter rejects (`no-sparse-arrays`).
  const sparse: unknown[] = ['a', 'x']
  delete sparse[0]
  // Dense, but carrying a key `JSON.stringify` throws away.
  const extraProp: unknown[] & { extra?: string } = [1, 2]
  extraProp.extra = 'x'
  // Same stowaway, but non-enumerable: JSON ignores it, so must we.
  const hiddenProp: unknown[] = [1, 2]
  Object.defineProperty(hiddenProp, 'extra', { value: 'x', enumerable: false })

  // `safe` is stated per fixture rather than derived, so the test cannot
  // drift along with the implementation it is guarding. `sentinel` and
  // `exactRoundTrip` default to the common case and are only spelled out
  // for the handful of values that legitimately deviate.
  const fixtures: Array<{
    name: string;
    value: unknown;
    safe: boolean;
    // Whether normalization is expected to leave a sentinel behind.
    // Defaults to `!safe`: most rejected values have no JSON equivalent.
    sentinel?: boolean;
    // Whether the stored value is expected to survive `JSON.parse(
    // JSON.stringify(...))` under `deepStrictEqual`. Defaults to true; see
    // the dedicated test below for the two accepted exceptions.
    exactRoundTrip?: boolean;
  }> = [
    { name: 'null', value: null, safe: true },
    { name: 'empty string', value: '', safe: true },
    { name: 'zero', value: 0, safe: true },
    { name: 'false', value: false, safe: true },
    { name: 'nested arrays', value: [1, [2, [3]]], safe: true },
    { name: 'nested plain object', value: { a: { b: [true, 'x'] } }, safe: true },
    // Shared (DAG) references serialize fine; only cycles do not.
    { name: 'shared reference', value: { l: shared, r: shared }, safe: true },
    {
      name: 'null-prototype object',
      value: Object.assign(Object.create(null), { a: 1 }),
      safe: true,
      exactRoundTrip: false
    },
    { name: 'negative zero', value: -0, safe: true, exactRoundTrip: false },
    // A non-enumerable stowaway is invisible to `JSON.stringify`, so the
    // value already round-trips as itself.
    { name: 'array with a non-enumerable extra property', value: hiddenProp, safe: true },
    { name: 'NaN', value: NaN, safe: false },
    { name: 'Infinity', value: Infinity, safe: false },
    { name: 'undefined', value: undefined, safe: false },
    { name: 'BigInt', value: BigInt(1), safe: false },
    { name: 'symbol', value: Symbol('s'), safe: false },
    { name: 'function', value: () => {}, safe: false },
    { name: 'Date', value: new Date(0), safe: false },
    { name: 'Map', value: new Map(), safe: false },
    { name: 'class instance', value: new (class { x = 1 })(), safe: false },
    { name: 'cyclic object', value: cyclic, safe: false },
    // A hole reads as `undefined` but persists as `null`, so an array with
    // one is not the lossless round-trip this gate is checking for.
    { name: 'sparse array', value: sparse, safe: false },
    { name: 'fully sparse array', value: new Array(3), safe: false },
    { name: 'sparse array nested in a safe container', value: { a: [sparse] }, safe: false },
    { name: 'unsafe leaf in a safe container', value: { ok: 1, bad: undefined }, safe: false },
    // Rejected, but repaired by dropping the key rather than by planting a
    // sentinel: that is precisely what JSON persistence would have done.
    {
      name: 'array with an extra non-index property',
      value: extraProp,
      safe: false,
      sentinel: false
    },
    {
      name: 'array with an extra non-index property nested in a safe container',
      value: { a: [extraProp] },
      safe: false,
      sentinel: false
    }
  ]

  const containsSentinel = (v: unknown): boolean => {
    if (v === REDACTION_NON_JSON_SAFE_SENTINEL) return true
    if (v === null || typeof v !== 'object') return false
    return Object.values(v as Record<string, unknown>).some(containsSentinel)
  }

  const redactCapturingWarnings = (
    value: unknown
  ): { value: unknown; warnings: string[] } => {
    const warnings: string[] = []
    const orig = console.warn
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')) }
    try {
      const out = applyRedactions(
        { a: 'original' },
        [{ path: 'a', redact: () => value }],
        'test/contract'
      ) as { a: unknown }
      return { value: out.a, warnings }
    } finally {
      console.warn = orig
    }
  }

  const redactTo = (value: unknown): unknown => redactCapturingWarnings(value).value

  for (const { name, value, safe, sentinel, exactRoundTrip } of fixtures) {
    it(`${safe ? 'accepts' : 'normalizes'} ${name}`, () => {
      const { value: out, warnings } = redactCapturingWarnings(value)
      // The acceptance gate itself: an accepted value is stored untouched
      // and silently, a rejected one always says so exactly once.
      assert.strictEqual(
        warnings.length,
        safe ? 0 : 1,
        safe ? 'accepted values must not warn' : 'rejected values must warn'
      )
      assert.strictEqual(containsSentinel(out), sentinel ?? !safe)
      if (safe) assert.ok(deepEqualJSONType(out, value))
      // The property that actually matters: whatever is stored must survive
      // persistence as the same value, judged by the equality `defaultDiff`
      // uses.
      assert.ok(deepEqualJSONType(JSON.parse(JSON.stringify(out)), out))
      // `deepEqualJSONType` compares arrays index by index, so it cannot see
      // a stowaway non-index key. `deepStrictEqual` can, which is what makes
      // this the assertion that pins the round-trip end to end.
      if (exactRoundTrip ?? true) {
        assert.deepStrictEqual(JSON.parse(JSON.stringify(out)), out)
      }
    })
  }

  it('drops an array\'s non-index properties and names them in the warning', () => {
    const input: unknown[] & { extra?: string } = [1, 2]
    input.extra = 'x'
    const { value: out, warnings } = redactCapturingWarnings(input)
    assert.deepStrictEqual(Object.keys(out as object), ['0', '1'])
    assert.deepStrictEqual(out, [1, 2])
    assert.ok(
      warnings[0].includes('array with non-index properties'),
      `unexpected warning: ${warnings[0]}`
    )
    // The input is left alone; only the projection is repaired.
    assert.strictEqual(input.extra, 'x')
  })

  it('persists accepted values that JSON cannot represent exactly as equivalents', () => {
    // Two accepted shapes come back from JSON differently than they went
    // in: `-0` reads back as `0`, and an object created without a
    // prototype reads back as an ordinary one. Neither is a defect: the
    // journal compares states by own keys and treats `-0` and `0` as the
    // same number, so a reload cannot manufacture a spurious diff. The
    // case is pinned here so a future stricter equality would surface it.
    const negativeZero = redactTo(-0)
    assert.ok(Object.is(negativeZero, -0))
    assert.ok(Object.is(JSON.parse(JSON.stringify(negativeZero)), 0))
    assert.ok(deepEqualJSONType(negativeZero, 0))

    const nullProto = redactTo(Object.assign(Object.create(null), { a: 1 }))
    assert.strictEqual(Object.getPrototypeOf(nullProto), null)
    assert.deepStrictEqual(
      Object.getPrototypeOf(JSON.parse(JSON.stringify(nullProto))),
      Object.prototype
    )
    assert.ok(deepEqualJSONType(nullProto, { a: 1 }))
  })
})

describe('journal: jsonEqual and deepEqualJSONType', () => {
  it('agrees with defaultDiff on what counts as a change', () => {
    // The diff relies on `jsonEqual` being true exactly when `defaultDiff` is
    // empty. `deepEqualJSONType`, which it calls for primitives, agrees too,
    // except on `undefined` inside a value (marked `true` below): the diff
    // and `jsonEqual` read it as JSON does (a key holding it as absent, an
    // array element holding it as `null`), `deepEqualJSONType` tells it apart.
    const samples: Array<[unknown, unknown, boolean?]> = [
      [1, 1],
      [1, 2],
      ['a', 'a'],
      [null, null],
      [null, 0],
      [NaN, NaN],
      [NaN, null],
      [[NaN], [null]],
      [{ a: 1 }, { a: 1 }],
      [{ a: 1 }, { a: 2 }],
      [{ a: 1 }, { a: 1, b: 2 }],
      [{ a: 1, b: 2 }, { a: 1 }],
      [[1, 2], [1, 2]],
      [[1, 2], [1, 2, 3]],
      [[1, 2], { 0: 1, 1: 2 }],
      [{ a: { b: [1, { c: 'x' }] } }, { a: { b: [1, { c: 'x' }] } }],
      [{ a: { b: [1, { c: 'x' }] } }, { a: { b: [1, { c: 'y' }] } }],
      [undefined, undefined],
      [undefined, 1],
      [{ a: undefined }, {}, true],
      [[undefined, 1], [null, 1], true]
    ]
    for (const [a, b, undefinedInside = false] of samples) {
      const label = `${inspect(a)} vs ${inspect(b)}`
      const unchanged = defaultDiff(a, b).length === 0
      assert.strictEqual(jsonEqual(a, b), unchanged, `jsonEqual disagreed on ${label}`)
      if (undefinedInside) assert.strictEqual(unchanged, true, label)
      assert.strictEqual(
        deepEqualJSONType(a, b),
        unchanged && !undefinedInside,
        `deepEqualJSONType disagreed on ${label}`
      )
    }
  })

  it('compares own properties only', () => {
    // Null-prototype objects are the common shape in Chelonia state.
    const nullProto = Object.assign(Object.create(null), { a: 1 })
    assert.strictEqual(deepEqualJSONType(nullProto, { a: 1 }), true)
    assert.strictEqual(deepEqualJSONType(Object.create(null), {}), true)
    // Same key count, different keys: not equal (and the diff agrees).
    assert.strictEqual(deepEqualJSONType({ a: 1 }, { b: 1 }), false)
    assert.ok(defaultDiff({ a: 1 }, { b: 1 }).length > 0)
  })

  it('treats non-plain containers as equal only by reference', () => {
    // Matches defaultDiff, which emits a wholesale replace for values it
    // won't recurse into.
    const d = new Date(0)
    assert.strictEqual(deepEqualJSONType(d, d), true)
    assert.strictEqual(deepEqualJSONType(new Date(0), new Date(0)), false)
    assert.strictEqual(deepEqualJSONType(Object.create({ inherited: 1 }), {}), false)
  })
})

// `jsonEqualWithin` repeats `jsonEqual` with a budget, as two traversals so
// that `jsonEqual` stays small; they must answer alike or pairing and
// alignment disagree on which elements are equal. Both must be true exactly
// when `defaultDiff` is empty. Random values, most of them compared with a
// copy that JSON reads the same, pin the agreement; extend the generator
// when any of the three learns a new kind of value.
describe('journal: jsonEqualWithin answers as jsonEqual', () => {
  const next = seededRandom(0x6a50)
  const int = (n: number) => Math.floor(next() * n)
  const pick = <T>(xs: T[]): T => xs[int(xs.length)]
  const fn = () => 1
  const date = new Date(0)
  const leaves: unknown[] = [
    undefined, null, 0, -0, 1, NaN, Infinity, -Infinity, '', 'a', true, false,
    fn, () => 1, Symbol.for('s'), Symbol('s'), BigInt(1), date, new Date(0),
    new Map(), new (class { x = 1 })()
  ]
  const KEYS = ['a', 'b', 'c', '0']
  const gen = (depth: number): unknown => {
    if (depth === 0 || next() < 0.35) return pick(leaves)
    if (next() < 0.4) {
      const arr: unknown[] = new Array(int(5))
      // Some indices stay holes.
      for (let i = 0; i < arr.length; i++) if (next() < 0.9) arr[i] = gen(depth - 1)
      return arr
    }
    const obj: Record<string, unknown> = next() < 0.15 ? Object.create(null) : {}
    for (let n = int(4); n > 0; n--) obj[pick(KEYS)] = gen(depth - 1)
    return obj
  }
  // A copy that JSON reads the same, but for an occasional real change:
  // holes, `undefined` and `null` elements swapped, keys holding
  // `undefined` dropped or added, `-0` for `0`, other prototypes.
  const variant = (v: unknown): unknown => {
    if (next() < 0.05) return gen(2)
    if (Array.isArray(v)) {
      const out: unknown[] = new Array(v.length)
      for (let i = 0; i < v.length; i++) {
        const x = v[i]
        if (x == null && next() < 0.5) {
          const r = int(3)
          if (r > 0) out[i] = r === 1 ? undefined : null
        } else if (i in v) {
          out[i] = variant(x)
        }
      }
      if (next() < 0.05) out.push(pick(leaves))
      return out
    }
    if (v !== null && typeof v === 'object') {
      const proto = Object.getPrototypeOf(v)
      if (proto !== Object.prototype && proto !== null) return v
      const out: Record<string, unknown> = next() < 0.1 ? Object.create(null) : {}
      for (const k of Object.keys(v)) {
        const x = (v as Record<string, unknown>)[k]
        if (x === undefined && next() < 0.5) continue
        out[k] = variant(x)
      }
      if (next() < 0.2) out[pick(KEYS)] = undefined
      return out
    }
    if (Object.is(v, 0) && next() < 0.5) return -0
    return v
  }

  it('compares own keys only', () => {
    // `JSON.parse` makes `__proto__` an own key. The other object has as
    // many keys, but only inherits that one, whose value there
    // (`Object.prototype`) has no keys either.
    const withProto = JSON.parse('{"__proto__":{}}')
    for (const [b, a] of [[withProto, { z: {} }], [{ z: {} }, withProto]]) {
      assert.strictEqual(jsonEqual(b, a), false)
      assert.strictEqual(jsonEqualWithin(b, a, { left: Infinity, keys: new Map() }), false)
    }
  })

  it('gives the same answer as long as the budget lasts', () => {
    let equal = 0
    for (let i = 0; i < 20000; i++) {
      const b = gen(4)
      const a = next() < 0.8 ? variant(b) : gen(4)
      // Shared by the four comparisons, as a pairing shares it (see
      // `definedKeys`): keys listed for one comparison serve the next.
      const keys = new Map<object, string[]>()
      for (const [x, y] of [[b, a], [a, b]]) {
        const expected = jsonEqual(x, y)
        if (expected) equal++
        const check = (got: boolean, want: boolean, what = 'jsonEqualWithin') => {
          if (got === want) return
          assert.fail(
            `${what}: ${got}, not ${want}, for ${inspect(x, { depth: 9 })} vs ${inspect(y, { depth: 9 })}`
          )
        }
        check(defaultDiff(x, y).length === 0, expected, 'defaultDiff is empty')
        check(jsonEqualWithin(x, y, { left: Infinity, keys }), expected)
        // A finite budget may run out (`left` below 0, false); until then
        // the answer is the same.
        const work = { left: int(40), keys }
        const got = jsonEqualWithin(x, y, work)
        check(got, work.left >= 0 ? expected : false)
      }
    }
    // Both answers are well represented.
    assert.ok(equal > 10000 && equal < 30000, `${equal} of 40000 equal`)
  })
})

describe('journal: synthesizeRedactedChangeOps', () => {
  const sites = (
    entries: Array<[string, unknown, unknown]>
  ): RedactionSiteMap => new Map(
    entries.map(([p, original, replacement]) => [p, { original, replacement }])
  )

  it('marks a change that the redacted projection hides', () => {
    const out = synthesizeRedactedChangeOps(
      [],
      sites([['/a/b', 'raw1', '[R]']]),
      sites([['/a/b', 'raw2', '[R]']]),
      { a: { b: '[R]' } }
    )
    assert.deepStrictEqual(out, [
      { op: 'replace', path: '/a/b', value: '[R]', redacted: true }
    ])
  })

  it('is an identity edit: reconstruction is unaffected', () => {
    const before = { a: { b: '[R]' }, n: 1 }
    const after = { a: { b: '[R]' }, n: 2 }
    const patch = synthesizeRedactedChangeOps(
      defaultDiff(before, after),
      sites([['/a/b', 'raw1', '[R]']]),
      sites([['/a/b', 'raw2', '[R]']]),
      after
    )
    assert.strictEqual(patch.length, 2)
    assert.deepStrictEqual(defaultApplyPatch(before, patch), after)
  })

  it('emits nothing when the underlying value did not change', () => {
    const out = synthesizeRedactedChangeOps(
      [],
      sites([['/a/b', { deep: [1] }, '[R]']]),
      sites([['/a/b', { deep: [1] }, '[R]']]),
      { a: { b: '[R]' } }
    )
    assert.deepStrictEqual(out, [])
  })

  it('skips leaves the patch already covers', () => {
    // Covers the exact location and an ancestor replaced wholesale. A
    // *descendant* operation deliberately does NOT suppress a marker — see
    // the container-redactor test below.
    const beforeSites = sites([
      ['/exact', 'raw1', '[R]'],
      ['/parent/child', 'raw1', '[R]']
    ])
    const afterSites = sites([
      ['/exact', 'raw2', '[R]'],
      ['/parent/child', 'raw2', '[R]']
    ])
    const patch: JournalPatch[] = [
      { op: 'replace', path: '/exact', value: '[R]' },
      { op: 'replace', path: '/parent', value: { child: '[R]' } }
    ]
    const out = synthesizeRedactedChangeOps(patch, beforeSites, afterSites, {
      exact: '[R]',
      parent: { child: '[R]' }
    })
    assert.deepStrictEqual(out, patch)
  })

  // The tests below run the full redact → diff → synthesize pipeline so the
  // site maps and the diff are guaranteed mutually consistent — shapes that
  // cannot arise from `applyRedactions` (e.g. a string leaf with children)
  // are impossible to construct here by design.
  const containerRedactions: JournalRedaction[] = [{
    // Keep `id`/`ring` visible, hide `data`: the natural partial-redactor
    // shape for key material.
    path: 'k.*',
    redact: (v: unknown) => ({ ...(v as Record<string, unknown>), data: '[R]' })
  }]

  const runPipeline = (
    before: unknown,
    after: unknown,
    redactions: JournalRedaction[]
  ): {
    patch: JournalPatch[]
    redactedBefore: unknown
    redactedAfter: unknown
    beforeSites: RedactionSiteMap
    afterSites: RedactionSiteMap
  } => {
    const beforeSites: RedactionSiteMap = new Map()
    const afterSites: RedactionSiteMap = new Map()
    const redactedBefore = applyRedactions(before, redactions, 'test', beforeSites)
    const redactedAfter = applyRedactions(after, redactions, 'test', afterSites)
    const patch = synthesizeRedactedChangeOps(
      defaultDiff(redactedBefore, redactedAfter),
      beforeSites,
      afterSites,
      redactedAfter
    )
    return { patch, redactedBefore, redactedAfter, beforeSites, afterSites }
  }

  const assertReplayIsIdentity = (
    patch: JournalPatch[],
    redactedBefore: unknown,
    redactedAfter: unknown
  ): void => {
    assert.deepStrictEqual(
      defaultApplyPatch(structuredClone(redactedBefore), patch),
      redactedAfter
    )
  }

  it('marks a hidden change even when a visible sibling changed', () => {
    // Regression for the issue: a container-returning redactor used to make
    // the visible `ring` change suppress the marker for the hidden `data`
    // change, so the journal looked like only `ring` had moved.
    const before = { k: { a: { id: 'a', data: 'SECRET-1', ring: 1 } } }
    const after = { k: { a: { id: 'a', data: 'SECRET-2', ring: 2 } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      before, after, containerRedactions
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/k/a/ring', value: 2 },
      {
        op: 'replace',
        path: '/k/a',
        value: { id: 'a', data: '[R]', ring: 2 },
        redacted: true
      }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('does not mark when only the visible part of a container redactor changed', () => {
    // Guards the fix: a marker must not be invented when the hidden part is
    // unchanged. `data` is identical on both sides.
    const before = { k: { a: { id: 'a', data: 'SAME', ring: 1 } } }
    const after = { k: { a: { id: 'a', data: 'SAME', ring: 2 } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      before, after, containerRedactions
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/k/a/ring', value: 2 }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('emits no marker when a hole becomes null (a no-op per defaultDiff)', () => {
    // Every traversal in the module reads an array hole as `null` (see
    // `readIndex`), so a hole turning into an explicit `null` is not a
    // change at all. Resolving the pre-redaction original used to read
    // the hole as `undefined`, which made it compare unequal to `null`
    // and invented a marker for an event that did nothing.
    const holeRedactions: JournalRedaction[] = [{ path: 'arr.*', redact: () => '[R]' }]
    const mkHole = (): unknown[] => {
      const a: unknown[] = ['a', 'x']
      delete a[0]
      return a
    }
    const forward = runPipeline({ arr: mkHole() }, { arr: [null, 'x'] }, holeRedactions)
    assert.deepStrictEqual(forward.patch, [])
    assertReplayIsIdentity(forward.patch, forward.redactedBefore, forward.redactedAfter)

    const backward = runPipeline({ arr: [null, 'x'] }, { arr: mkHole() }, holeRedactions)
    assert.deepStrictEqual(backward.patch, [])
    assertReplayIsIdentity(backward.patch, backward.redactedBefore, backward.redactedAfter)
  })

  // A redactor that reshapes its container: the source leaf
  // `/profile/name` is projected to `/profile`, so projected and source
  // pointer paths stop corresponding.
  const reshapingRedactions: JournalRedaction[] = [{
    path: 'a',
    redact: (v: unknown) => {
      const profile = (v as { profile: { name: string } }).profile
      return { profile: profile.name }
    }
  }]

  it('marks a hidden deletion under a reshaping container redactor', () => {
    // Regression: the visible `/a/profile` op used to be treated as
    // covering the original descendant `/a/profile/secret`, silently
    // dropping the marker for the deletion.
    const before = { a: { profile: { name: 'Alice', secret: 'old' } } }
    const after = { a: { profile: { name: 'Bob' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      before, after, reshapingRedactions
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/a/profile', value: 'Bob' },
      { op: 'replace', path: '/a', value: { profile: 'Bob' }, redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('marks a hidden addition under a reshaping container redactor', () => {
    const before = { a: { profile: { name: 'Alice' } } }
    const after = { a: { profile: { name: 'Bob', secret: 'new' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      before, after, reshapingRedactions
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/a/profile', value: 'Bob' },
      { op: 'replace', path: '/a', value: { profile: 'Bob' }, redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('conservatively marks when a lossy projection changed but hidden parts cannot be verified', () => {
    // Only `profile.name` changed and `secret` stayed put, but the
    // reshaping projection provides no way to verify that. The extra
    // identity marker is noise; a suppressed one would lose information.
    const before = { a: { profile: { name: 'Alice', secret: 'same' } } }
    const after = { a: { profile: { name: 'Bob', secret: 'same' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      before, after, reshapingRedactions
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/a/profile', value: 'Bob' },
      { op: 'replace', path: '/a', value: { profile: 'Bob' }, redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('does not mark when the two diffs align an array differently', () => {
    // Regression: only the visible flags changed. The originals differ by one
    // `replace` per flag, but with every secret shown alike the projections
    // are aligned as if the first element had moved, and the operations of
    // the one diff missing from the other raised a marker holding all of `box`.
    const box = (flags: boolean[]) => ({
      box: { items: flags.map((on, i) => ({ on, secret: `s${i}` })) }
    })
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      box([true, false, true]), box([false, true, true]), [{
        path: 'box',
        redact: (v: unknown) => ({
          items: (v as { items: Array<{ on: boolean }> }).items
            .map(({ on }) => ({ on, secret: '[R]' }))
        })
      }]
    )
    assert.deepStrictEqual(patch, [
      { op: 'remove', path: '/box/items/0' },
      { op: 'add', path: '/box/items/1', value: { on: true, secret: '[R]' } }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('marks a hidden change when a derived field changed next to it', () => {
    // The projections show that something changed, but not the value itself.
    const email = (v: unknown) => {
      const [local, domain] = (v as string).split('@')
      return { local: '[R]', len: local.length, domain }
    }
    const byEmail = runPipeline(
      { email: 'alice@x.com' }, { email: 'bobby@y.com' }, [{ path: 'email', redact: email }]
    )
    assert.deepStrictEqual(byEmail.patch, [
      { op: 'replace', path: '/email/domain', value: 'y.com' },
      {
        op: 'replace',
        path: '/email',
        value: { local: '[R]', len: 5, domain: 'y.com' },
        redacted: true
      }
    ])
    assertReplayIsIdentity(byEmail.patch, byEmail.redactedBefore, byEmail.redactedAfter)

    const byNote = runPipeline({ note: 'abc' }, { note: 'wxyz' }, [{
      path: 'note',
      redact: (v: unknown) => ({ len: (v as string).length, value: '[R]' })
    }])
    assert.deepStrictEqual(byNote.patch, [
      { op: 'replace', path: '/note/len', value: 4 },
      { op: 'replace', path: '/note', value: { len: 4, value: '[R]' }, redacted: true }
    ])
    assertReplayIsIdentity(byNote.patch, byNote.redactedBefore, byNote.redactedAfter)
  })

  it('marks a truncated text edited in a ring that shifted under its redactor', () => {
    // The edited survivor looks unchanged, as only its cut-off end differs.
    const msg = (i: number, text: string) => ({ hash: `h${i}`, text })
    const kept = [msg(3, 'qux-1'), msg(4, 'zip-1')]
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      { box: [msg(1, 'foo-1'), msg(2, 'bar-1'), ...kept] },
      { box: [msg(2, 'bar-EDIT'), ...kept, msg(5, 'new-1')] },
      [{
        path: 'box',
        redact: (v: unknown) => (v as Array<{ hash: string; text: string }>)
          .map((m) => ({ ...m, text: `${m.text.slice(0, 3)}…` }))
      }]
    )
    assert.deepStrictEqual(patch, [
      { op: 'remove', path: '/box/0' },
      { op: 'add', path: '/box/3', value: msg(5, 'new…') },
      {
        op: 'replace',
        path: '/box',
        value: [msg(2, 'bar…'), msg(3, 'qux…'), msg(4, 'zip…'), msg(5, 'new…')],
        redacted: true
      }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('keeps markers JSON-safe when a redactor returns undefined', () => {
    // `() => undefined` is the natural "erase the value" redactor. It used
    // to produce `value: undefined` markers that lose their `value` member
    // in JSON persistence, after which reconstruct rejects the patch.
    const orig = console.warn
    console.warn = () => {}
    try {
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { s: 'raw1' }, { s: 'raw2' },
        [{ path: 's', redact: () => undefined }]
      )
      assert.strictEqual(patch.length, 1)
      assert.strictEqual(patch[0].redacted, true)
      assert.strictEqual(
        (patch[0] as { value: unknown }).value,
        REDACTION_NON_JSON_SAFE_SENTINEL
      )
      const persisted = JSON.parse(JSON.stringify(patch)) as JournalPatch[]
      assert.deepStrictEqual(persisted, patch)
      assert.deepStrictEqual(
        defaultApplyPatch(redactedBefore, persisted),
        redactedAfter
      )
    } finally {
      console.warn = orig
    }
  })

  it('still marks hidden changes when a redactor mutates its path argument', () => {
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      { a: { b: 'raw1' } }, { a: { b: 'raw2' } },
      [{
        path: 'a.b',
        redact: (v: unknown, path: string[]) => { path.reverse(); return '[R]' }
      }]
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/a/b', value: '[R]', redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('marks a change hidden by a constant leaf redactor', () => {
    const before = { k: { a: { id: 'a', data: 'SECRET-1' } } }
    const after = { k: { a: { id: 'a', data: 'SECRET-2' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(before, after, [
      { path: 'k.*.data', redact: () => '[R]' }
    ])
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/k/a/data', value: '[R]', redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('does not mark when a value-dependent redactor already surfaces the change', () => {
    const before = { k: { a: { id: 'a', data: 'SECRET-1' } } }
    const after = { k: { a: { id: 'a', data: 'SECRET-2' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(before, after, [
      { path: 'k.*.data', redact: shortHashRedactor }
    ])
    assert.strictEqual(patch.length, 1)
    assert.notStrictEqual(patch[0].redacted, true)
    assert.strictEqual(patch[0].path, '/k/a/data')
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('does not mark when nothing changed', () => {
    const before = { k: { a: { id: 'a', data: 'SAME', ring: 1 } } }
    const after = { k: { a: { id: 'a', data: 'SAME', ring: 1 } } }
    const { patch } = runPipeline(before, after, containerRedactions)
    assert.deepStrictEqual(patch, [])
  })

  it('marks overlapping directives when the ancestor runs first', () => {
    const before = { k: { a: { id: 'a', data: 'SECRET-1' } } }
    const after = { k: { a: { id: 'a', data: 'SECRET-2' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(before, after, [
      { path: 'k.*', redact: () => '[WHOLE]' },
      { path: 'k.*.data', redact: () => '[HIDDEN]' }
    ])
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/k/a', value: '[WHOLE]', redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('marks overlapping directives when the leaf runs first', () => {
    const before = { k: { a: { id: 'a', data: 'SECRET-1' } } }
    const after = { k: { a: { id: 'a', data: 'SECRET-2' } } }
    const { patch, redactedBefore, redactedAfter } = runPipeline(before, after, [
      { path: 'k.*.data', redact: () => '[HIDDEN]' },
      { path: 'k.*', redact: () => '[WHOLE]' }
    ])
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/k/a', value: '[WHOLE]', redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('stays linear when every key has a hidden and a visible change', () => {
    // Correctness at scale (wall-clock is asserted out-of-band, not in CI).
    // 1500 keys each changing `data` (hidden) and `ring` (visible) used to
    // be quadratic: one `patchCovers` scan per site over the whole patch.
    const n = 1500
    const makeState = (salt: string, ring: number) => {
      const authorizedKeys: Record<string, unknown> = {}
      for (let i = 0; i < n; i++) {
        authorizedKeys['key' + i] = {
          id: 'key' + i,
          data: 'SECRET-' + salt + '-' + i,
          ring
        }
      }
      return { _vm: { authorizedKeys } }
    }
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      makeState('a', 1), makeState('b', 2),
      [{ path: '_vm.authorizedKeys.*.data', redact: () => '[R]' }]
    )
    const markers = patch.filter((p) => p.redacted === true)
    assert.strictEqual(markers.length, n)
    assert.strictEqual(patch.length, n * 2)
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  it('emits nothing when the whole state was replaced at the root', () => {
    const out = synthesizeRedactedChangeOps(
      [{ op: 'replace', path: '', value: { a: { b: '[R]' } } }],
      sites([['/a/b', 'raw1', '[R]']]),
      sites([['/a/b', 'raw2', '[R]']]),
      { a: { b: '[R]' } }
    )
    assert.strictEqual(out.length, 1)
  })

  it('skips leaves that are absent from the after-state', () => {
    // An overlapping directive can redact an ancestor wholesale, leaving
    // the nested leaf unreachable. A `replace` there would throw on
    // replay, so it must not be emitted.
    const out = synthesizeRedactedChangeOps(
      [],
      sites([['/a/b', 'raw1', '[R]']]),
      sites([['/a/b', 'raw2', '[R]']]),
      { a: '[WHOLE]' }
    )
    assert.deepStrictEqual(out, [])
  })

  it('skips leaves that are new (the diff already reports the add)', () => {
    const out = synthesizeRedactedChangeOps(
      [{ op: 'add', path: '/a', value: { b: '[R]' } }],
      new Map(),
      sites([['/a/b', 'raw', '[R]']]),
      { a: { b: '[R]' } }
    )
    assert.strictEqual(out.length, 1)
  })

  it('returns the original array when there is nothing to mark', () => {
    const patch: JournalPatch[] = [{ op: 'remove', path: '/x' }]
    assert.strictEqual(
      synthesizeRedactedChangeOps(patch, new Map(), new Map(), {}),
      patch
    )
  })

  it('marks a hidden change in a record edited in place', () => {
    // A record replaced in place is diffed field by field even when half
    // of its fields changed, so its hidden change is marked.
    const job = (payload: string, status: string) => ({ payload, status })
    const { patch, redactedBefore, redactedAfter } = runPipeline(
      { jobs: [job('secret', 'pending')] },
      { jobs: [job('secret 2', 'done')] },
      [{ path: 'jobs.*.payload', redact: () => '[R]' }]
    )
    assert.deepStrictEqual(patch, [
      { op: 'replace', path: '/jobs/0/status', value: 'done' },
      { op: 'replace', path: '/jobs/0/payload', value: '[R]', redacted: true }
    ])
    assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
  })

  describe('on arrays that shift', () => {
    const msg = (i: number) => ({ hash: `h${i}`, height: i, text: `secret ${i}` })
    const ring = (start: number) => Array.from({ length: 6 }, (_, k) => msg(start + k))
    const textRedaction: JournalRedaction[] = [
      { path: 'messages.*.text', redact: () => '[R]' }
    ]
    const markersOf = (patch: JournalPatch[]) =>
      patch.filter((p) => p.redacted === true).map((p) => p.path)

    it('emits no marker for messages that only moved', () => {
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { messages: ring(0) }, { messages: ring(1) }, textRedaction
      )
      assert.deepStrictEqual(patch, [
        { op: 'remove', path: '/messages/0' },
        { op: 'add', path: '/messages/5', value: { ...msg(6), text: '[R]' } }
      ])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
      // A message prepended and one appended in the same event.
      const both = runPipeline(
        { messages: ring(0) }, { messages: [msg(9), ...ring(0), msg(6)] }, textRedaction
      )
      assert.deepStrictEqual(both.patch, [
        { op: 'add', path: '/messages/0', value: { ...msg(9), text: '[R]' } },
        { op: 'add', path: '/messages/7', value: { ...msg(6), text: '[R]' } }
      ])
      assertReplayIsIdentity(both.patch, both.redactedBefore, both.redactedAfter)
    })

    it('emits no marker for messages kept when a batch was dropped at once', () => {
      // Paired by position, each message kept would be compared with another
      // one's text and marked.
      const log = (start: number, n: number) => Array.from({ length: n }, (_, k) => msg(start + k))
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { messages: log(0, 200) }, { messages: log(100, 101) }, textRedaction
      )
      assert.strictEqual(patch.length, 101)
      assert.deepStrictEqual(markersOf(patch), [])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
      const after = log(100, 101)
      after[60].text = 'secret edited'
      const edited = runPipeline({ messages: log(0, 200) }, { messages: after }, textRedaction)
      assert.deepStrictEqual(markersOf(edited.patch), ['/messages/60/text'])
      assertReplayIsIdentity(edited.patch, edited.redactedBefore, edited.redactedAfter)
    })

    it('marks a hidden edit of a surviving message at its after index', () => {
      // Message `edited` lands on index `edited - 1`: msg 1 on index 0, the
      // very index the `remove` names, msg 3 past it.
      for (const edited of [1, 3]) {
        const after = ring(1)
        after[edited - 1].text = 'secret edited'
        const { patch, redactedBefore, redactedAfter } = runPipeline(
          { messages: ring(0) }, { messages: after }, textRedaction
        )
        assert.deepStrictEqual(markersOf(patch), [`/messages/${edited - 1}/text`])
        assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
      }
    })

    it('maps sites under an escaped key and in a root array', () => {
      const after = ring(1)
      after[2].text = 'secret edited'
      const escaped = runPipeline(
        { 'm/s~g': ring(0) },
        { 'm/s~g': after },
        [{ path: 'm/s~g.*.text', redact: () => '[R]' }]
      )
      assert.deepStrictEqual(markersOf(escaped.patch), ['/m~1s~0g/2/text'])
      assertReplayIsIdentity(escaped.patch, escaped.redactedBefore, escaped.redactedAfter)
      const root = runPipeline(ring(0), after, [{ path: '*.text', redact: () => '[R]' }])
      assert.deepStrictEqual(markersOf(root.patch), ['/2/text'])
      assertReplayIsIdentity(root.patch, root.redactedBefore, root.redactedAfter)
    })

    it('follows elements through nested arrays that both shifted', () => {
      // Room r0 is dropped and r1's messages shifted: the edited message,
      // now at /rooms/0/messages/2, was at /rooms/1/messages/3.
      const room = (id: string, start: number) =>
        ({ id, messages: Array.from({ length: 5 }, (_, k) => msg(start + k)) })
      const edited = room('r1', 1)
      edited.messages[2].text = 'secret edited'
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { rooms: [room('r0', 100), room('r1', 0)] }, { rooms: [edited] },
        [{ path: 'rooms.*.messages.*.text', redact: () => '[R]' }]
      )
      assert.deepStrictEqual(markersOf(patch), ['/rooms/0/messages/2/text'])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
    })

    it('marks a hidden edit of the successor of a deleted message', () => {
      const after = ring(0)
      after.splice(2, 1)
      after[2].text = 'secret edited'
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { messages: ring(0) }, { messages: after }, textRedaction
      )
      assert.deepStrictEqual(patch.filter((p) => !p.redacted), [
        { op: 'remove', path: '/messages/2' }
      ])
      assert.deepStrictEqual(markersOf(patch), ['/messages/2/text'])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
    })

    it('marks a hidden edit of a message that held undefined, next to a deleted one', () => {
      // The previous event left optional keys `undefined` on message 1, and
      // this event's after-state, a JSON copy, lacks them. Read as present,
      // they kept message 1 from matching its old version (or, when it also
      // changed visibly, from pairing with it): it was removed and added
      // again, so its hidden edit went unmarked.
      const optional = {
        replyTo: undefined, editedAt: undefined, pinned: undefined, unread: undefined
      }
      const before = { messages: [msg(0), { ...msg(1), ...optional }, msg(2)] }
      for (const height of [1, 10]) {
        const after = { messages: [{ ...msg(1), height, text: 'secret edited' }, msg(2)] }
        const { patch, redactedBefore, redactedAfter } = runPipeline(before, after, textRedaction)
        const visible: JournalPatch[] = [{ op: 'remove', path: '/messages/0' }]
        if (height !== 1) visible.push({ op: 'replace', path: '/messages/0/height', value: height })
        assert.deepStrictEqual(patch.filter((p) => !p.redacted), visible)
        assert.deepStrictEqual(markersOf(patch), ['/messages/0/text'])
        assert.deepStrictEqual(jsonCopy(defaultApplyPatch(redactedBefore, patch)), redactedAfter)
      }
    })

    it('marks a whole-array site only when a hidden part changed', () => {
      const wholeArray: JournalRedaction[] = [{
        path: 'messages',
        redact: (v: unknown) =>
          (v as Array<{ text: string }>).map((m) => ({ ...m, text: '[R]' }))
      }]
      const shifted = runPipeline({ messages: ring(0) }, { messages: ring(1) }, wholeArray)
      assert.deepStrictEqual(markersOf(shifted.patch), [])
      const after = ring(1)
      after[2].text = 'secret edited'
      const edited = runPipeline({ messages: ring(0) }, { messages: after }, wholeArray)
      assert.deepStrictEqual(markersOf(edited.patch), ['/messages'])
      assertReplayIsIdentity(edited.patch, edited.redactedBefore, edited.redactedAfter)
    })

    it('emits no marker for an unrelated message that took the slot next to a removed one', () => {
      // msg 0 is dropped and msg 9 replaces msg 1 in the same event.
      const after = [msg(9), ...ring(0).slice(2)]
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { messages: ring(0) }, { messages: after }, textRedaction
      )
      assert.deepStrictEqual(patch, [
        { op: 'remove', path: '/messages/1' },
        { op: 'remove', path: '/messages/0' },
        { op: 'add', path: '/messages/0', value: { ...msg(9), text: '[R]' } }
      ])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
    })

    it('marks a hidden edit of a list next to a removed one that shares fewer items', () => {
      // Row 1 is edited and gets the hidden value of row 0, which is
      // removed. Diffed with row 0, it would seem to have kept that value.
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        [[1, 2, 8, 9, 's1'], [1, 2, 3, 4, 's2']], [[1, 2, 3, 5, 's1']],
        [{ path: '*.4', redact: () => '[R]' }]
      )
      assert.deepStrictEqual(patch, [
        { op: 'remove', path: '/0' },
        { op: 'replace', path: '/0/3', value: 5 },
        { op: 'replace', path: '/0/4', value: '[R]', redacted: true }
      ])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
    })

    it('treats an array positionally when the patch is not in defaultDiff order', () => {
      // An `add` before a `remove`, `add`s out of ascending order,
      // `remove`s out of descending order or an index that is not
      // canonical, such as `-`, in the same array (e.g. from a custom diff)
      // give no reliable alignment, so sites compare by pointer, and each
      // `remove` or `add` covers its index as it does for any custom patch.
      const { redactedBefore, redactedAfter, beforeSites, afterSites } = runPipeline(
        { messages: ring(0) }, { messages: ring(1) }, textRedaction
      )
      const remove: JournalPatch = { op: 'remove', path: '/messages/0' }
      const add = (index: string): JournalPatch =>
        ({ op: 'add', path: `/messages/${index}`, value: { ...msg(6), text: '[R]' } })
      for (const [patch, marked] of [
        [[add('6'), remove], [1, 2, 3, 4, 5]],
        [
          [
            { op: 'remove', path: '/messages/4' },
            remove,
            add('4'),
            { op: 'add', path: '/messages/3', value: { ...msg(4), text: '[R]' } }
          ],
          [1, 2, 5]
        ],
        [
          [
            remove,
            { op: 'remove', path: '/messages/3' },
            { op: 'add', path: '/messages/3', value: { ...msg(4), text: '[R]' } },
            add('5')
          ],
          [1, 2, 4]
        ],
        [[remove, add('-')], [1, 2, 3, 4, 5]]
      ] as Array<[JournalPatch[], number[]]>) {
        assert.deepStrictEqual(defaultApplyPatch(redactedBefore, patch), redactedAfter)
        assert.deepStrictEqual(
          markersOf(synthesizeRedactedChangeOps(patch, beforeSites, afterSites, redactedAfter)),
          marked.map((i) => `/messages/${i}/text`)
        )
      }
    })

    it('treats an array positionally when the patch adds or removes twice at one index', () => {
      // `defaultDiff` never does, so this is out of its order too. By
      // pointer, the secret at /1 is `b` before and after, and the patch
      // covers /0, so there is no marker.
      const add: JournalPatch = { op: 'add', path: '/0', value: '[R]' }
      const remove: JournalPatch = { op: 'remove', path: '/0' }
      for (const [before, after, patch] of [
        [['a', 'b'], ['c', 'b', 'a', 'b'], [add, add]],
        [['a', 'b', 'c', 'b'], ['c', 'b'], [remove, remove]]
      ] as Array<[string[], string[], JournalPatch[]]>) {
        const { redactedBefore, redactedAfter, beforeSites, afterSites } = runPipeline(
          before, after, [{ path: '*', redact: () => '[R]' }]
        )
        assert.deepStrictEqual(defaultApplyPatch(redactedBefore, patch), redactedAfter)
        assert.deepStrictEqual(
          synthesizeRedactedChangeOps(patch, beforeSites, afterSites, redactedAfter), patch
        )
      }
    })

    it('emits no marker for messages that only moved in a short ring that dropped most', () => {
      // Once the text is redacted, only the hash tells these messages
      // apart, so pairing by position takes fewer operations, but it would
      // mark the text of every message, including the 2 that only moved.
      const note = (i: number) => ({ hash: `h${i}`, text: `secret ${i}` })
      const { patch, redactedBefore, redactedAfter } = runPipeline(
        { messages: [0, 1, 2, 3, 4].map(note) },
        { messages: [3, 4, 5, 6, 7].map(note) },
        textRedaction
      )
      assert.deepStrictEqual(patch, [
        { op: 'remove', path: '/messages/2' },
        { op: 'remove', path: '/messages/1' },
        { op: 'remove', path: '/messages/0' },
        ...[5, 6, 7].map((i) =>
          ({ op: 'add', path: `/messages/${i - 3}`, value: { ...note(i), text: '[R]' } }))
      ])
      assertReplayIsIdentity(patch, redactedBefore, redactedAfter)
    })
  })
})

describe('journal: hasHiddenChange', () => {
  const site = (original: unknown, replacement: unknown) => ({ original, replacement })

  it('reports a hidden change when the projection is constant', () => {
    assert.strictEqual(
      hasHiddenChange(site('SECRET-1', '[R]'), site('SECRET-2', '[R]')),
      true
    )
  })

  it('reports no hidden change when the projection moved too', () => {
    // Value-dependent redactor: the change is visible in the projection.
    assert.strictEqual(
      hasHiddenChange(site('SECRET-1', 'hashA'), site('SECRET-2', 'hashB')),
      false
    )
  })

  it('reports no hidden change when the originals are equal', () => {
    assert.strictEqual(
      hasHiddenChange(site('SAME', '[R]'), site('SAME', '[R]')),
      false
    )
  })

  it('reports no hidden change when the originals differ only by undefined', () => {
    // JSON drops a key holding `undefined` and writes `null` for an array
    // element holding it, so the originals have the same JSON.
    assert.strictEqual(
      hasHiddenChange(site({ a: 1, b: undefined }, '[R]'), site({ a: 1 }, '[R]')),
      false
    )
    assert.strictEqual(
      hasHiddenChange(site([undefined, 'x'], '[R]'), site([null, 'x'], '[R]')),
      false
    )
    // Also where the two elements look swapped: `jsonEqual` compares each
    // with the one at its index, and the JSON is still the same.
    assert.strictEqual(
      hasHiddenChange(site([{ x: undefined }, {}], '[R]'), site([{}, { x: undefined }], '[R]')),
      false
    )
    assert.strictEqual(
      hasHiddenChange(site({ a: 1, b: undefined }, '[R]'), site({ a: 2 }, '[R]')),
      true
    )
  })

  it('stops comparing the originals at their first difference', () => {
    // Under a constant redactor the first difference decides, so a large
    // hidden value must not be walked (or diffed and cloned) any further.
    let reads = 0
    const counted = (values: unknown[]): unknown[] => {
      const arr: unknown[] = []
      values.forEach((v, i) => Object.defineProperty(arr, i, {
        get: () => { reads++; return v },
        enumerable: true
      }))
      return arr
    }
    const ids = Array.from({ length: 100 }, (_, i) => i)
    const before = counted(ids.map((i) => ({ id: i })))
    const after = counted(ids.map((i) => ({ id: i + 1 })))
    assert.strictEqual(hasHiddenChange(site(before, '[R]'), site(after, '[R]')), true)
    assert.strictEqual(reads, 2)
  })

  it('reports a hidden change under a partial (container) redactor', () => {
    const before = site({ id: 'a', data: 'SECRET-1', ring: 1 }, { id: 'a', data: '[R]', ring: 1 })
    const after = site({ id: 'a', data: 'SECRET-2', ring: 2 }, { id: 'a', data: '[R]', ring: 2 })
    assert.strictEqual(hasHiddenChange(before, after), true)
  })

  it('reports no hidden change when only the visible part of a container changed', () => {
    const before = site({ id: 'a', data: 'SAME', ring: 1 }, { id: 'a', data: '[R]', ring: 1 })
    const after = site({ id: 'a', data: 'SAME', ring: 2 }, { id: 'a', data: '[R]', ring: 2 })
    assert.strictEqual(hasHiddenChange(before, after), false)
  })

  it('reports a hidden deletion shadowed by a reshaping projection', () => {
    // Projection `(v) => ({ profile: v.profile.name })`: the visible
    // `/profile` op reflects the name change but says nothing about the
    // deleted `/profile/secret`. Projected and source pointer spaces do
    // not correspond, so the ancestor op must not count as coverage.
    const before = site(
      { profile: { name: 'Alice', secret: 'old' } },
      { profile: 'Alice' }
    )
    const after = site(
      { profile: { name: 'Bob' } },
      { profile: 'Bob' }
    )
    assert.strictEqual(hasHiddenChange(before, after), true)
  })

  it('reports a hidden addition shadowed by a reshaping projection', () => {
    const before = site(
      { profile: { name: 'Alice' } },
      { profile: 'Alice' }
    )
    const after = site(
      { profile: { name: 'Bob', secret: 'new' } },
      { profile: 'Bob' }
    )
    assert.strictEqual(hasHiddenChange(before, after), true)
  })

  it('reports a hidden change in an array the two diffs align differently', () => {
    // A ring of 4 drops 2 and appends 2 while the oldest survivor's text
    // changes. The projected diff keeps `h2`: remove /1, /0, add /2, /3.
    // The original diff re-adds it: remove /2, /1, /0, add /0, /2, /3.
    // Every path matches; `remove /2` and `add /0` do not.
    const msg = (i: number, text = `secret ${i}`) => ({ hash: `h${i}`, text })
    const masked = (v: Array<{ hash: string; text: string }>) =>
      site(v, v.map((m) => ({ ...m, text: '[R]' })))
    assert.strictEqual(
      hasHiddenChange(
        masked([msg(0), msg(1), msg(2), msg(3)]),
        masked([msg(2, 'edited'), msg(3), msg(4), msg(5)])
      ),
      true
    )
  })

  it('marks a hidden edit whose path a differently aligned diff has too', () => {
    // Every `n` went up by one and one text was edited past its cut. The
    // projections pair the third element with the edited one, so they have
    // a `replace /1/text` as well, but show `foo…` there before and after.
    const cut = (v: Array<{ n: number; text: string }>) =>
      site(v, v.map(({ n, text }) => ({ n, text: `${text.slice(0, 3)}…` })))
    const list = (start: number, texts: string[]) =>
      texts.map((text, i) => ({ n: start + i, text }))
    assert.strictEqual(
      hasHiddenChange(
        cut(list(0, ['foo-1', 'foo-2', 'bar-3', 'bar-4'])),
        cut(list(1, ['foo-1', 'foo-EDIT', 'bar-3', 'bar-4']))
      ),
      true
    )
  })

  it('reads a path a value lacks as shown only where its projection lacks it too', () => {
    // The redactor leaves `s` out, so no projection holds it.
    type Item = { id?: number; on?: boolean; s?: number }
    const noS = (v: Item[]) => site(v, v.map((item) => {
      const shown = { ...item }
      delete shown.s
      return shown
    }))
    // Only the visible `on` changed, absent from the element that lost it
    // and before from the one that gained it.
    assert.strictEqual(
      hasHiddenChange(
        noS([{ on: true, s: 0 }, { s: 1 }, { on: true, s: 2 }]),
        noS([{ s: 0 }, { on: true, s: 1 }, { on: true, s: 2 }])
      ),
      false
    )
    // `s` added, then removed, next to a visible change.
    assert.strictEqual(
      hasHiddenChange(noS([{ on: false }]), noS([{ on: true, s: 0 }])),
      true
    )
    assert.strictEqual(
      hasHiddenChange(noS([{ on: false, s: 0 }]), noS([{ on: true }])),
      true
    )
    // `s` removed from an element that shifted to index 0, where the
    // element before it had none.
    assert.strictEqual(
      hasHiddenChange(
        noS([{ on: false }, { id: 0, on: true, s: 2 }]),
        noS([{ id: 0, on: true }])
      ),
      true
    )
  })
})

describe('journal: JournalPatch type ergonomics', () => {
  it('exposes `redacted` on the un-narrowed union (docs snippet compiles)', () => {
    const patch: JournalPatch[] = [
      { op: 'replace', path: '/a', value: '[R]', redacted: true },
      { op: 'remove', path: '/b' }
    ]
    // Reading `p.redacted` without narrowing must type-check; it yields
    // `undefined` on the `remove` arm.
    const hidden = patch.filter((p) => p.redacted).length
    assert.strictEqual(hidden, 1)
  })

  it('rejects a literal `redacted` on a remove op at the type level', () => {
    // @ts-expect-error `redacted` must not be assignable on a remove op
    const bad: JournalPatch = { op: 'remove', path: '/b', redacted: true }
    assert.strictEqual(bad.op, 'remove')
  })
})

describe('journal: shortHashRedactor', () => {
  it('is deterministic for the same input', () => {
    assert.strictEqual(shortHashRedactor('hello'), shortHashRedactor('hello'))
  })

  it('returns an 8-char string', () => {
    assert.strictEqual(shortHashRedactor('hello').length, 8)
    assert.strictEqual(shortHashRedactor({ a: 1 }).length, 8)
  })

  it('produces different outputs for different inputs', () => {
    assert.notStrictEqual(shortHashRedactor('hello'), shortHashRedactor('world'))
    assert.notStrictEqual(shortHashRedactor({ a: 1 }), shortHashRedactor({ a: 2 }))
  })

  it('takes its characters from the digest, not from the fixed multihash prefix', () => {
    // The output used to be the first 8 characters of the multihash: 7 are
    // the same for every input and the 8th takes 18 values, so 2000 inputs
    // gave 18 outputs.
    const inputs = Array.from({ length: 2000 }, (_, i) => `user${i}@example.com`)
    const outputs = inputs.map((v) => shortHashRedactor(v))
    assert.strictEqual(new Set(outputs).size, inputs.length)
    for (const out of outputs) assert.match(out, /^[1-9A-HJ-NP-Za-km-z]{8}$/)
    // A character of the prefix takes at most 18 symbols, so a slice that
    // still overlaps it fails here even when its outputs stay distinct.
    for (let p = 0; p < 8; p++) {
      assert.strictEqual(new Set(outputs.map((o) => o[p])).size, 58, `position ${p}`)
    }
  })

  it('returns the end of the hash of the JSON serialization', () => {
    // Pinned because journals keep these values: a different output (another
    // slice, salt or hash) would mix with the recorded ones. Such outputs can
    // pass the checks above, so only these known answers catch them. They
    // are the last 8 characters of the `blake32Hash` of the value's JSON.
    assert.strictEqual(shortHashRedactor('hello'), 'LvCmUJvq')
    assert.strictEqual(shortHashRedactor(null), 'eAfThPLi')
    assert.strictEqual(shortHashRedactor({ a: 1 }), 'DoP2nd6Z')
  })

  it('handles `undefined` without throwing', () => {
    // `JSON.stringify(undefined)` returns the JS value `undefined`, so the
    // implementation falls back to the literal string `'undefined'`. Lock
    // that behaviour in so the fallback can't silently regress to throwing.
    const out = shortHashRedactor(undefined)
    assert.strictEqual(typeof out, 'string')
    assert.strictEqual(out.length, 8)
  })
})
