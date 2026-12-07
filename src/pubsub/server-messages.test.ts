// The server's own messages to a user (SERVER_MESSAGE), and the authorization
// a SUB can carry so that the server knows which contract is the user's
// identity (`subAuthorization`, `resub()`), against the in-process fake server
// from `./test-harness.ts`.
import sbp from '@sbp/sbp'
import * as assert from 'node:assert/strict'
import { after, afterEach, before, describe, it } from 'node:test'
import {
  isServerMessage, NOTIFICATION_TYPE, PUBSUB_ERROR, PUBSUB_SERVER_MESSAGE,
  PUBSUB_SUBSCRIPTION_SUCCEEDED, REQUEST_TYPE, SERVER_MESSAGE_CODE
} from './index.js'
import type { PubSubClient } from './index.js'
import {
  captureConsole, createFakePubsubServer, createTestClients, isOpen, sleep, subscribed, waitFor
} from './test-harness.js'

const server = createFakePubsubServer()
const { setup, destroyAll } = createTestClients()
let logs: ReturnType<typeof captureConsole>
const messages: unknown[] = []
const errors: unknown[] = []
const subscriptions: string[] = []
sbp('okTurtles.events/on', PUBSUB_SERVER_MESSAGE, (client: PubSubClient, message: unknown) => {
  messages.push({ client, message })
})
sbp('okTurtles.events/on', PUBSUB_ERROR, (_client: PubSubClient, error: unknown) => {
  errors.push(error)
})
sbp('okTurtles.events/on', PUBSUB_SUBSCRIPTION_SUCCEEDED, (
  _client: PubSubClient, { channelID }: { channelID: string }
) => {
  subscriptions.push(channelID)
})

before(() => {
  server.install()
  logs = captureConsole()
})

afterEach(() => {
  destroyAll()
  server.reset()
  messages.length = 0
  errors.length = 0
  subscriptions.length = 0
})

after(() => {
  logs.restore()
  server.uninstall()
})

const serverMessage = (data: unknown) => ({ type: NOTIFICATION_TYPE.SERVER_MESSAGE, data })

// Where the frames sent from now on start, for `authorizations()`. Counted
// rather than timed: a frame sent in the same millisecond would count too.
const mark = () => server.frames.length

// The `authorization` of each SUB to `channelID` sent since `from`
const authorizations = (channelID: string, from = 0) => server.frames.slice(from)
  .filter(({ msg }) => msg.type === REQUEST_TYPE.SUB && msg.channelID === channelID)
  .map(({ msg }) => msg.authorization)

// A client that sends `auth-<n>` with each SUB to `identity.channelID`, once
// that is set, like Chelonia once the app has called
// `chelonia/pubsub/setIdentity`
function setupWithIdentity (options = {}) {
  const identity: { channelID?: string } = {}
  let count = 0
  const { client } = setup({
    subAuthorization: (channelID) => {
      return channelID === identity.channelID ? `auth-${++count}` : undefined
    },
    ...options
  })
  return { client, identity }
}

describe('server messages', () => {
  it('are emitted for apps to show, with a code or with the admin\'s text', async () => {
    const { client } = setup()
    assert.ok(await waitFor(isOpen(client)))
    server.broadcast(serverMessage({ code: SERVER_MESSAGE_CODE.RUNNING_OUT_OF_CREDITS }))
    server.broadcast(serverMessage({ text: 'Down for maintenance on Saturday' }))
    assert.ok(await waitFor(() => messages.length === 2))
    assert.deepEqual(messages, [
      { client, message: { code: 1000 } },
      { client, message: { text: 'Down for maintenance on Saturday' } }
    ])
    assert.deepEqual(errors, [])
  })

  it('ignores malformed ones, and the connection stays', async () => {
    const { client } = setup()
    assert.ok(await waitFor(isOpen(client)))
    const socket = client.socket
    const malformed = [null, 'text', [], {}, { code: '1000' }, { code: 1.5 }, { text: 1 }]
    const warnings = logs.fromNow()
    for (const data of malformed) server.broadcast(serverMessage(data))
    assert.ok(await waitFor(
      () => warnings.grep(/Ignoring a malformed server message/).length === malformed.length
    ))
    assert.deepEqual(messages, [])
    assert.deepEqual(errors, [])
    assert.equal(client.socket, socket)
    assert.equal(socket?.readyState, WebSocket.OPEN)
  })

  it('isServerMessage() checks one that came another way, e.g. over web push', () => {
    assert.ok(isServerMessage({ code: 1000 }))
    assert.ok(isServerMessage({ text: 'Hello' }))
    for (const data of [undefined, null, 1000, 'Hello', {}, { code: '1000' }, { text: null }]) {
      assert.ok(!isServerMessage(data), JSON.stringify(data))
    }
  })
})

describe('subAuthorization', () => {
  it('goes with each SUB to its channel only, built again each time', async () => {
    const since = mark()
    const { client, identity } = setupWithIdentity({ opRetryInterval: 20 })
    identity.channelID = 'identity'
    // The first SUB to the identity goes unanswered, so it is sent again
    let ignored = false
    server.onRequest = (_conn, msg) => {
      if (msg.type !== REQUEST_TYPE.SUB || msg.channelID !== 'identity' || ignored) return
      ignored = true
      return 'ignore'
    }
    client.sub('identity')
    client.sub('other')
    assert.ok(await waitFor(subscribed(client, ['identity', 'other'])))
    assert.deepEqual(authorizations('identity', since), ['auth-1', 'auth-2'])
    assert.deepEqual(authorizations('other', since), [undefined])

    client.setKvFilter('identity', ['key'])
    assert.ok(await waitFor(() => server.framesOf(REQUEST_TYPE.KV_FILTER, 'identity').length))
    assert.equal(server.framesOf(REQUEST_TYPE.KV_FILTER, 'identity')[0].msg.authorization, undefined)

    // And on the next connection
    const reconnection = mark()
    server.killClients()
    assert.ok(await waitFor(() => authorizations('identity', reconnection).length))
    assert.deepEqual(authorizations('identity', reconnection), ['auth-3'])
    assert.deepEqual(authorizations('other', reconnection), [undefined])
  })

  it('a failing one doesn\'t hold up the SUB', async () => {
    const since = mark()
    const warnings = logs.fromNow()
    const { client } = setup({
      subAuthorization: () => { throw new Error('Missing #sak') }
    })
    client.sub('identity')
    assert.ok(await waitFor(subscribed(client, ['identity'])))
    assert.deepEqual(authorizations('identity', since), [undefined])
    assert.equal(
      warnings.grep(/Subscribing to identity without an authorization: .*Missing #sak/).length, 1
    )
  })
})

describe('resub()', () => {
  it('sends a subscribed channel\'s SUB once more, now with its authorization', async () => {
    const { client, identity } = setupWithIdentity()
    client.sub('identity')
    assert.ok(await waitFor(subscribed(client, ['identity'])))
    const since = mark()
    identity.channelID = 'identity'
    client.resub('identity')
    assert.deepEqual(authorizations('identity', since), ['auth-1'])
    // The server answers it like any SUB, and nothing else happens
    await sleep(50)
    assert.ok(client.subscriptionSet.has('identity'))
    assert.deepEqual(subscriptions, ['identity'])
    assert.equal(client.pendingOperations.tHas(REQUEST_TYPE.SUB, 'identity'), false)
  })

  it('sends one too while the first SUB awaits its answer', async () => {
    const { client, identity } = setupWithIdentity()
    assert.ok(await waitFor(isOpen(client)))
    server.slow(50)
    client.sub('identity')
    identity.channelID = 'identity'
    client.resub('identity')
    assert.deepEqual(authorizations('identity'), [undefined, 'auth-1'])
    assert.ok(await waitFor(subscribed(client, ['identity'])))
    await sleep(100)
    assert.deepEqual(subscriptions, ['identity'])
  })

  it('sends nothing for a channel that isn\'t subscribed or is being left', async () => {
    const { client, identity } = setupWithIdentity()
    identity.channelID = 'identity'
    assert.ok(await waitFor(isOpen(client)))
    const since = mark()
    client.resub('identity')

    client.sub('left')
    assert.ok(await waitFor(subscribed(client, ['left'])))
    // Its UNSUB stays unanswered
    server.onRequest = (_conn, msg) => msg.type === REQUEST_TYPE.UNSUB ? 'ignore' : undefined
    client.unsub('left')
    identity.channelID = 'left'
    client.resub('left')
    await sleep(20)
    assert.deepEqual(authorizations('identity', since), [])
    assert.deepEqual(authorizations('left', since), [undefined])
    assert.equal(client.subscriptionSet.has('identity'), false)
  })

  it('sends nothing without a connection; the next one\'s SUB has it', async () => {
    const { client, identity } = setupWithIdentity()
    client.sub('identity')
    assert.ok(await waitFor(subscribed(client, ['identity'])))
    server.stallNewConnections()
    server.killClients()
    const since = mark()
    identity.channelID = 'identity'
    client.resub('identity')
    assert.deepEqual(authorizations('identity', since), [])
    server.pass()
    assert.ok(await waitFor(isOpen(client)))
    assert.ok(await waitFor(subscribed(client, ['identity'])))
    assert.deepEqual(authorizations('identity', since), ['auth-1'])
  })
})
