import sbp from '@sbp/sbp'
import assert from 'node:assert'
import { describe, it } from 'node:test'

import { isKvHeightAhead } from './errors.js'
import {
  activate, CONTRACT_ID, defineSlot, drainLanes, filterCalls, gateLane, holdGets, holdSyncs,
  installKvHarness, keys, mirror, restamp, sealValue, server, serverValue, setLocalHeight, sleep,
  START_HEIGHT, syncs, resync, update, type UpdateOptions, writeAsDeviceB
} from './kv-height-harness.js'
import { kvHeightTimings } from './kv-height.js'
import { until, within } from './test-utils.js'
import type { ChelKvGetResult, ChelKvOnConflictCallback, JSONType } from './types.js'

// An abort rejects with its reason if that is an Error (STOP, GONE below); with a
// non-Error reason, or none (chelonia/reset aborts without one), with an AbortError
const STOP = new Error('stop')

describe('KV slot writes against the server', () => {
  installKvHarness()

  it('loads a value another device wrote and writes over it under its etag', async () => {
    const etag = writeAsDeviceB('prefs', { theme: 'dark' })
    defineSlot({ key: 'prefs', defaultValue: {} })
    await activate()
    assert.deepStrictEqual(sbp('chelonia/kv/read', CONTRACT_ID, 'prefs'), { theme: 'dark' })
    assert.strictEqual(mirror('prefs')?.etag, etag)

    await update('prefs', (prefs) => ({ ...(prefs as object), lang: 'en' }))
    assert.deepStrictEqual(
      server.posts().map(({ ifMatch, status, height }) => ({ ifMatch, status, height })),
      [{ ifMatch: etag, status: 204, height: String(server.height) }]
    )
    assert.deepStrictEqual(serverValue('prefs'), { theme: 'dark', lang: 'en' })
    assert.strictEqual(mirror('prefs')?.etag, server.etagOf('prefs'))
  })

  it('merges a value another device wrote just before the write (412)', async () => {
    writeAsDeviceB('names', ['a'])
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    server.onPost = () => {
      server.onPost = undefined
      writeAsDeviceB('names', ['a', 'b'])
    }

    const merged = await update('names', (names) => [...(names as string[]), 'c'])
    assert.deepStrictEqual(merged, ['a', 'b', 'c'])
    assert.deepStrictEqual(server.posts().map(({ status }) => status), [412, 204])
    assert.deepStrictEqual(serverValue('names'), ['a', 'b', 'c'])
    assert.deepStrictEqual(sbp('chelonia/kv/read', CONTRACT_ID, 'names'), ['a', 'b', 'c'])
  })

  it('re-signs a write with a stale stamp only once a running sync ends (409)', async () => {
    // Not the 1.5 s default: the sync is held for as long as the test takes
    kvHeightTimings.waitMs = 60_000
    const release = holdSyncs()
    const sync = sbp('chelonia/private/in/sync', CONTRACT_ID) as Promise<void>
    await until(() => sbp('chelonia/contract/isSyncing', CONTRACT_ID), 'the sync to start')
    server.height = START_HEIGHT + 1
    server.onPost = () => {
      server.onPost = undefined
      // The sync reaches the server's height but hasn't ended yet
      setLocalHeight(START_HEIGHT + 1)
    }

    const write = sbp('chelonia/kv/set', CONTRACT_ID, 'prefs', { lang: 'en' }, {
      signingKeyId: keys.cskId, encryptionKeyId: keys.cekId
    }) as Promise<unknown>
    await until(() => server.posts().length === 1, 'the first POST')
    await sleep(20)
    assert.strictEqual(server.posts().length, 1)
    release()
    await within(write, 'kv/set')
    await within(sync, 'the sync')
    assert.deepStrictEqual(server.posts().map(({ status, height }) => [status, height]), [
      [409, String(START_HEIGHT)], [204, String(START_HEIGHT + 1)]
    ])
    assert.deepStrictEqual(serverValue('prefs'), { lang: 'en' })
  })

  it('says only to retry once the contract reaches the height of a value onconflict reads', async () => {
    writeAsDeviceB('prefs', { theme: 'dark' }, START_HEIGHT + 2)
    const messages: string[] = []
    const readCurrentData = (args: { currentData: unknown }) => {
      try {
        return args.currentData
      } catch (e) {
        messages.push((e as Error).message)
      }
    }
    const onconflict: ChelKvOnConflictCallback = async (args) => {
      readCurrentData(args)
      // The app synced the contract before reading the value again
      setLocalHeight(START_HEIGHT + 2)
      readCurrentData(args)
      return false
    }
    const result = await within(sbp('chelonia/kv/set', CONTRACT_ID, 'prefs', { lang: 'en' }, {
      signingKeyId: keys.cskId,
      encryptionKeyId: keys.cekId,
      ifMatch: '"stale"',
      allowUnverifiedConflict: true,
      onconflict
    }), 'kv/set')
    assert.deepStrictEqual(result, { etag: null })
    const found = `[chelonia/kv] ${CONTRACT_ID}::prefs: the server value was written at contract ` +
      `height ${START_HEIGHT + 2}`
    assert.deepStrictEqual(messages, [
      `${found}, but the local contract is at height ${START_HEIGHT}; sync the contract and retry`,
      `${found}, which the local contract has reached since; retry`
    ])
  })

  it('a request that a server hook aborts rejects with the abort reason', async () => {
    const fetch: typeof globalThis.fetch = sbp('chelonia/config').fetch
    for (const method of ['GET', 'POST']) {
      const controller = new AbortController()
      const reason = new Error(`${method} aborted`)
      server.onGet = server.onPost = () => { controller.abort(reason) }
      const request = fetch(`https://example.test/kv/${CONTRACT_ID}/names`, {
        method, body: method === 'POST' ? '{}' : undefined, signal: controller.signal
      })
      const error = await within(request.then(() => undefined, (e) => e), `the aborted ${method}`)
      assert.strictEqual(error, reason)
    }
    assert.deepStrictEqual(server.log.map(({ method }) => method), ['GET', 'POST'])
  })
})

describe('chelonia/kv/withHeightRecovery', () => {
  installKvHarness()

  // Queues `start()`'s sync behind a contract sync that hangs (a dead link), in
  // the window before `chelonia/reset` aborts: the reset's second
  // `chelonia/contract/wait` holds its public noop meanwhile. The abort ends the
  // hung sync, and the queued one must not start with the new controller.
  const queueBeforeResetAbort = async (start: () => Promise<unknown>, what: string) => {
    await activate()
    holdSyncs()
    const before = syncs.count
    let calls = 0
    let openPublic!: () => void
    // Each `chelonia/contract/wait` calls this before it queues its noops
    const draining = new Promise<void>((resolve) => {
      const lift = filterCalls('chelonia/contract/wait', () => {
        if (++calls !== 2) return
        lift()
        openPublic = gateLane('public')
        resolve()
      })
    })
    const reset = sbp('chelonia/reset') as Promise<void>
    await within(draining, "the reset's last drain before its abort")
    const queued = () => sbp('okTurtles.eventQueue/queuedInvocations', CONTRACT_ID).length
    await until(() => queued() === 0, 'its internal noop')
    const other = (sbp('chelonia/private/in/sync', CONTRACT_ID, { force: true }) as Promise<void>)
      .catch(() => {})
    await until(() => syncs.count === before + 1, 'the other sync')
    const work = start()
    await until(() => queued() === 2, `${what} to be queued`)
    openPublic()
    await assert.rejects(within(work, what), { name: 'AbortError' })
    await within(reset, 'the reset')
    await within(other, 'the other sync')
    assert.strictEqual(syncs.count, before + 1)
  }

  // Not specific to KV, but this harness can hold the lanes
  it('skips a contract sync that a reset aborted while it was queued', () =>
    queueBeforeResetAbort(
      () => sbp('chelonia/private/in/sync', CONTRACT_ID, { force: true }), 'the contract sync'
    ))
})

const queuedSet = (args: Record<string, unknown>) =>
  sbp('chelonia/kv/queuedSet', { contractID: CONTRACT_ID, ...args }) as Promise<{
    etag: string | null
  }>

const AHEAD = START_HEIGHT + 2
const appendX = (value: JSONType) => [...(value as string[]), 'x']
const updateWith = (key: string, options: UpdateOptions = {}) =>
  update(key, appendX, options)
const clear = (key: string, options?: Omit<UpdateOptions, 'updater' | 'ifMatch'>) =>
  within(sbp('chelonia/kv/clear', CONTRACT_ID, key, options) as Promise<void>, `clear of ${key}`)

// The slot writes that report kv/set's conflict error, on `names`
const namesWrites = (maxAttempts: number) => [
  ['update', () => updateWith('names', { maxAttempts })],
  ['clear', () => clear('names', { maxAttempts })]
] as const

// The next requests for `names` get `answers` (as from a proxy in front of the
// server); returns their methods
const answerNames = (...answers: (() => Response)[]): string[] => {
  const methods: string[] = []
  const handle = server.handle
  server.handle = async (url, init) => {
    if (!answers.length || !url.endsWith('/names')) return handle(url, init)
    methods.push(init?.method ?? 'GET')
    return answers.shift()!()
  }
  return methods
}

// A 412 with `data` as another device stored it, without an etag unless given
const conflictWith = (data: JSONType, etag?: string) => () =>
  new Response(JSON.stringify(sealValue('names', data, String(START_HEIGHT))), {
    status: 412, headers: etag ? { etag } : {}
  })

describe('Slot writes and contract heights', () => {
  installKvHarness()

  it('update re-signs once after a sync running when its 409 lands, syncing no more', async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    syncs.catchUp = true
    const before = syncs.count
    const release = holdSyncs()
    let sync: Promise<unknown> | undefined
    server.onPost = async () => {
      server.onPost = undefined
      server.height = AHEAD
      sync = sbp('chelonia/private/in/sync', CONTRACT_ID, { force: true })
      await until(() => syncs.count === before + 1, 'the catch-up sync')
      // Partway through its replay
      setLocalHeight(START_HEIGHT + 1)
    }
    const write = updateWith('names')
    await until(() => server.posts()[0]?.status === 409, 'the 409')
    await sleep(20)
    assert.strictEqual(server.posts().length, 1)
    release()
    assert.deepStrictEqual(await write, ['x'])
    await within(sync!, 'the sync')
    assert.deepStrictEqual(server.posts().map(({ status, height }) => [status, height]), [
      [409, String(START_HEIGHT)], [204, String(AHEAD)]
    ])
    assert.strictEqual(syncs.count, before + 1)
  })

  it("update syncs when its 409's stored value is ahead of a height the contract reached meanwhile", async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    syncs.catchUp = true
    const before = syncs.count
    server.onPost = () => {
      server.onPost = undefined
      writeAsDeviceB('names', ['b'], AHEAD)
      // An event arrives, but not up to the stored value's height
      setLocalHeight(START_HEIGHT + 1)
    }
    assert.deepStrictEqual(await updateWith('names', { ifMatch: '*' }), ['x'])
    assert.deepStrictEqual(server.posts().map(({ status, height }) => [status, height]), [
      [409, String(START_HEIGHT)], [204, String(AHEAD)]
    ])
    assert.strictEqual(syncs.count, before + 1)
  })

  it('reports the final conflict\'s value, as the slot reads it', async () => {
    const schema = {
      parse: (value: unknown) => {
        if (!Array.isArray(value)) throw new Error('not a list')
        return value.map(String)
      }
    }
    defineSlot({ key: 'names', defaultValue: [], schema })
    await activate()
    const conflict = (cause: unknown) => (e: Error) => {
      assert.strictEqual(e.name, 'ChelErrorKvConflict')
      assert.deepStrictEqual(e.cause, cause)
      return true
    }
    let etag = writeAsDeviceB('names', [1])
    await assert.rejects(updateWith('names', { maxAttempts: 1 }), conflict({
      currentStatus: 'present', currentData: ['1'], etag
    }))
    // An invalid final value is left out, even after a valid one
    const posted = server.posts().length
    server.onPost = () => {
      if (server.posts().length === posted + 2) etag = writeAsDeviceB('names', 'oops')
    }
    await assert.rejects(updateWith('names', { maxAttempts: 2 }), (e: Error) =>
      conflict({ currentStatus: 'present', etag })(e))
  })

  it("says when a conflict's value can't be read, rather than that attempts ran out", async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    const writes = [
      ['update', () => updateWith('names', { maxAttempts: 5 })],
      ['clear', () => clear('names', { maxAttempts: 5 })]
    ] as const
    for (const [op, write] of writes) {
      const posted = server.posts().length
      let etag = ''
      server.onPost = (key) => { server.onPost = undefined; etag = server.put(key, 'not json') }
      await assert.rejects(write(), (e: Error) => {
        assert.strictEqual(e.name, 'ChelErrorKvConflict')
        assert.strictEqual(e.message,
          `[chelonia/kv] ${op}: ${CONTRACT_ID}::names got a server value that can't be read`)
        assert.deepStrictEqual(e.cause, { etag })
        return true
      })
      assert.strictEqual(server.posts().length, posted + 1, op)
    }
  })

  it("reports a final value it can't read as such, not an earlier conflict's value or etag", async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    for (const [op, write] of namesWrites(2)) {
      // A 412 with a value, then one with neither body nor etag whose
      // recovery GET gets a body that isn't JSON
      const methods = answerNames(conflictWith(['a'], '"a"'),
        () => new Response('', { status: 412 }), () => new Response('not json'))
      await assert.rejects(write(), (e: Error) => {
        assert.strictEqual(e.name, 'ChelErrorKvConflict')
        assert.strictEqual(e.message,
          `[chelonia/kv] ${op}: ${CONTRACT_ID}::names got a server value that can't be read`)
        assert.deepStrictEqual(e.cause, { etag: null })
        return true
      })
      assert.deepStrictEqual(methods, ['POST', 'POST', 'GET'], op)
    }
  })

  it("keeps a final conflict's missing etag as null, not an earlier conflict's", async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    const cause = { currentStatus: 'present', currentData: ['b'], etag: null }
    for (const [op, write] of namesWrites(2)) {
      // A 412 with a value, then one with another value but no etag
      const methods = answerNames(conflictWith(['a'], '"a"'), conflictWith(['b']))
      await assert.rejects(write(), (e: Error) => {
        assert.strictEqual(e.name, 'ChelErrorKvConflict')
        assert.deepStrictEqual(e.cause, cause, op)
        return true
      })
      assert.deepStrictEqual(methods, ['POST', 'POST'], op)
    }
  })

  it('reports a final value that is absent, or cleared, as the slot reads it', async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    const absent = { currentStatus: 'absent', currentData: undefined, etag: null }
    for (const [op, write] of namesWrites(2)) {
      // A 412 with a value, then one with neither body nor etag whose
      // recovery GET finds no value
      const methods = answerNames(conflictWith(['a'], '"a"'),
        () => new Response('', { status: 412 }), () => new Response(null, { status: 404 }))
      await assert.rejects(write(), (e: Error) => {
        assert.strictEqual(e.name, 'ChelErrorKvConflict')
        assert.deepStrictEqual(e.cause, absent, op)
        return true
      })
      assert.deepStrictEqual(methods, ['POST', 'POST', 'GET'], op)
      // Another device stores ['a'], then clears the key before the second
      // POST: the slot reads the cleared value as its default
      writeAsDeviceB('names', ['a'])
      let posts = 0
      let etag = ''
      server.onPost = () => { if (++posts === 2) etag = writeAsDeviceB('names', null) }
      await assert.rejects(write(), (e: Error) => {
        assert.strictEqual(e.name, 'ChelErrorKvConflict')
        assert.deepStrictEqual(e.cause, { currentStatus: 'present', currentData: [], etag }, op)
        return true
      })
      server.onPost = undefined
      assert.strictEqual(posts, 2, op)
    }
  })

  it("clear reports the final conflict's value, or why it can't verify it", async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    // A 412 with ['a'], then one with what `writeFinal` stores
    const clearAfter = async (writeFinal: () => string, cause: (etag: string) => object) => {
      writeAsDeviceB('names', ['a'])
      let posts = 0
      let etag = ''
      server.onPost = () => { if (++posts === 2) etag = writeFinal() }
      await assert.rejects(clear('names', { maxAttempts: 2 }), (e: Error) => {
        assert.strictEqual(e.name, 'ChelErrorKvConflict')
        assert.deepStrictEqual(e.cause, cause(etag))
        return true
      })
      assert.strictEqual(posts, 2)
    }
    await clearAfter(() => writeAsDeviceB('names', ['b']), (etag) =>
      ({ currentStatus: 'present', currentData: ['b'], etag }))
    await clearAfter(() => {
      writeAsDeviceB('names', ['b'])
      return restamp('names', 'not a height')
    }, (etag) => ({ currentStatus: 'malformed', etag }))
    // Last: the server stays at that height
    await clearAfter(() => writeAsDeviceB('names', ['b'], AHEAD), (etag) =>
      ({ currentStatus: 'ahead', requiredHeight: AHEAD, etag }))
  })

  it('an abort during its POST rejects at once, and the server may still store the write', async () => {
    defineSlot({ key: 'names', defaultValue: [] })
    await activate()
    let answer!: () => void
    const answered = new Promise<void>((resolve) => { answer = resolve })
    server.onPost = () => answered
    const controller = new AbortController()
    const updating = updateWith('names', { signal: controller.signal })
    try {
      await until(() => server.posts().length, 'the POST')
      controller.abort(STOP)
      const error = await within(updating.then(() => undefined, (e) => e), 'the aborted update', 1000)
      assert.strictEqual(error, STOP)
    } finally {
      answer()
    }
    await drainLanes()
    assert.deepStrictEqual(server.posts().map(({ status }) => status), [204])
    assert.deepStrictEqual(serverValue('names'), ['x'])
  })
})

describe('update\'s reducer basis', () => {
  installKvHarness()

  it("a raw kv/get's signal aborts its own GET only, and a reset aborts it too", async () => {
    writeAsDeviceB('prefs', { theme: 'dark' })
    await activate()
    const get = (options: unknown) => sbp('chelonia/kv/get', CONTRACT_ID, 'prefs', options)
    let hung = holdGets('prefs')
    try {
      const controller = new AbortController()
      const aborted = get({ signal: controller.signal })
      const others = [get(null), get({ signal: new AbortController().signal })]
      await until(() => hung.requests.length === 3, 'the GETs')
      controller.abort(STOP)
      await assert.rejects(within(aborted, 'the aborted kv/get', 1000), (e) => e === STOP)
      assert.deepStrictEqual(hung.requests.map(({ aborted }) => aborted), [true, false, false])
      hung.open()
      for (const other of others) {
        const result = await within(other, 'the other kv/get') as ChelKvGetResult
        assert.deepStrictEqual(result.data, { theme: 'dark' })
      }
      hung = holdGets('prefs')
      const cut = get({ signal: new AbortController().signal })
      await until(() => hung.requests.length, 'the GET')
      await within(sbp('chelonia/reset') as Promise<void>, 'the reset')
      await assert.rejects(within(cut, 'the kv/get cut by the reset', 1000), { name: 'AbortError' })
      assert.ok(hung.requests[0].aborted)
    } finally {
      hung.open()
    }
  })
})

const inFlight: {
  name: string; method: 'GET' | 'POST'; key: string; call: (signal: AbortSignal) => unknown
}[] = [
  {
    name: 'kv/get',
    method: 'GET',
    key: 'prefs',
    call: (signal) => sbp('chelonia/kv/get', CONTRACT_ID, 'prefs', { signal })
  },
  {
    name: 'kv/set',
    method: 'POST',
    key: 'prefs',
    call: (signal) => sbp('chelonia/kv/set', CONTRACT_ID, 'prefs', { theme: 'x' }, {
      signingKeyId: keys.cskId, encryptionKeyId: keys.cekId, signal
    })
  },
  {
    name: 'kv/set without data',
    method: 'GET',
    key: 'prefs',
    call: (signal) => sbp('chelonia/kv/set', CONTRACT_ID, 'prefs', undefined, {
      signingKeyId: keys.cskId,
      encryptionKeyId: keys.cekId,
      onconflict: () => [{ theme: 'x' }, undefined],
      signal
    })
  },
  {
    name: 'update',
    method: 'POST',
    key: 'prefs',
    call: (signal) => sbp('chelonia/kv/update', {
      contractID: CONTRACT_ID, key: 'prefs', updater: () => ({ theme: 'x' }), signal
    })
  },
  {
    name: 'clear',
    method: 'POST',
    key: 'prefs',
    call: (signal) => sbp('chelonia/kv/clear', CONTRACT_ID, 'prefs', { signal })
  },
  {
    name: 'queuedSet',
    method: 'POST',
    key: 'prefs',
    call: (signal) => queuedSet({ key: 'prefs', data: { theme: 'x' }, signal })
  }
]

const abortError = (e: unknown) => e instanceof Error && e.name === 'AbortError'

describe('KV requests in flight that the caller aborts', () => {
  installKvHarness()

  for (const { name, method, key, call } of inFlight) {
    it(`${name}: rejects with an Error reason, else with an AbortError`, async () => {
      defineSlot({ key: 'prefs', defaultValue: {} })
      defineSlot({ key: 'lazy', defaultValue: {}, autoLoad: 'never' })
      writeAsDeviceB('prefs', { theme: 'dark' })
      writeAsDeviceB('lazy', { theme: 'dark' })
      await activate()
      let release!: () => void
      const released = new Promise<void>((resolve) => { release = resolve })
      const heldGets = method === 'GET' ? holdGets(key) : undefined
      if (method === 'POST') server.onPost = () => released
      const arrived = () => heldGets ? heldGets.requests.length : server.posts().length
      try {
        for (const [reason, value, expected] of [
          ['an Error reason', STOP, (e: unknown) => e === STOP],
          ['a string reason', 'stop', abortError],
          ['no reason', undefined, abortError]
        ] as const) {
          const before = arrived()
          const controller = new AbortController()
          const settled = Promise.resolve(call(controller.signal)).then(() => 'resolved', (e) => e)
          await until(() => arrived() > before, `the ${method} of ${name} (${reason})`)
          controller.abort(value)
          const error = await within(settled, `${name} aborted with ${reason}`, 1000)
          assert.ok(expected(error), `${name} aborted with ${reason} rejected with ${String(error)}`)
        }
      } finally {
        heldGets?.open()
        release()
      }
    })
  }

  it('kv/set: an abort while the body of the 409 after its last re-sign downloads rejects with its reason', async () => {
    // Each POST finds the server one height ahead, which an event brings the contract to
    server.onPost = () => {
      server.height++
      setLocalHeight(server.height)
    }
    let reading = false
    const handle = server.handle
    server.handle = async (url, init) => {
      const response = await handle(url, init)
      if (server.posts().length < 6 || response?.status !== 409) return response
      const signal = init!.signal!
      const body = new ReadableStream({
        // As a real fetch's body, it fails when the request aborts
        start: (stream) => {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true })
        },
        pull: () => {
          reading = true
          return new Promise(() => {})
        }
      }, { highWaterMark: 0 })
      return new Response(body, { status: 409, headers: response.headers })
    }
    const controller = new AbortController()
    const settled = (sbp('chelonia/kv/set', CONTRACT_ID, 'prefs', { theme: 'x' }, {
      signingKeyId: keys.cskId, encryptionKeyId: keys.cekId, signal: controller.signal
    }) as Promise<unknown>).then(() => 'resolved', (e) => e)
    await until(() => reading, "the last 409's body to download")
    controller.abort(STOP)
    assert.strictEqual(await within(settled, 'the aborted kv/set', 1000), STOP)
    assert.deepStrictEqual(server.posts().map(({ status }) => status), Array(6).fill(409))
  })
})

// A resync (e.g. after a key share that this device was missing) removes the
// contract's keys and height, and replays its events into a new state object
describe('KV writes during a contract resync', () => {
  installKvHarness()

  const resyncing = () => !!sbp('chelonia/contract/isResyncing', CONTRACT_ID)
  type Settled<T> = { value?: T; error?: Error & { cause?: unknown } }
  const settle = <T>(promise: Promise<T>): Promise<Settled<T>> =>
    promise.then((value) => ({ value }), (error) => ({ error }))

  for (const [title, heightWaitMs] of [
    ['waits for a resync running at its re-sign, then re-signs', 60_000],
    ['rejects with a height error if a resync running at its re-sign outlasts heightWaitMs', 0]
  ] as const) {
    it(`kv/set ${title}`, async () => {
      writeAsDeviceB('names', ['a'])
      await activate()
      const release = holdSyncs()
      let resynced: Promise<unknown> | undefined
      // The resync starts while the app resolves the 412
      const onconflict: ChelKvOnConflictCallback = async ({ etag }) => {
        resynced = resync()
        await until(resyncing, 'the resync')
        return [['b'], etag ?? undefined]
      }
      const write = settle(sbp('chelonia/kv/set', CONTRACT_ID, 'names', ['b'], {
        signingKeyId: keys.cskId,
        encryptionKeyId: keys.cekId,
        ifMatch: '"stale"',
        heightWaitMs,
        onconflict
      }) as Promise<{ etag: string | null }>)
      await until(() => resynced, 'the resync')
      await sleep(20)
      assert.strictEqual(server.posts().length, 1)
      if (heightWaitMs) release()
      const { value, error } = await within(write, 'kv/set')
      release()
      await within(resynced!, 'the resync')
      if (heightWaitMs) {
        assert.deepStrictEqual(value, { etag: server.etagOf('names') }, String(error))
        assert.deepStrictEqual(server.posts().map(({ status }) => status), [412, 204])
        return
      }
      assert.strictEqual(error?.name, 'ChelErrorKvHeightAhead', String(error))
      assert.match(error.message, /a sync of it is still running/)
      assert.deepStrictEqual(error.cause, {
        requiredHeight: START_HEIGHT,
        exact: false,
        localHeight: undefined,
        etag: server.etagOf('names'),
        httpStatus: 0
      })
    })
  }

  // The 412's value is read and classified before the conflict backoff, and
  // decoded (by `onconflict`) after it
  for (const [title, ends] of [
    ['merges the value if the resync ends during the backoff', 'in the backoff'],
    ['waits for the resync if it runs past the backoff, then merges', 'in the wait'],
    ['waits for the resync if its replay is partway when the backoff ends', 'partway'],
    ['rejects with a height error if the resync outlasts the wait', 'never']
  ] as const) {
    it(`update with a 412, a resync starts in its conflict backoff: ${title}`, async () => {
      writeAsDeviceB('names', ['a'])
      defineSlot({ key: 'names', defaultValue: [] })
      await activate()
      server.onPost = () => {
        server.onPost = undefined
        writeAsDeviceB('names', ['a', 'b'])
      }
      const release = ends === 'in the backoff' ? () => {} : holdSyncs()
      if (ends === 'never') kvHeightTimings.waitMs = 0
      let resynced: Promise<unknown> | undefined
      // Only the backoff draws a random number, once the 412 is read
      Math.random = () => {
        if (server.posts().length === 1 && !resynced) {
          const { _vm } = sbp('chelonia/private/state')[CONTRACT_ID]
          resynced = resync()
          if (ends === 'partway') {
            // The keys are back, the height not yet
            sbp('chelonia/private/state')[CONTRACT_ID]._vm = _vm
            setLocalHeight(START_HEIGHT - 1)
          }
        }
        return ends === 'in the backoff' ? 0.2 : 0
      }
      const write = settle(update('names', (names) => [...(names as string[]), 'c']))
      await until(() => resynced, 'the resync')
      // The resync ends within the 300 ms backoff, or is held past the 0 ms one
      await (ends === 'in the backoff' ? within(resynced!, 'the resync') : sleep(20))
      assert.strictEqual(server.posts().length, 1)
      release()
      const { value, error } = await within(write, 'update')
      await within(resynced!, 'the resync')
      if (ends === 'never') {
        assert.strictEqual(error?.name, 'ChelErrorKvHeightAhead', String(error))
        return
      }
      assert.deepStrictEqual(value, ['a', 'b', 'c'], String(error))
      assert.deepStrictEqual(server.posts().map(({ status }) => status), [412, 204])
    })
  }

  // With no wait, the 412's value is decoded, and the write signed, against the
  // state that the resync has replayed so far
  for (const [title, replayed, decoded] of [
    ['has just started', undefined, 0],
    ['has replayed the keys, not the height', START_HEIGHT - 1, 0],
    ['has replayed up to the height of the value', START_HEIGHT, 1]
  ] as const) {
    it(`kv/set with heightWaitMs 0, a resync that ${title}: rejects with a height error`, async () => {
      writeAsDeviceB('names', ['a'])
      await activate()
      const release = holdSyncs()
      let resynced: Promise<unknown> | undefined
      // Only the backoff draws a random number, once the 412 is read
      Math.random = () => {
        if (resynced) return 0
        const { _vm } = sbp('chelonia/private/state')[CONTRACT_ID]
        resynced = resync()
        if (replayed !== undefined) {
          sbp('chelonia/private/state')[CONTRACT_ID]._vm = _vm
          setLocalHeight(replayed)
        }
        return 0
      }
      let calls = 0
      const onconflict: ChelKvOnConflictCallback = async ({ currentData, etag }) => {
        calls++
        return [[...currentData as string[], 'b'], etag ?? undefined]
      }
      const set = () => settle(sbp('chelonia/kv/set', CONTRACT_ID, 'names', ['b'], {
        signingKeyId: keys.cskId,
        encryptionKeyId: keys.cekId,
        ifMatch: '"stale"',
        heightWaitMs: 0,
        onconflict
      }) as Promise<unknown>)
      // The 412 path, then a call while the resync still runs (the signing path)
      const outcomes = [await within(set(), 'kv/set'), await within(set(), 'kv/set')]
      assert.ok(resyncing())
      release()
      await within(resynced!, 'the resync')
      for (const { value, error } of outcomes) {
        assert.ok(isKvHeightAhead(error), String(error ?? `resolved ${JSON.stringify(value)}`))
      }
      assert.deepStrictEqual(server.posts().map(({ status }) => status), [412])
      // A value decoded against the state replayed so far
      assert.strictEqual(calls, decoded)
    })
  }

  it('kv/set rejects a contract that is not in local state, unless a sync removed it', async () => {
    writeAsDeviceB('names', ['a'])
    await activate()
    const set = (onconflict?: ChelKvOnConflictCallback) => within(sbp('chelonia/kv/set',
      CONTRACT_ID, 'names', ['b'], {
        signingKeyId: keys.cskId, encryptionKeyId: keys.cekId, ifMatch: '"stale"', onconflict
      }) as Promise<unknown>, 'kv/set')
    // A resync that fails during the call removes the state: sync and retry
    syncs.fail = true
    await assert.rejects(set(async ({ etag }) => {
      await resync().catch(() => {})
      return [['b'], etag ?? undefined]
    }), (e) => isKvHeightAhead(e) && e.cause?.httpStatus === 0)
    // No sync during the call: the contract isn't loaded, whatever the reason
    const notLoaded = {
      name: 'ChelErrorKvUpdateInvalid',
      message: `[chelonia/kv] set: ${CONTRACT_ID}::names: ${CONTRACT_ID} is not in local state`
    }
    await assert.rejects(set(), notLoaded)
    const state = sbp('chelonia/private/state')
    delete state[CONTRACT_ID]
    delete state.contracts[CONTRACT_ID]
    const before = syncs.count
    await assert.rejects(set(), notLoaded)
    assert.strictEqual(syncs.count, before)
    assert.deepStrictEqual(server.posts().map(({ status }) => status), [412])
  })

  it('kv/set rejects a contract released during the call as not in local state', async () => {
    writeAsDeviceB('names', ['a'])
    await activate()
    const onconflict: ChelKvOnConflictCallback = async ({ etag }) => {
      sbp('chelonia/private/removeImmediately', CONTRACT_ID)
      return [['b'], etag ?? undefined]
    }
    await assert.rejects(within(sbp('chelonia/kv/set', CONTRACT_ID, 'names', ['b'], {
      signingKeyId: keys.cskId, encryptionKeyId: keys.cekId, ifMatch: '"stale"', onconflict
    }) as Promise<unknown>, 'kv/set'), {
      name: 'ChelErrorKvUpdateInvalid',
      message: `[chelonia/kv] set: ${CONTRACT_ID}::names: ${CONTRACT_ID} is not in local state`
    })
  })

  // With the contract's lane idle, a release or a resync removes the contract at
  // once, after the call checked it but before it signs
  it('kv/set rejects a contract whose last reference is released right after the call as not in local state', async () => {
    await within(sbp('chelonia/contract/retain', CONTRACT_ID) as Promise<unknown>, 'retain')
    const write = sbp('chelonia/kv/set', CONTRACT_ID, 'names', ['b'], {
      signingKeyId: keys.cskId, encryptionKeyId: keys.cekId
    }) as Promise<unknown>
    const released = sbp('chelonia/contract/release', CONTRACT_ID) as Promise<unknown>
    assert.ok(!sbp('chelonia/private/state')[CONTRACT_ID])
    await assert.rejects(within(write, 'kv/set'), {
      name: 'ChelErrorKvUpdateInvalid',
      message: `[chelonia/kv] set: ${CONTRACT_ID}::names: ${CONTRACT_ID} is not in local state`
    })
    await within(released, 'the release')
    assert.deepStrictEqual(server.posts(), [])
  })

  for (const [title, heightWaitMs] of [
    ['waits for a resync started right after the call, then signs', 60_000],
    ['rejects with a height error if a resync started right after the call outlasts heightWaitMs', 0]
  ] as const) {
    it(`kv/set ${title}`, async () => {
      await activate()
      const release = holdSyncs()
      const write = settle(sbp('chelonia/kv/set', CONTRACT_ID, 'names', ['b'], {
        signingKeyId: keys.cskId, encryptionKeyId: keys.cekId, heightWaitMs
      }) as Promise<{ etag: string | null }>)
      const resynced = resync()
      assert.ok(resyncing())
      if (heightWaitMs) {
        await sleep(20)
        assert.strictEqual(server.posts().length, 0)
        release()
      }
      const { value, error } = await within(write, 'kv/set')
      release()
      await within(resynced, 'the resync')
      if (heightWaitMs) {
        assert.deepStrictEqual(value, { etag: server.etagOf('names') }, String(error))
        assert.deepStrictEqual(server.posts().map(({ status }) => status), [204])
        return
      }
      assert.strictEqual(error?.name, 'ChelErrorKvHeightAhead', String(error))
      assert.match(error.message, /a sync of it is still running/)
      assert.deepStrictEqual(error.cause, {
        requiredHeight: START_HEIGHT,
        exact: false,
        localHeight: undefined,
        etag: null,
        httpStatus: 0
      })
      assert.deepStrictEqual(server.posts(), [])
    })
  }

  // The height stamp is the registry height (no library operation was found to
  // leave the contract's keys without it at signing time)
  it('kv/set rejects a contract without a registry height with a height error, posting nothing', async () => {
    const state = sbp('chelonia/private/state')
    const set = () => within(sbp('chelonia/kv/set', CONTRACT_ID, 'names', ['b'], {
      signingKeyId: keys.cskId, encryptionKeyId: keys.cekId
    }) as Promise<unknown>, 'kv/set')
    const noHeight = (e: Error & { cause?: unknown }) => {
      assert.strictEqual(e.name, 'ChelErrorKvHeightAhead', String(e))
      assert.match(e.message, /the local contract is not loaded; sync the contract and retry$/)
      assert.deepStrictEqual(e.cause, {
        requiredHeight: 0, exact: false, localHeight: undefined, etag: null, httpStatus: 0
      })
      return true
    }
    delete state.contracts[CONTRACT_ID].height
    await assert.rejects(set(), noHeight)
    delete state.contracts[CONTRACT_ID]
    await assert.rejects(set(), noHeight)
    assert.deepStrictEqual(server.posts(), [])
  })
})
