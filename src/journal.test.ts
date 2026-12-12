import * as assert from 'node:assert'
import { describe, it } from 'node:test'
import { cloneValue, deepEqualJSONType } from 'turtledash'
import { blake32Hash } from './functions.js'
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
import type { JournalPatch, JournalRedaction, RedactionSiteMap } from './types.js'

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
    assert.deepStrictEqual(
      patch.map((p) => JSON.stringify(p)).sort(),
      [
        JSON.stringify({ op: 'replace', path: '/b/c', value: 9 }),
        JSON.stringify({ op: 'remove', path: '/b/d' }),
        JSON.stringify({ op: 'add', path: '/b/e', value: 4 })
      ].sort()
    )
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
    const reloaded = defaultApplyPatch(
      JSON.parse(JSON.stringify(before)),
      JSON.parse(JSON.stringify(patch))
    )
    assert.deepStrictEqual(reloaded, JSON.parse(JSON.stringify(after)))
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

  it('aligns arrays holding undefined as it aligns their JSON reload', () => {
    // The alignment, the in-place rule and the pairing read an `undefined`
    // element as `null` too, and a key holding `undefined` as absent. Read
    // otherwise, elements fail to match or to pair, and the patch is not
    // the one the reloaded state gets (most often a longer one).
    const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v))
    const cases: Array<[unknown[], unknown[], JournalPatch[]]> = [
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
      // Pairing by similarity, elements of nested arrays: the first element
      // is the old version of the new one, which pairs with it, not with 'a'.
      [[[[undefined, 1, 0], null, 1], 'a'], [[[null, 1, 0], null]], [
        { op: 'remove', path: '/1' },
        { op: 'remove', path: '/0/2' }
      ]],
      // Whole elements that differ only by a key holding `undefined`: an
      // append after one, and a ring of them.
      [[{ id: 0, x: undefined }], [{ id: 0 }, { id: 1 }], [
        { op: 'add', path: '/1', value: { id: 1 } }
      ]],
      [
        [{ id: 0, x: undefined }, { id: 1, x: undefined }, { id: 2, x: undefined }],
        [{ id: 1 }, { id: 2 }, { id: 3 }],
        [{ op: 'remove', path: '/0' }, { op: 'add', path: '/2', value: { id: 3 } }]
      ]
    ]
    for (const [before, after, expected] of cases) {
      const label = `${JSON.stringify(before)} -> ${JSON.stringify(after)}`
      assert.deepStrictEqual(json(defaultDiff(before, after)), expected, label)
      assert.deepStrictEqual(defaultDiff(json(before), json(after)), expected, label)
    }
    // Common prefix. Read as `undefined`, the first element only changes
    // which of two equal elements is removed, so that patch is not pinned:
    // it only has to be the one the reloaded state gets.
    assert.deepStrictEqual(
      json(defaultDiff([undefined, null], [null])),
      defaultDiff([null, null], [null])
    )
  })
})

describe('journal: defaultDiff array alignment', () => {
  // A chat-message-shaped element; `msg(i)` is a fresh object every call,
  // as in recorded states, so no comparison can short-circuit on identity.
  const msg = (i: number) => ({ hash: `h${i}`, height: i, from: `u${i % 3}`, text: `text ${i}` })
  const msgs = (start: number, n: number) => Array.from({ length: n }, (_, k) => msg(start + k))

  const assertRoundTrip = (before: unknown, after: unknown): JournalPatch[] => {
    const patch = defaultDiff(before, after)
    assert.deepStrictEqual(defaultApplyPatch(before, patch), cloneValue(after))
    const persisted = JSON.parse(JSON.stringify(patch)) as JournalPatch[]
    assert.deepStrictEqual(
      defaultApplyPatch(JSON.parse(JSON.stringify(before)), persisted),
      JSON.parse(JSON.stringify(after))
    )
    return patch
  }

  // Compared sorted, as the order within one object is unspecified (see
  // `defaultDiff`), keeping repeated operations, which applying the patch
  // misses for a `replace`. Applying it checks the order within an array.
  const asMultiset = (p: unknown) => (p as JournalPatch[]).map((o) => JSON.stringify(o)).sort()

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
    const hashes = (start: number) => msgs(start, 100).map((m) => m.hash)
    assert.deepStrictEqual(assertRoundTrip(hashes(0), hashes(1)), [
      { op: 'remove', path: '/0' },
      { op: 'add', path: '/99', value: 'h100' }
    ])
    assert.deepStrictEqual(assertRoundTrip(hashes(0), hashes(2)), [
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
    const hashes = (start: number) => msgs(start, 5).map((m) => m.hash)
    assert.deepStrictEqual(assertRoundTrip([['x'], hashes(0)], [hashes(1)]), [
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
    assert.strictEqual(assertRoundTrip([1, 1, 2, 1, 1], [1, 2, 1, 1, 1]).length, 2)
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
    assertRoundTrip(big, big.slice().reverse())
    // 4 field replaces on /0 and 4999 removes, not the 4999 removes that
    // keep msg 2500.
    assert.strictEqual(assertRoundTrip(msgs(0, 5000), [msg(2500)]).length, 4 + 4999)
    const changed = msgs(0, 300).map((m) => ({ ...m, text: 'changed' }))
    assert.strictEqual(assertRoundTrip(msgs(0, 300), changed).length, 300)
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

  it('pairs a ring by position once too many entries were dropped and appended', () => {
    // The thresholds quoted next to `LCS_BUDGET_PER_ELEMENT`.
    for (const [n, k] of [[20, 11], [100, 17], [1000, 46]]) {
      const aligned = defaultDiff(msgs(0, n), msgs(k - 1, n))
      assert.strictEqual(aligned.length, 2 * (k - 1))
      assert.ok(aligned.every((p) => p.op !== 'replace'), `${k - 1} of ${n} aligned`)
      assert.ok(
        defaultDiff(msgs(0, n), msgs(k, n)).every((p) => p.op === 'replace'),
        `${k} of ${n} by position`
      )
    }
    // The same for elements that share a large part ahead of their ids:
    // comparing them costs the alignment no more than comparing messages.
    const job = (i: number) => ({ payload: Array.from({ length: 300 }, (_, k) => k), id: i })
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

  it('pairs a gap by position past 256 before x after elements', () => {
    // One message, edited, with many new ones inserted ahead of it.
    const edited = { ...msg(0), text: 'edited' }
    const replaces = (inserted: number) =>
      assertRoundTrip([msg(0)], [...msgs(100, inserted), edited])
        .filter((p) => p.op === 'replace').map((p) => p.path)
    assert.deepStrictEqual(replaces(255), ['/255/text'])
    assert.deepStrictEqual(replaces(256).sort(), ['/0/from', '/0/hash', '/0/height', '/0/text'])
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

  it('aligns and pairs elements as JSON has them, a key holding undefined absent', () => {
    // Chelonia records an event on a JSON copy of the previous state, so the
    // `undefined` an event writes is in the next event's before-state only.
    // Read as present, it kept every element from matching its copy, or
    // from pairing with its edited version, and arrays were rewritten.
    const json = (v: unknown): unknown => JSON.parse(JSON.stringify(v))
    const optional = { replyTo: undefined, editedAt: undefined, pinned: undefined }
    // A record of 490 fields, and 30 optional ones holding `undefined`.
    const large = (id: number, text: string, withOptional: boolean) => {
      const r: Record<string, unknown> = { id }
      for (let i = 0; i < 490; i++) r[`f${i}`] = `v${i}`
      if (withOptional) for (let i = 0; i < 30; i++) r[`o${i}`] = undefined
      r.text = text
      return r
    }
    const cases: Array<[unknown, unknown, JournalPatch[]]> = [
      // A ring that dropped one and appended one.
      [msgs(0, 5).map((m) => ({ ...m, unread: undefined })), msgs(1, 5), [
        { op: 'remove', path: '/0' },
        { op: 'add', path: '/4', value: msg(5) }
      ]],
      // An append, both messages holding optional keys as `undefined`,
      // which pairing counted as entries the two have in common.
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
        ]
      ],
      // Nor in the cost of pairing, which gives up on records of about 500
      // keys: a large record next to a removed one is still paired with its
      // edited version, as in the JSON copy.
      [[large(0, 'a', true), large(1, 'a', true)], [large(1, 'b', false)], [
        { op: 'remove', path: '/0' },
        { op: 'replace', path: '/0/text', value: 'b' }
      ]]
    ]
    const show = (v: unknown) => JSON.stringify(v).slice(0, 200)
    for (const [before, after, expected] of cases) {
      const label = `${show(before)} -> ${show(after)}`
      const patch = defaultDiff(before, after)
      assert.deepStrictEqual(asMultiset(json(patch)), asMultiset(expected), label)
      assert.deepStrictEqual(
        defaultApplyPatch(json(before), json(patch) as JournalPatch[]),
        json(after),
        label
      )
      assert.deepStrictEqual(
        asMultiset(defaultDiff(json(before), json(after))),
        asMultiset(expected),
        label
      )
    }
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

describe('journal: deepEqualJSONType', () => {
  it('agrees with defaultDiff on what counts as a change', () => {
    const samples: Array<[unknown, unknown]> = [
      [1, 1],
      [1, 2],
      ['a', 'a'],
      [null, null],
      [null, 0],
      [NaN, NaN],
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
      [undefined, 1]
    ]
    for (const [a, b] of samples) {
      assert.strictEqual(
        deepEqualJSONType(a, b),
        defaultDiff(a, b).length === 0,
        `disagreed on ${JSON.stringify(a)} vs ${JSON.stringify(b)}`
      )
    }
    // Except on `undefined` inside a value, which the diff reads as JSON does
    // (a key holding it as absent, an array element holding it as `null`) and
    // `deepEqualJSONType` tells apart. Equal still means an empty diff.
    const undefinedSamples: Array<[unknown, unknown]> = [
      [{ a: undefined }, {}],
      [[undefined, 1], [null, 1]]
    ]
    for (const [a, b] of undefinedSamples) {
      assert.strictEqual(deepEqualJSONType(a, b), false)
      assert.deepStrictEqual(defaultDiff(a, b), [])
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
  ): { patch: JournalPatch[]; redactedBefore: unknown; redactedAfter: unknown } => {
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
    return { patch, redactedBefore, redactedAfter }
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

    it('marks a hidden edit of a surviving message at its after index', () => {
      for (const edited of [1, 3]) {
        // msg 1 lands on index 0, the very index the `remove` names.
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
        assert.deepStrictEqual(
          JSON.parse(JSON.stringify(defaultApplyPatch(redactedBefore, patch))),
          redactedAfter
        )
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

    it('treats an array positionally when the patch is not in defaultDiff order', () => {
      // An `add` before a `remove`, `add`s out of ascending order or an
      // index that is not canonical, such as `-`, in the same array (e.g.
      // from a custom diff) give no reliable alignment, so sites compare by
      // pointer, and each `remove` or `add` covers its index as it does for
      // any custom patch.
      const before = { messages: ring(0) }
      const after = { messages: ring(1) }
      const beforeSites: RedactionSiteMap = new Map()
      const afterSites: RedactionSiteMap = new Map()
      const redactedBefore = applyRedactions(before, textRedaction, 'test', beforeSites)
      const redactedAfter = applyRedactions(after, textRedaction, 'test', afterSites)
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
        [[remove, add('-')], [1, 2, 3, 4, 5]]
      ] as Array<[JournalPatch[], number[]]>) {
        assert.deepStrictEqual(defaultApplyPatch(redactedBefore, patch), redactedAfter)
        assert.deepStrictEqual(
          markersOf(synthesizeRedactedChangeOps(patch, beforeSites, afterSites, redactedAfter)),
          marked.map((i) => `/messages/${i}/text`)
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
    // Also where `deepEqualJSONType` matches each element with the other
    // one, as if they had shifted: the JSON is still the same.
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
    // Its first 8 characters used to come from the start of the multihash,
    // which is the same for every input: 2000 inputs gave 18 outputs.
    const inputs = Array.from({ length: 2000 }, (_, i) => `user${i}@example.com`)
    const outputs = inputs.map((v) => shortHashRedactor(v))
    assert.strictEqual(new Set(outputs).size, inputs.length)
    for (const out of outputs) assert.match(out, /^[1-9A-HJ-NP-Za-km-z]{8}$/)
    // A character of the prefix takes at most 18 symbols, so a slice that
    // still overlaps it fails here even when its outputs stay distinct.
    for (let p = 0; p < 8; p++) {
      assert.strictEqual(new Set(outputs.map((o) => o[p])).size, 58, `position ${p}`)
    }
    assert.notStrictEqual(shortHashRedactor('SECRET-1'), shortHashRedactor(null))
  })

  it('returns the end of the hash of the JSON serialization', () => {
    // Pinned because journals keep these values: a different output (another
    // slice, salt or hash) would mix with the recorded ones. Such outputs can
    // pass the checks above, so only these known answers catch them.
    assert.strictEqual(shortHashRedactor('hello'), blake32Hash('"hello"').slice(-8))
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
