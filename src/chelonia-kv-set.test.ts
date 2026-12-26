import { EDWARDS25519SHA512BATCH, keygen, keyId, serializeKey, type Key } from '@chelonia/crypto'
import sbp from '@sbp/sbp'
import * as assert from 'node:assert'
import { afterEach, beforeEach, describe, it } from 'node:test'

import './chelonia.js'
import './internals.js'
import {
  ChelErrorInvalidMessageHeight,
  ChelErrorSignatureKeyUnauthorized,
  ChelErrorUnexpectedHttpResponseCode,
  findErrorCause,
  isKvConflict,
  isKvHeightAhead,
  isKvHeightMalformed,
  kvHeightAheadCause
} from './errors.js'
import { ChelErrorKvMaxAttempts } from './internal-errors.js'
import { kvHeightTimings } from './kv-height.js'
import { signedOutgoingDataWithRawKey } from './signedData.js'
import { captureConsole, within, type FetchInit } from './test-utils.js'
import type {
  ChelContractState, ChelKvGetResult, ChelKvOnConflictCallback, ChelRootState, CheloniaConfig,
  JSONType, KvConflictCause
} from './types.js'

// An abort rejects with its reason if that is an Error (STOP below); with a
// non-Error reason, or none (chelonia/reset aborts without one), with an AbortError
const STOP = new Error('stop')

type ConflictArgs = Parameters<ChelKvOnConflictCallback>[0]

const setupContract = (): { contractID: string; signingKeyId: string; signingKey: Key } => {
  const contractID = 'cid-kv-set-recovery'
  const signingKey = keygen(EDWARDS25519SHA512BATCH)
  const signingKeyId = keyId(signingKey)
  const rootState = sbp('chelonia/private/state') as ChelRootState
  rootState.contracts[contractID] = {
    height: 1,
    HEAD: '',
    previousKeyOp: '',
    type: 'test-contract'
  }
  ;(rootState as unknown as Record<string, unknown>)[contractID] = {
    _vm: {
      authorizedKeys: {
        [signingKeyId]: {
          id: signingKeyId,
          name: '#sak',
          purpose: ['sig', 'sak'],
          data: serializeKey(signingKey, false),
          _notBeforeHeight: 0
        }
      }
    }
  }
  rootState.secretKeys = { [signingKeyId]: serializeKey(signingKey, true) }
  return { contractID, signingKeyId, signingKey }
}

// A correctly signed KV value with an arbitrary height stamp
const signValue = (signingKey: Key, key: string, data: JSONType, height: unknown) => ({
  ...signedOutgoingDataWithRawKey(signingKey, data).serialize(key + String(height)),
  height
})

// As if an event had committed `height`
const setLocalHeight = (contractID: string, height: number) => {
  (sbp('chelonia/private/state') as ChelRootState).contracts[contractID].height = height
  sbp('chelonia/kv/_notifyHeight', contractID, height)
}

// Serves `served.body` to every request (with etag 'etag-1')
const serve = (served: { body: unknown }) => {
  sbp('chelonia/configure', {
    connectionURL: 'https://example.test',
    fetch: async () => new Response(JSON.stringify(served.body), {
      status: 200, headers: { etag: 'etag-1' }
    })
  } as Partial<CheloniaConfig>)
}

const NON_CANONICAL_STAMPS = ['1e1', '010', ' 10', '10 ', '-1', '', '0x1', 1.5, -1, null, undefined]

// Answers every request with `respond`; returns the methods requested so far
const stubFetch = (
  respond: (method: string, init?: FetchInit) => Response | Promise<Response>
): string[] => {
  const calls: string[] = []
  sbp('chelonia/configure', {
    connectionURL: 'https://example.test',
    fetch: async (_url: string, init?: FetchInit) => {
      const method = init?.method ?? 'GET'
      calls.push(method)
      return respond(method, init)
    }
  } as Partial<CheloniaConfig>)
  return calls
}

const conflict = (body?: unknown, etag?: string) =>
  new Response(body === undefined ? '' : JSON.stringify(body), {
    status: 412, headers: etag ? { etag } : {}
  })

// The server's contract height isn't the posted stamp; it stores `stored`
const staleStamp = (stored?: unknown) =>
  new Response(stored === undefined ? '' : JSON.stringify(stored), {
    status: 409, headers: { etag: 'etag-0' }
  })

type Post = { height: string; ifMatch: string | null; body: { _signedData: string[] } }

// Answers the n-th POST (from 0) with `respond`; returns the POSTs so far
const recordPosts = (respond: (n: number) => Response): Post[] => {
  const posts: Post[] = []
  stubFetch((method, init) => {
    assert.strictEqual(method, 'POST')
    const body = JSON.parse(String(init!.body))
    posts.push({ height: body.height, ifMatch: new Headers(init!.headers).get('if-match'), body })
    return respond(posts.length - 1)
  })
  return posts
}

const accepted = () => new Response(null, { status: 204, headers: { 'x-cid': 'cid-ok' } })

const merge = async (
  { etag }: { etag: string | null | undefined }
): Promise<[JSONType, string | undefined]> => [{ x: 2 }, etag ?? undefined]

// Where `kv/set` first reads a server value (served with etag 'etag-5'): the
// requests made by then, and that response's status
const valueSources: {
  label: string;
  data: JSONType | undefined;
  requests: string[];
  httpStatus: number;
  respond: (value: unknown) => (method: string) => Response;
}[] = [
  {
    label: 'a 412',
    data: { x: 1 },
    requests: ['POST'],
    httpStatus: 412,
    respond: (value) => () => conflict(value, 'etag-5')
  },
  {
    label: 'a recovery GET',
    data: { x: 1 },
    requests: ['POST', 'GET'],
    httpStatus: 200,
    respond: (value) => (method) =>
      method === 'POST' ? conflict() : Response.json(value, { headers: { etag: 'etag-5' } })
  },
  {
    label: 'a fetch-first GET',
    data: undefined,
    requests: ['GET'],
    httpStatus: 200,
    respond: (value) => () => Response.json(value, { headers: { etag: 'etag-5' } })
  }
]

describe('chelonia/kv/set', () => {
  const originalRandom = Math.random
  const timings = { ...kvHeightTimings }
  // Intentionally scoped to this describe rather than hoisted to module
  // scope, so the re-init only wraps this suite's tests.
  beforeEach(() => {
    sbp('chelonia/_init')
    // No conflict backoff unless a test asks for one
    Math.random = () => 0
  })

  // Re-init after each test so the stubbed `fetch` doesn't leak past this
  // suite (`_init` rebuilds the default config; any later suite in this
  // file would otherwise see the stub).
  afterEach(() => {
    Math.random = originalRandom
    Object.assign(kvHeightTimings, timings)
    sbp('chelonia/_init')
  })

  it('rejects invalid options with a TypeError before any request', async () => {
    const { contractID, signingKeyId } = setupContract()
    const calls = stubFetch(() => new Response(null, { status: 204 }))
    const set = (data: JSONType | undefined, options: Record<string, unknown>) => within(
      sbp('chelonia/kv/set', contractID, 'settings', data, { signingKeyId, ...options }), 'kv/set'
    )

    for (const maxAttempts of [0, -1, 1.5, NaN, Infinity, 2 ** 53, '3']) {
      await assert.rejects(() => set({ x: 1 }, { maxAttempts }), TypeError, String(maxAttempts))
    }
    for (const heightWaitMs of [-1, NaN, Infinity, -Infinity, '5']) {
      await assert.rejects(() => set({ x: 1 }, { heightWaitMs }), TypeError, String(heightWaitMs))
    }
    for (const onconflict of [undefined, null, 'merge']) {
      await assert.rejects(() => set(undefined, { onconflict }), TypeError)
    }
    for (const onconflict of ['merge', {}, false]) {
      await assert.rejects(
        () => set({ x: 1 }, { onconflict }),
        { name: 'TypeError', message: /`onconflict` must be a function/ },
        String(onconflict)
      )
    }
    assert.deepStrictEqual(calls, [])

    for (const maxAttempts of [null, undefined, 1]) await set({ x: 1 }, { maxAttempts })
    for (const heightWaitMs of [null, undefined, 0, 2 ** 40]) await set({ x: 1 }, { heightWaitMs })
    for (const onconflict of [null, undefined]) await set({ x: 1 }, { onconflict })
    assert.deepStrictEqual(calls, Array(9).fill('POST'))
  })

  it('rejects a 412 without onconflict at once, describing its value', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    kvHeightTimings.waitMs = 60_000
    const value = (height: string) => signValue(signingKey, 'settings', { x: 9 }, height)
    const cases: [unknown, string | undefined, KvConflictCause][] = [
      [value('1'), 'etag-1', { currentStatus: 'present', currentData: { x: 9 }, etag: 'etag-1' }],
      [value('5'), 'etag-5', { currentStatus: 'ahead', requiredHeight: 5, etag: 'etag-5' }],
      [undefined, undefined, { currentStatus: 'absent', currentData: undefined, etag: null }],
      [value('01'), 'etag-m', { currentStatus: 'malformed', etag: 'etag-m' }]
    ]
    // `etag` is always set, so a consumer reads it with no `undefined` case
    const etagOf = (cause: KvConflictCause): string | null => cause.etag
    for (const [body, etag, cause] of cases) {
      const calls = stubFetch(() => conflict(body, etag))
      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId, maxAttempts: 3
      }).catch((e: unknown) => e), `kv/set (${cause.currentStatus})`)
      assert.ok(e instanceof ChelErrorKvMaxAttempts && isKvConflict(e))
      assert.strictEqual(e.message, `[chelonia/kv] set: ${contractID}::settings got a conflict, ` +
        'and no onconflict handler was provided')
      assert.deepStrictEqual(e.cause, cause)
      assert.strictEqual(etagOf(e.cause as KvConflictCause), etag ?? null)
      assert.deepStrictEqual(calls, ['POST'])
    }
  })

  it('describes only the final 412 when attempts run out', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const values = [{ x: 'a' }, { x: 'b' }].map((data) => signValue(signingKey, 'settings', data, '1'))
    let posts = 0
    stubFetch(() => { const i = posts++; return conflict(values[i], `etag-${i}`) })
    const seen: unknown[] = []

    const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId,
      maxAttempts: 2,
      onconflict: (args: { currentData: JSONType | undefined; etag: string | null }) => {
        seen.push(args.currentData)
        return merge(args)
      }
    }).catch((e: unknown) => e), 'kv/set')
    assert.deepStrictEqual(seen, [{ x: 'a' }])
    assert.ok(e instanceof ChelErrorKvMaxAttempts)
    assert.deepStrictEqual(e.cause, { currentStatus: 'present', currentData: { x: 'b' }, etag: 'etag-1' })
  })

  it("passes kv/set's conflict error through queuedSet unchanged", async () => {
    const { contractID, signingKey } = setupContract()
    const value = signValue(signingKey, 'settings', { x: 9 }, '1')
    const calls = stubFetch(() => conflict(value, 'etag-1'))

    const e = await within(sbp('chelonia/kv/queuedSet', {
      contractID,
      key: 'settings',
      data: { x: 1 },
      signingKeyName: '#sak',
      maxAttempts: 2,
      onconflict: merge
    }).catch((e: unknown) => e), 'kv/queuedSet')
    // Unlike kv/update and clear, which remap it to ChelErrorKvConflict
    assert.strictEqual((e as Error).name, 'ChelErrorKvMaxAttempts')
    assert.ok(isKvConflict(e))
    assert.deepStrictEqual(calls, ['POST', 'POST'])
  })

  it('rejects a final ahead or malformed 412 with a height error unless allowed', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    kvHeightTimings.waitMs = 60_000
    let onconflictCalls = 0
    // The final 412 is read without waiting for the height
    const set = (blind?: boolean) => within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId,
      maxAttempts: 1,
      allowUnverifiedConflict: blind,
      onconflict: () => { onconflictCalls++; return merge({ etag: null }) }
    }).catch((e: unknown) => e), 'kv/set', 1000)
    const ahead = () => conflict(signValue(signingKey, 'settings', { x: 9 }, '5'), 'etag-5')
    const malformed = () => conflict(signValue(signingKey, 'settings', { x: 9 }, '1e0'), 'etag-m')

    stubFetch(ahead)
    const e = await set()
    assert.ok(isKvHeightAhead(e))
    assert.deepStrictEqual(kvHeightAheadCause(e), {
      requiredHeight: 5, exact: true, localHeight: 1, etag: 'etag-5', httpStatus: 412
    })
    stubFetch(malformed)
    assert.ok(isKvHeightMalformed(await set()))

    // A blind writer gets a conflict describing the value
    for (const [respond, cause] of [
      [ahead, { currentStatus: 'ahead', requiredHeight: 5, etag: 'etag-5' }],
      [malformed, { currentStatus: 'malformed', etag: 'etag-m' }]
    ] as const) {
      stubFetch(respond)
      const e = await set(true)
      assert.ok(e instanceof ChelErrorKvMaxAttempts)
      assert.deepStrictEqual(e.cause, cause)
    }
    assert.strictEqual(onconflictCalls, 0)
  })

  it('rejects with the abort reason when aborted while reading the final 412', async () => {
    const { contractID, signingKeyId } = setupContract()
    const controller = new AbortController()
    const reason = new Error('stopped')
    const calls = stubFetch((method, init) => {
      if (method === 'POST') return conflict()
      controller.abort(reason)
      throw init!.signal!.reason
    })

    await assert.rejects(
      within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId, maxAttempts: 1, onconflict: merge, signal: controller.signal
      }), 'kv/set'),
      (e: unknown) => e === reason
    )
    assert.deepStrictEqual(calls, ['POST', 'GET'])
  })

  it('rejects with the abort reason when aborted while the final recovery GET fails', async () => {
    const { contractID, signingKeyId } = setupContract()
    const controller = new AbortController()
    const reason = new Error('stopped')
    const calls = stubFetch((method) => {
      if (method === 'POST') return conflict()
      controller.abort(reason)
      return new Response('', { status: 500 })
    })

    await assert.rejects(
      within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId, maxAttempts: 1, onconflict: merge, signal: controller.signal
      }), 'kv/set'),
      (e: unknown) => e === reason
    )
    assert.deepStrictEqual(calls, ['POST', 'GET'])
  })

  for (const [label, abort, expected] of [
    ['the caller aborts', (c: AbortController) => c.abort(STOP), (e: unknown) => e === STOP],
    ['Chelonia resets', () => sbp('chelonia/reset'),
      (e: unknown) => (e as Error).name === 'AbortError']
  ] as const) {
    for (const phase of [
      'conflict backoff', 'blind writer\'s conflict backoff', 'height wait', 'stale-stamp wait'
    ] as const) {
      it(`ends the ${phase} at once when ${label}`, async () => {
        const { contractID, signingKeyId, signingKey } = setupContract()
        const blind = phase === 'blind writer\'s conflict backoff'
        const body = phase === 'height wait' || blind
          ? signValue(signingKey, 'settings', { x: 9 }, '5')
          : undefined
        const backoff = phase.endsWith('conflict backoff')
        // Only the backoff draws a random delay after the response
        let draws = 0
        Math.random = () => { draws++; return backoff ? 0.999 : 0 }
        const controller = new AbortController()
        let onconflictCalls = 0
        let aborted: unknown
        let backedOff: boolean | undefined
        const calls = stubFetch(() => {
          draws = 0
          setTimeout(() => {
            backedOff = draws > 0
            aborted = abort(controller)
          }, 10)
          return phase === 'stale-stamp wait' ? staleStamp() : conflict(body, 'etag-1')
        })

        const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
          signingKeyId,
          signal: controller.signal,
          heightWaitMs: 60_000,
          allowUnverifiedConflict: blind,
          onconflict: () => { onconflictCalls++; return merge({ etag: null }) }
        }).catch((e: unknown) => e), `kv/set in its ${phase}`, 1000)
        assert.ok(expected(e), String(e))
        assert.strictEqual(onconflictCalls, 0)
        assert.deepStrictEqual(calls, ['POST'])
        assert.strictEqual(backedOff, backoff, 'the phase the abort ended')
        await within(Promise.resolve(aborted), 'the abort')
      })
    }
  }

  // A 404 or 410 just means the key is absent
  for (const status of [404, 410]) {
    it(`bounds body-less conflict recovery GETs to one per set call (GET ${status})`, async () => {
      const { contractID, signingKeyId } = setupContract()
      const calls = stubFetch((method) =>
        new Response('', { status: method === 'POST' ? 412 : status }))
      const logs = captureConsole(['warn'])
      try {
        await assert.rejects(
          within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
            signingKeyId, maxAttempts: 3, onconflict: merge
          }), 'kv/set'),
          (e: unknown) => e instanceof ChelErrorKvMaxAttempts
        )
      } finally {
        logs.restore()
      }
      assert.deepStrictEqual(calls, ['POST', 'GET', 'POST', 'POST'])
      assert.deepStrictEqual(logs.entries, [])
    })
  }

  const setWithFailedRecoveryGet = async (maxAttempts: number) => {
    const { contractID, signingKeyId } = setupContract()
    const calls = stubFetch((method) => new Response('', method === 'POST'
      ? { status: 412 }
      : { status: 500, statusText: 'Internal Server Error' }))
    let onconflictCalls = 0
    const logs = captureConsole(['warn'])
    try {
      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId,
        maxAttempts,
        onconflict: (args: ConflictArgs) => { onconflictCalls++; return merge(args) }
      }).catch((e: unknown) => e), 'kv/set')
      return { contractID, e, effects: { onconflictCalls, calls, warnings: logs.entries } }
    } finally {
      logs.restore()
    }
  }

  it("rejects with the HTTP error of a body-less 412's failed recovery GET", async () => {
    const { contractID, e, effects } = await setWithFailedRecoveryGet(3)
    assert.ok(e instanceof ChelErrorUnexpectedHttpResponseCode, String(e))
    assert.deepStrictEqual([e.message, e.cause], [
      `[chelonia/kv] set: ${contractID}::settings: GET failed with 500: Internal Server Error`, 500
    ])
    assert.deepStrictEqual(effects, { onconflictCalls: 0, calls: ['POST', 'GET'], warnings: [] })
  })

  it("doesn't call the value absent when the final 412's recovery GET fails", async () => {
    const { e, effects } = await setWithFailedRecoveryGet(1)
    assert.ok(e instanceof ChelErrorKvMaxAttempts && isKvConflict(e), String(e))
    assert.deepStrictEqual(e.cause, { etag: null })
    assert.deepStrictEqual(effects, { onconflictCalls: 0, calls: ['POST', 'GET'], warnings: [] })
  })

  it('falls back when AbortSignal.any is unavailable and propagates aborts', async () => {
    const { contractID, signingKeyId } = setupContract()
    const originalAny = (AbortSignal as unknown as { any?: typeof AbortSignal.any }).any
    const callerController = new AbortController()
    const callerError = new DOMException('caller stopped', 'AbortError')
    Object.defineProperty(AbortSignal, 'any', {
      configurable: true,
      value: undefined
    })
    sbp('chelonia/configure', {
      connectionURL: 'https://example.test',
      fetch: async (_url: string, opts?: { signal?: AbortSignal }) => {
        return await new Promise<Response>((_resolve, reject) => {
          const signal = opts?.signal
          if (!signal) throw new Error('missing composed signal')
          if (signal.aborted) return reject(signal.reason)
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
          setTimeout(() => callerController.abort(callerError), 0)
        })
      }
    } as Partial<CheloniaConfig>)

    try {
      await assert.rejects(
        within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
          signingKeyId,
          signal: callerController.signal
        }), 'kv/set'),
        callerError
      )
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        configurable: true,
        value: originalAny
      })
    }
  })

  it('fallback composed signal is aborted when the caller signal already is', async () => {
    const { contractID, signingKeyId } = setupContract()
    const originalAny = (AbortSignal as unknown as { any?: typeof AbortSignal.any }).any
    const callerController = new AbortController()
    const callerError = new DOMException('already stopped', 'AbortError')
    callerController.abort(callerError)
    Object.defineProperty(AbortSignal, 'any', {
      configurable: true,
      value: undefined
    })
    sbp('chelonia/configure', {
      connectionURL: 'https://example.test',
      fetch: async (_url: string, opts?: { signal?: AbortSignal }) => {
        const signal = opts?.signal
        assert.strictEqual(signal?.aborted, true)
        throw signal!.reason
      }
    } as Partial<CheloniaConfig>)

    try {
      await assert.rejects(
        within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
          signingKeyId,
          signal: callerController.signal
        }), 'kv/set'),
        callerError
      )
    } finally {
      Object.defineProperty(AbortSignal, 'any', {
        configurable: true,
        value: originalAny
      })
    }
  })

  it('cleans fallback composed-signal listeners after successful writes', async () => {
    const { contractID, signingKeyId } = setupContract()
    const originalAny = (AbortSignal as unknown as { any?: typeof AbortSignal.any }).any
    const callerController = new AbortController()
    const originalRemove = callerController.signal.removeEventListener.bind(callerController.signal)
    let removed = 0
    callerController.signal.removeEventListener = ((...args: Parameters<typeof originalRemove>) => {
      removed++
      return originalRemove(...args)
    }) as typeof callerController.signal.removeEventListener
    Object.defineProperty(AbortSignal, 'any', {
      configurable: true,
      value: undefined
    })
    sbp('chelonia/configure', {
      connectionURL: 'https://example.test',
      fetch: async () => new Response('', {
        status: 200,
        headers: { 'x-cid': 'success-cid' }
      })
    } as Partial<CheloniaConfig>)

    try {
      await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId,
        signal: callerController.signal
      }), 'kv/set')
    } finally {
      callerController.signal.removeEventListener = originalRemove
      Object.defineProperty(AbortSignal, 'any', {
        configurable: true,
        value: originalAny
      })
    }

    assert.strictEqual(removed, 1)
  })

  it('returns null etag when a retry succeeds without etag headers', async () => {
    const { contractID, signingKeyId } = setupContract()
    let calls = 0
    sbp('chelonia/configure', {
      connectionURL: 'https://example.test',
      fetch: async (_url: string, opts?: { method?: string }) => {
        calls++
        if (opts?.method === 'POST' && calls === 1) {
          return new Response('', { status: 412, headers: { etag: 'stale-etag' } })
        }
        return new Response('', { status: 200 })
      }
    } as Partial<CheloniaConfig>)

    const result = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId,
      onconflict: async (): Promise<[JSONType, string | undefined]> => [{ x: 2 }, 'stale-etag']
    }), 'kv/set') as { etag: string | null }

    assert.deepStrictEqual(result, { etag: null })
  })

  it('leaves the final value out of the cause when it cannot be read', async () => {
    const { contractID, signingKeyId } = setupContract()
    const unverifiable = signValue(keygen(EDWARDS25519SHA512BATCH), 'settings', { x: 9 }, '1')
    for (const body of ['not json', JSON.stringify(unverifiable)]) {
      stubFetch(() => new Response(body, { status: 412, headers: { etag: 'etag-1' } }))
      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId, maxAttempts: 1, onconflict: merge
      }).catch((e: unknown) => e), 'kv/set')
      assert.ok(e instanceof ChelErrorKvMaxAttempts)
      assert.deepStrictEqual(e.cause, { etag: 'etag-1' })
    }
    // A body that isn't JSON ends the call, whatever the attempts left
    const calls = stubFetch(() =>
      new Response('not json', { status: 412, headers: { etag: 'etag-1' } }))
    let onconflictCalls = 0
    const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId,
      maxAttempts: 2,
      onconflict: (args: ConflictArgs) => { onconflictCalls++; return merge(args) }
    }).catch((e: unknown) => e), 'kv/set')
    assert.ok(e instanceof ChelErrorKvMaxAttempts && isKvConflict(e))
    assert.deepStrictEqual([e.cause, onconflictCalls, calls], [{ etag: 'etag-1' }, 0, ['POST']])
  })

  // Like a non-final 412
  it("rejects a fetch-first GET whose value can't be read with a conflict error", async () => {
    const { contractID, signingKeyId } = setupContract()
    const calls = stubFetch(() =>
      new Response('not json', { status: 200, headers: { etag: 'etag-1' } }))
    let onconflictCalls = 0
    const e = await within(sbp('chelonia/kv/set', contractID, 'settings', undefined, {
      signingKeyId,
      onconflict: (args: ConflictArgs) => { onconflictCalls++; return merge(args) }
    }).catch((e: unknown) => e), 'kv/set')
    assert.ok(e instanceof ChelErrorKvMaxAttempts && isKvConflict(e), String(e))
    assert.deepStrictEqual([e.cause, onconflictCalls, calls], [{ etag: 'etag-1' }, 0, ['GET']])
  })

  // `sbp` calls aren't type-checked; undefined data would loop on the fetch-first GET,
  // and a string would write its first character with the second as the etag
  it('rejects an onconflict result that is not [data, etag] with a TypeError', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const value = () => signValue(signingKey, 'settings', { x: 9 }, '1')
    const results = [(etag: unknown) => [undefined, etag], () => true, () => ({}), () => 'ab']
    for (const [data, result] of results.flatMap((r) => [[{ x: 1 }, r], [undefined, r]] as const)) {
      let onconflictCalls = 0
      // A failing request ends a loop
      const calls: string[] = stubFetch((method) => {
        if (calls.length > 2) return new Response('', { status: 500 })
        return method === 'POST'
          ? conflict(value(), 'etag-1')
          : Response.json(value(), { headers: { etag: 'etag-1' } })
      })
      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', data, {
        signingKeyId,
        onconflict: async ({ etag }: ConflictArgs) => {
          onconflictCalls++
          return result(etag)
        }
      }).catch((e: unknown) => e), 'kv/set')
      assert.ok(e instanceof TypeError, String(e))
      assert.strictEqual(e.message, `[chelonia/kv] set: ${contractID}::settings: \`onconflict\` ` +
        "must return [data, etag] or false (data can't be undefined)")
      assert.deepStrictEqual([onconflictCalls, calls], [1, [data ? 'POST' : 'GET']])
    }
    // `null` is data
    let posts = 0
    stubFetch(() => posts++ ? accepted() : conflict(value(), 'etag-1'))
    const result = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId, onconflict: async ({ etag }: ConflictArgs) => [null, etag ?? undefined]
    }), 'kv/set with null data')
    assert.deepStrictEqual([result, posts], [{ etag: 'cid-ok' }, 2])
  })

  // Unlike a 404 or 410, an empty 2xx doesn't say that the key is absent
  it("doesn't read an empty successful GET as an absent value", async () => {
    const { contractID, signingKeyId } = setupContract()
    for (const status of [200, 204]) {
      for (const source of valueSources.filter(({ label }) => label.endsWith('GET'))) {
        let onconflictCalls = 0
        const calls: string[] = stubFetch((method) => {
          if (calls.length > source.requests.length) return accepted()
          return method === 'POST'
            ? conflict()
            : new Response(null, { status, headers: { etag: 'etag-5' } })
        })
        const e = await within(sbp('chelonia/kv/set', contractID, 'settings', source.data, {
          signingKeyId,
          onconflict: (args: ConflictArgs) => { onconflictCalls++; return merge(args) }
        }).catch((e: unknown) => e), `kv/set (${source.label}, ${status})`)
        const label = `${source.label}, ${status}: ${String(e)}`
        assert.ok(isKvConflict(e), label)
        assert.match(e.message, /got a server value that can't be read$/, label)
        assert.deepStrictEqual([onconflictCalls, calls], [0, source.requests], label)
      }
    }
  })

  // The cause can't tell the last five apart
  it('prefixes its errors with the contract and key, and says why it gave up', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const prefix = `[chelonia/kv] set: ${contractID}::settings`
    const stranger = keygen(EDWARDS25519SHA512BATCH)
    const readable = signValue(signingKey, 'settings', { x: 9 }, '1')
    const undecodable = signValue(stranger, 'settings', { x: 9 }, '1')
    const status = (code: number, statusText: string) => () =>
      new Response('', { status: code, statusText })
    const cases: [JSONType | undefined, object, (n: number) => Response, string, unknown][] = [
      [{ x: 1 }, { maxAttempts: 0 }, accepted, ': `maxAttempts` must be a safe integer >= 1', undefined],
      [{ x: 1 }, { heightWaitMs: -1 }, accepted, ': `heightWaitMs` must be a finite number >= 0',
        undefined],
      [undefined, {}, accepted, ': `onconflict` is required when `data` is undefined', undefined],
      [{ x: 1 }, {}, status(500, 'Internal Server Error'),
        ': POST failed with 500: Internal Server Error', 500],
      [undefined, { onconflict: merge }, status(503, 'Service Unavailable'),
        ': GET failed with 503: Service Unavailable', 503],
      [{ x: 1 }, {}, () => conflict(readable, 'etag-1'),
        ' got a conflict, and no onconflict handler was provided',
        { currentStatus: 'present', currentData: { x: 9 }, etag: 'etag-1' }],
      [{ x: 1 }, { maxAttempts: 2, onconflict: merge },
        (n) => conflict(n ? undecodable : readable, `etag-${n}`),
        ' ran out of attempts resolving conflicts', { etag: 'etag-1' }],
      [{ x: 1 }, { maxAttempts: 2, onconflict: merge },
        () => new Response('not json', { status: 412, headers: { etag: 'etag-1' } }),
        " got a server value that can't be read", { etag: 'etag-1' }],
      // Also on the last attempt, and in a recovery GET
      [{ x: 1 }, { maxAttempts: 1, onconflict: merge },
        () => new Response('not json', { status: 412, headers: { etag: 'etag-1' } }),
        " got a server value that can't be read", { etag: 'etag-1' }],
      [{ x: 1 }, { maxAttempts: 1, onconflict: merge },
        (n) => n ? new Response('not json', { status: 200 }) : conflict(),
        " got a server value that can't be read", { etag: null }],
      [{ x: 1 }, { maxAttempts: 1, onconflict: merge },
        (n) => n ? status(500, 'Internal Server Error')() : conflict(),
        ' ran out of attempts resolving conflicts', { etag: null }]
    ]
    for (const [data, options, respond, message, cause] of cases) {
      let n = 0
      stubFetch(() => respond(n++))
      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', data, {
        signingKeyId, ...options
      }).catch((e: unknown) => e), message) as Error
      assert.deepStrictEqual([e.message, e.cause], [prefix + message, cause])
    }
  })

  it("doesn't carry a recovered value into the final body-less 412's cause", async () => {
    const { contractID, signingKeyId } = setupContract()
    let capturedBody = ''
    let calls = 0
    sbp('chelonia/configure', {
      connectionURL: 'https://example.test',
      fetch: async (_url: string, opts?: { method?: string; body?: string }) => {
        calls++
        if (opts?.method === 'POST') {
          capturedBody ||= opts.body ?? ''
          return new Response('', { status: 412 })
        }
        return new Response(capturedBody, { status: 200, headers: { etag: 'etag-current' } })
      }
    } as Partial<CheloniaConfig>)

    await assert.rejects(
      within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId,
        maxAttempts: 2,
        onconflict: async (
          args: { currentData: JSONType | undefined; etag: string | null | undefined }
        ): Promise<[JSONType, string | undefined]> => [
          { x: (args.currentData as { x: number }).x + 1 },
          args.etag ?? undefined
        ]
      }), 'kv/set'),
      (e: unknown) => e instanceof ChelErrorKvMaxAttempts &&
        assert.deepStrictEqual(
          (e as { cause?: unknown }).cause,
          { currentStatus: 'absent', currentData: undefined, etag: null }
        ) === undefined
    )
    assert.deepStrictEqual(calls, 3)
  })

  for (const source of valueSources) {
    it(`waits for an ahead value from ${source.label} to become verifiable`, async () => {
      const { contractID, signingKeyId, signingKey } = setupContract()
      const reply = source.respond(signValue(signingKey, 'settings', { x: 9 }, '5'))
      const calls = stubFetch((method) => {
        const n = calls.length - source.requests.length
        if (n > 0) return new Response(null, { status: 204, headers: { 'x-cid': 'cid-ok' } })
        if (n === 0) setTimeout(() => setLocalHeight(contractID, 5), 10)
        return reply(method)
      })
      const seen: unknown[] = []

      const result = await within(sbp('chelonia/kv/set', contractID, 'settings', source.data, {
        signingKeyId,
        heightWaitMs: 60_000,
        onconflict: (args: ConflictArgs) => {
          seen.push([args.currentStatus, args.currentData, args.etag])
          return merge(args)
        }
      }), 'kv/set')
      assert.deepStrictEqual(result, { etag: 'cid-ok' })
      assert.deepStrictEqual(seen, [['present', { x: 9 }, 'etag-5']])
      assert.deepStrictEqual(calls, [...source.requests, 'POST'])
    })

    it(`rejects a value from ${source.label} it can't verify, without calling onconflict`, async () => {
      const { contractID, signingKeyId, signingKey } = setupContract()
      let onconflictCalls = 0
      const set = async (stamp: string, heightWaitMs: number) => {
        const calls = stubFetch(source.respond(signValue(signingKey, 'settings', { x: 9 }, stamp)))
        const e = await within(sbp('chelonia/kv/set', contractID, 'settings', source.data, {
          signingKeyId,
          heightWaitMs,
          onconflict: () => { onconflictCalls++; return merge({ etag: null }) }
        }).catch((e: unknown) => e), `kv/set (stamp ${stamp})`)
        assert.deepStrictEqual(calls, source.requests)
        return e
      }

      const ahead = await set('5', 20)
      assert.ok(isKvHeightAhead(ahead))
      assert.deepStrictEqual(kvHeightAheadCause(ahead), {
        requiredHeight: 5, exact: true, localHeight: 1, etag: 'etag-5', httpStatus: source.httpStatus
      })
      // No wait for a value that can never be verified
      assert.ok(isKvHeightMalformed(await set('01', 60_000)))
      assert.strictEqual(onconflictCalls, 0)
    })
  }

  it('gives onconflict values it cannot verify, without waiting, when allowed', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    kvHeightTimings.waitMs = 60_000
    const stamped = (stamp: string) => signValue(signingKey, 'settings', { x: 9 }, stamp)
    const fetchFirst = valueSources[2]
    const cases: [JSONType | undefined, (method: string) => Response, unknown[]][] = [
      [{ x: 1 }, () => conflict(stamped('5'), 'etag-5'), ['ahead', 5, 'ChelErrorKvHeightAhead']],
      [undefined, fetchFirst.respond(stamped('5')), ['ahead', 5, 'ChelErrorKvHeightAhead']],
      [{ x: 1 }, () => conflict(stamped('01'), 'etag-5'),
        ['malformed', undefined, 'ChelErrorKvHeightMalformed']],
      [{ x: 1 }, () => conflict(stamped('1'), 'etag-5'), ['present', undefined, { x: 9 }]],
      [{ x: 1 }, () => conflict(undefined, 'etag-5'), ['absent', undefined, undefined]]
    ]
    for (const [data, respond, expected] of cases) {
      stubFetch(respond)
      let seen: unknown[] = []
      const result = await within(sbp('chelonia/kv/set', contractID, 'settings', data, {
        signingKeyId,
        allowUnverifiedConflict: true,
        onconflict: async (args: ConflictArgs) => {
          let currentData: unknown
          try { currentData = args.currentData } catch (e) { currentData = (e as Error).name }
          assert.strictEqual(!!args.currentValue, args.currentStatus === 'present')
          seen = [args.currentStatus, args.requiredHeight, currentData]
          return false
        }
      }), `kv/set (${String(expected[0])})`)
      assert.deepStrictEqual(result, { etag: null })
      assert.deepStrictEqual(seen, expected)
    }
  })

  it('overwrites a malformed-stamp value with its etag, from onconflict or the cause', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const malformed = signValue(signingKey, 'settings', { x: 9 }, '01')
    // Only a write that matches the stored value's etag goes through
    const posts = recordPosts((n) =>
      posts[n].ifMatch === 'etag-m' ? accepted() : conflict(malformed, 'etag-m'))
    const set = (options: Record<string, unknown>) => within(
      sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, { signingKeyId, ...options }),
      'kv/set'
    )
    const seen: unknown[] = []

    const result = await set({
      allowUnverifiedConflict: true,
      onconflict: (args: ConflictArgs) => {
        seen.push([args.currentStatus, args.etag])
        return merge(args)
      }
    })
    assert.deepStrictEqual(result, { etag: 'cid-ok' })
    assert.deepStrictEqual(seen, [['malformed', 'etag-m']])

    const e = await set({}).catch((e: unknown) => e)
    assert.ok(e instanceof ChelErrorKvMaxAttempts)
    assert.deepStrictEqual(e.cause, { currentStatus: 'malformed', etag: 'etag-m' })
    const { etag } = e.cause as KvConflictCause
    assert.deepStrictEqual(await set({ ifMatch: etag }), { etag: 'cid-ok' })
    assert.deepStrictEqual(posts.map(({ ifMatch }) => ifMatch), ['""', 'etag-m', '""', 'etag-m'])
  })

  it('re-signs the same write once the height a 409 needs arrives, without onconflict', async () => {
    const { contractID, signingKeyId } = setupContract()
    const posts = recordPosts((n) => {
      if (n > 0) return accepted()
      setTimeout(() => setLocalHeight(contractID, 2), 10)
      return staleStamp()
    })

    const result = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId, ifMatch: 'etag-a', heightWaitMs: 60_000
    }), 'kv/set')
    assert.deepStrictEqual(result, { etag: 'cid-ok' })
    assert.deepStrictEqual(posts.map(({ height, ifMatch }) => [height, ifMatch]), [
      ['1', 'etag-a'], ['2', 'etag-a']
    ])
    const [first, second] = posts.map(({ body }) => body._signedData)
    assert.strictEqual(second[0], first[0])
    const resigned = sbp('chelonia/parseEncryptedOrUnencryptedDetachedMessage', {
      contractID, serializedData: posts[1].body, meta: 'settings'
    }) as ChelKvGetResult
    assert.deepStrictEqual(resigned.data, { x: 1 })
  })

  it("rejects with an inexact height error when a 409's height doesn't arrive in time", async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const stored = (stamp: string) => signValue(signingKey, 'settings', { x: 9 }, stamp)
    let onconflictCalls = 0
    // The stored value's stamp, when readable and higher, raises the height needed
    for (const [body, requiredHeight] of [
      [undefined, 2], [stored('4'), 4], [stored('0'), 2], [stored('04'), 2], ['not a value', 2]
    ] as const) {
      const posts = recordPosts(() => staleStamp(body))
      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId,
        heightWaitMs: 20,
        onconflict: () => { onconflictCalls++; return merge({ etag: null }) }
      }).catch((e: unknown) => e), `kv/set (requires ${requiredHeight})`)
      assert.ok(isKvHeightAhead(e))
      assert.deepStrictEqual(kvHeightAheadCause(e), {
        requiredHeight, exact: false, localHeight: 1, etag: 'etag-0', httpStatus: 409
      })
      assert.match(e.message, new RegExp(
        `: the server needs contract height ${requiredHeight} or later, but the local ` +
          'contract is at height 1; sync the contract and retry$'
      ))
      assert.strictEqual(posts.length, 1)
    }
    assert.strictEqual(onconflictCalls, 0)
  })

  it('gives up after five re-signs in one call, whatever maxAttempts is', async () => {
    // Fewer and more conflict attempts than re-signs
    for (const maxAttempts of [1, 10]) {
      const { contractID, signingKeyId } = setupContract()
      let onconflictCalls = 0
      // Each write finds the server one event further along
      const posts = recordPosts((n) => {
        setLocalHeight(contractID, n + 2)
        return staleStamp()
      })

      const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId,
        maxAttempts,
        onconflict: () => { onconflictCalls++; return merge({ etag: null }) }
      }).catch((e: unknown) => e), `kv/set (maxAttempts ${maxAttempts})`)
      assert.ok(isKvHeightAhead(e))
      // The local contract has reached the height the last 409 needs
      assert.deepStrictEqual(kvHeightAheadCause(e), {
        requiredHeight: 7, exact: false, localHeight: 7, etag: 'etag-0', httpStatus: 409
      })
      assert.match(e.message, new RegExp(
        ': the contract kept advancing: after 5 re-signs the server still rejected the height ' +
          'stamp \\(it needs contract height 7 or later, which the local contract reached only ' +
          'after the last write was signed\\); retry$'
      ))
      assert.deepStrictEqual(posts.map(({ height }) => height), ['1', '2', '3', '4', '5', '6'])
      assert.strictEqual(onconflictCalls, 0)
    }
  })

  it('waits a random 0.25-0.5 s before each re-sign after the first', async (t) => {
    // The shortest and the longest delays
    for (const [random, delay] of [[0, 250], [0.999, 500]] as const) {
      const { contractID, signingKeyId } = setupContract()
      Math.random = () => random
      // Only kv/set sets timers between the POSTs: no pubsub client or harness here, and the
      // height that each 409 needs is already reached (no wait timer)
      const timers = t.mock.method(globalThis, 'setTimeout')
      // When each POST came, and how many timers had been set by then
      const times: number[] = []
      const marks: number[] = []
      // Each write finds the server one event further along, until the third re-sign
      const posts = recordPosts((n) => {
        times.push(performance.now())
        marks.push(timers.mock.callCount())
        if (n === 3) return accepted()
        setLocalHeight(contractID, n + 2)
        return staleStamp()
      })
      const result = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
        signingKeyId
      }), 'kv/set')
      timers.mock.restore()
      assert.deepStrictEqual(result, { etag: 'cid-ok' })
      assert.deepStrictEqual(posts.map(({ height }) => height), ['1', '2', '3', '4'])
      // The timers set between two POSTs: none before the first re-sign (a wall-clock
      // bound would fail whenever the event loop is late), one delay before each other
      const delays = marks.slice(1).map((mark, i) =>
        timers.mock.calls.slice(marks[i], mark).map(({ arguments: args }) => args[1]))
      assert.deepStrictEqual(delays, [[], [delay], [delay]])
      // ...that kv/set waits for: an event loop running late only makes gaps longer
      const gaps = times.slice(1).map((time, i) => Math.round(time - times[i]))
      assert.ok(gaps[1] >= delay - 5 && gaps[2] >= delay - 5, `gaps ${gaps}`)
    }
  })

  it('ends the re-sign delay at once when the caller aborts', async () => {
    const { contractID, signingKeyId } = setupContract()
    // Delays of 500 ms
    Math.random = () => 0.999
    const controller = new AbortController()
    const aborted = recordPosts((n) => {
      if (n === 1) setTimeout(() => controller.abort(STOP), 10)
      setLocalHeight(contractID, n + 2)
      return staleStamp()
    })
    const e = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId, signal: controller.signal
    }).catch((e: unknown) => e), 'the aborted kv/set', 300)
    assert.strictEqual(e, STOP)
    assert.strictEqual(aborted.length, 2)
  })

  it('keeps re-signs apart from conflict attempts, re-signing what onconflict chose', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const current = signValue(signingKey, 'settings', { x: 9 }, '1')
    const posts = recordPosts((n) => {
      if (n === 1) return conflict(current, 'etag-1')
      if (n === 3) return accepted()
      setLocalHeight(contractID, n + 2)
      return staleStamp()
    })
    let onconflictCalls = 0

    const result = await within(sbp('chelonia/kv/set', contractID, 'settings', { x: 1 }, {
      signingKeyId,
      ifMatch: 'etag-a',
      maxAttempts: 2,
      onconflict: (args: ConflictArgs) => { onconflictCalls++; return merge(args) }
    }), 'kv/set')
    assert.deepStrictEqual(result, { etag: 'cid-ok' })
    assert.strictEqual(onconflictCalls, 1)
    assert.deepStrictEqual(
      posts.map(({ height, ifMatch, body }) => [height, ifMatch, JSON.parse(body._signedData[0])]),
      [['1', 'etag-a', { x: 1 }], ['2', 'etag-a', { x: 1 }], ['2', 'etag-1', { x: 2 }],
        ['4', 'etag-1', { x: 2 }]]
    )
  })

  it('keeps the relay URL it started with when connectionURL changes during the call', async () => {
    const { contractID, signingKeyId, signingKey } = setupContract()
    const value = () => Response.json(signValue(signingKey, 'settings', { x: 9 }, '1'), {
      headers: { etag: 'etag-1' }
    })
    const paths: [string, JSONType | undefined, (n: number) => Response, string[]][] = [
      ["a body-less 412's recovery GET and retry", { x: 1 }, (n) =>
        [conflict(), value()][n] ?? accepted(), ['POST', 'GET', 'POST']],
      ['a fetch-first GET and its POST', undefined, (n) => n ? accepted() : value(),
        ['GET', 'POST']],
      ["a 409's re-signed POST", { x: 1 }, (n) => {
        if (n) return accepted()
        setLocalHeight(contractID, 2)
        return staleStamp()
      }, ['POST', 'POST']]
    ]
    for (const [label, data, respond, methods] of paths) {
      const requests: string[] = []
      sbp('chelonia/configure', {
        connectionURL: 'https://a.test',
        fetch: async (url: string, init?: FetchInit) => {
          requests.push(`${init?.method ?? 'GET'} ${url}`)
          if (requests.length === 1) {
            await sbp('chelonia/configure', { connectionURL: 'https://b.test' })
          }
          return respond(requests.length - 1)
        }
      } as Partial<CheloniaConfig>)
      await within(sbp('chelonia/kv/set', contractID, 'settings', data, {
        signingKeyId, onconflict: merge
      }), `kv/set (${label})`)
      assert.deepStrictEqual(
        requests,
        methods.map((method) => `${method} https://a.test/kv/${contractID}/settings`),
        label
      )
    }
  })
})

describe('chelonia/kv/get', () => {
  beforeEach(() => {
    sbp('chelonia/_init')
  })

  // Same leak-prevention as the `chelonia/kv/set` block above.
  const timings = { ...kvHeightTimings }
  afterEach(() => {
    Object.assign(kvHeightTimings, timings)
    sbp('chelonia/_init')
  })

  it('returns values stamped at or below the local height', async () => {
    const { contractID, signingKey } = setupContract()
    setLocalHeight(contractID, 10)
    const served = { body: undefined as unknown }
    serve(served)
    for (const height of ['0', '10', 10, 0]) {
      served.body = signValue(signingKey, 'settings', { height }, height)
      const result = await within(sbp('chelonia/kv/get', contractID, 'settings'), 'kv/get') as
        ChelKvGetResult
      assert.deepStrictEqual(result.data, { height })
      assert.strictEqual(result.etag, 'etag-1')
    }
  })

  it('rejects a value ahead of the local height with ChelErrorKvHeightAhead', async () => {
    const { contractID, signingKey } = setupContract()
    serve({ body: signValue(signingKey, 'settings', { x: 1 }, '5') })
    kvHeightTimings.waitMs = 60_000

    // Without waiting for the height
    const e = await within(
      sbp('chelonia/kv/get', contractID, 'settings').catch((e: unknown) => e), 'kv/get', 1000
    )
    assert.ok(isKvHeightAhead(e) && e instanceof ChelErrorInvalidMessageHeight)
    assert.deepStrictEqual(kvHeightAheadCause(e), {
      requiredHeight: 5, exact: true, localHeight: 1, etag: 'etag-1', httpStatus: 200
    })
    assert.match(e.message, /height 5.*height 1.*sync the contract and retry/)
  })

  it('reports a contract without local height as not loaded', async () => {
    const { contractID, signingKey } = setupContract()
    delete (sbp('chelonia/private/state') as ChelRootState).contracts[contractID]
    serve({ body: signValue(signingKey, 'settings', { x: 1 }, '0') })

    const e = await within(
      sbp('chelonia/kv/get', contractID, 'settings').catch((e: unknown) => e), 'kv/get'
    )
    assert.ok(isKvHeightAhead(e))
    assert.strictEqual(kvHeightAheadCause(e)?.localHeight, undefined)
    assert.strictEqual(kvHeightAheadCause(e)?.requiredHeight, 0)
    assert.match(e.message, /not loaded/)
  })

  it('rejects a malformed stamp with ChelErrorKvHeightMalformed, also on its cause', async () => {
    const { contractID, signingKey } = setupContract()
    setLocalHeight(contractID, 20)
    const served = { body: undefined as unknown }
    serve(served)
    const oldName = (e: unknown): e is Error =>
      (e as Error).name === 'ChelErrorInvalidMessageHeight'
    for (const height of NON_CANONICAL_STAMPS) {
      served.body = signValue(signingKey, 'settings', { x: 1 }, height)
      const e = await within(
        sbp('chelonia/kv/get', contractID, 'settings').catch((e: unknown) => e), 'kv/get'
      )
      assert.ok(isKvHeightMalformed(e), `stamp ${JSON.stringify(height)}`)
      assert.ok(isKvHeightMalformed(e.cause))
      assert.strictEqual(findErrorCause(e, oldName), undefined)
    }
  })

  // `JSON.parse` reads an overflowing number as ±Infinity, which JSON shows as null
  it('names a stamp that overflows to Infinity on its cause, unlike a null stamp', async () => {
    const { contractID, signingKey } = setupContract()
    setLocalHeight(contractID, 20)
    let body = ''
    stubFetch(() => new Response(body, { status: 200, headers: { etag: 'etag-1' } }))
    const causeMessage = async (literal: string, height: number | null) => {
      // The stamp is the last property, and JSON.stringify writes ±Infinity as null
      body = JSON.stringify(signValue(signingKey, 'settings', { x: 1 }, height))
        .replace(/"height":null}$/, `"height":${literal}}`)
      assert.ok(body.endsWith(`"height":${literal}}`))
      const e = await within(
        sbp('chelonia/kv/get', contractID, 'settings').catch((e: unknown) => e), 'kv/get'
      )
      assert.ok(isKvHeightMalformed(e) && isKvHeightMalformed(e.cause), `stamp ${literal}`)
      return e.cause.message
    }
    const stamp = '[chelonia] Invalid height stamp'
    assert.strictEqual(await causeMessage('1e400', Infinity), `${stamp} Infinity`)
    assert.strictEqual(await causeMessage('-1e400', -Infinity), `${stamp} -Infinity`)
    assert.strictEqual(await causeMessage('null', null), `${stamp} null`)
  })

  // Same reason as the publish path: an app should be able to branch on the
  // status without parsing it back out of the message.
  it('reports the HTTP status on `cause`', async () => {
    const { contractID } = setupContract()
    sbp('chelonia/configure', {
      connectionURL: 'https://example.test',
      fetch: async () => new Response('', { status: 503, statusText: 'Service Unavailable' })
    } as Partial<CheloniaConfig>)

    await assert.rejects(
      within(sbp('chelonia/kv/get', contractID, 'settings'), 'kv/get'),
      (e: unknown) => e instanceof ChelErrorUnexpectedHttpResponseCode &&
        (e as Error).cause === 503 &&
        (e as Error).message ===
          `[chelonia/kv] get: ${contractID}::settings: GET failed with 503: Service Unavailable`
    )
  })

  it('names the contract and key for a non-JSON body, with the SyntaxError as cause', async () => {
    const { contractID } = setupContract()
    stubFetch(() => new Response('not json', { status: 200, headers: { etag: 'etag-1' } }))

    const e = await within(
      sbp('chelonia/kv/get', contractID, 'settings').catch((e: unknown) => e), 'kv/get'
    ) as Error
    assert.deepStrictEqual([e.name, e.message, e.cause instanceof SyntaxError], [
      'ChelErrorUnexpected',
      `[chelonia/kv] get: ${contractID}::settings: GET returned a body that isn't JSON`,
      true
    ])
  })

  it('rejects with an Error abort reason, else with an AbortError, while the body downloads', async () => {
    const { contractID } = setupContract()
    let abort = () => {}
    // Like Node's `fetch`, the body errors with the signal's reason as is
    stubFetch((_method, init) => new Response(new ReadableStream({
      start (body) {
        body.enqueue(new TextEncoder().encode('{"_signedData":'))
        init!.signal!.addEventListener('abort', () => body.error(init!.signal!.reason))
        setTimeout(abort, 10)
      }
    }), { status: 200, headers: { etag: 'etag-1' } }))

    for (const [reason, value, expected] of [
      ['an Error reason', STOP, (e: unknown) => e === STOP],
      ['a string reason', 'stop', (e: unknown) => e instanceof Error && e.name === 'AbortError'],
      ['no reason', undefined, (e: unknown) => e instanceof Error && e.name === 'AbortError']
    ] as const) {
      const controller = new AbortController()
      abort = () => controller.abort(value)
      const e = await within(sbp('chelonia/kv/get', contractID, 'settings', {
        signal: controller.signal
      }).catch((e: unknown) => e), `kv/get aborted with ${reason}`, 1000)
      assert.ok(expected(e), `kv/get aborted with ${reason} rejected with ${String(e)}`)
    }
  })
})

describe('height stamps of detached messages', () => {
  beforeEach(() => {
    sbp('chelonia/_init')
  })

  afterEach(() => {
    sbp('chelonia/_init')
  })

  const parse = (contractID: string, serializedData: unknown) =>
    sbp('chelonia/parseEncryptedOrUnencryptedDetachedMessage', {
      contractID, serializedData, meta: 'settings'
    }) as ChelKvGetResult
  const isGenericHeightError = (e: unknown) =>
    (e as Error).name === 'ChelErrorInvalidMessageHeight'

  it('rejects non-canonical stamps with ChelErrorInvalidMessageHeight', () => {
    const { contractID, signingKey } = setupContract()
    setLocalHeight(contractID, 20)
    for (const height of NON_CANONICAL_STAMPS) {
      assert.throws(
        () => parse(contractID, signValue(signingKey, 'settings', { x: 1 }, height)),
        isGenericHeightError,
        `stamp ${JSON.stringify(height)}`
      )
    }
  })

  // From JavaScript callers only: JSON has no such values
  it('rejects stamps that JSON.stringify throws on with ChelErrorInvalidMessageHeight', () => {
    const { contractID, signingKey } = setupContract()
    setLocalHeight(contractID, 20)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const throwing = { toJSON () { throw new Error('toJSON') } }
    for (const height of [1n, circular, throwing]) {
      assert.throws(
        () => parse(contractID, signValue(signingKey, 'settings', { x: 1 }, height)),
        isGenericHeightError,
        `stamp ${typeof height}`
      )
    }
  })

  it('names the stamp in its message, also one that JSON would show as another value', () => {
    const { contractID, signingKey } = setupContract()
    setLocalHeight(contractID, 20)
    const signed = signValue(signingKey, 'settings', { x: 1 }, 0)
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const shown: Array<[unknown, string]> = [
      [null, 'null'], [undefined, 'undefined'], ['abc', '"abc"'], [-1, '-1'], [1.5, '1.5'],
      [NaN, 'NaN'], [Infinity, 'Infinity'], [-Infinity, '-Infinity'], [10n, '10n'],
      [-1n, '-1n'], [Symbol('s'), 'Symbol(s)'],
      // Values that JSON can't show, whatever their toString gives
      [circular, 'object'], [[1n], 'object'], [{ toJSON () {}, toString: () => '5' }, 'object'],
      [Object.assign(() => 1, { toString: () => '5' }), 'function']
    ]
    for (const [height, text] of shown) {
      assert.throws(() => parse(contractID, { ...signed, height }), {
        name: 'ChelErrorInvalidMessageHeight', message: `[chelonia] Invalid height stamp ${text}`
      }, `stamp ${String(height)}`)
    }
  })

  it("doesn't let a revoked key into its key window with a non-canonical stamp", () => {
    const { contractID } = setupContract()
    const revokedKey = keygen(EDWARDS25519SHA512BATCH)
    const revokedKeyId = keyId(revokedKey)
    const rootState = sbp('chelonia/private/state') as Record<string, ChelContractState>
    rootState[contractID]._vm.authorizedKeys[revokedKeyId] = {
      id: revokedKeyId,
      name: 'revoked',
      purpose: ['sig'],
      ringLevel: 0,
      permissions: '*',
      data: serializeKey(revokedKey, false),
      _notBeforeHeight: 0,
      _notAfterHeight: 1
    }
    setLocalHeight(contractID, 10)

    // The server reads '1e1' as height 10; `parseInt` would read 1, inside the window
    assert.throws(
      () => parse(contractID, signValue(revokedKey, 'settings', { x: 1 }, '1e1')),
      isGenericHeightError
    )
    const atTen = parse(contractID, signValue(revokedKey, 'settings', { x: 1 }, '10'))
    assert.throws(() => atTen.data, ChelErrorSignatureKeyUnauthorized)
    const atOne = parse(contractID, signValue(revokedKey, 'settings', { x: 1 }, '1'))
    assert.deepStrictEqual(atOne.data, { x: 1 })
  })
})
