// `chelonia/pubsub/setIdentity`: each SUB to the user's identity contract
// carries a shelter authorization for it, so that the server knows whose
// messages (SERVER_MESSAGE) to send on this connection. The server checks it
// with `verifyShelterAuthorizationHeader`, like these tests.
//
// The relay and the pubsub server are the fakes from `./pubsub/test-harness.ts`,
// with real `SPMessage` chains (`skipActionProcessing`: no contract code).
import sbp from '@sbp/sbp'
import * as assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, describe, it } from 'node:test'

import './chelonia.js'
import './internals.js'
import { REQUEST_TYPE } from './pubsub/index.js'
import type { PubSubClient } from './pubsub/index.js'
import {
  captureConsole, connectChelonia, createFakePubsubServer, createFakeRelay, createTestContract,
  isOpen, retainedContract, storeSecretKeys, subscribed, waitFor
} from './pubsub/test-harness.js'
import { verifyShelterAuthorizationHeader } from './utils.js'

const server = createFakePubsubServer()
const relay = createFakeRelay()
let logs: ReturnType<typeof captureConsole>
let pubsub: PubSubClient

before(() => {
  server.install()
  logs = captureConsole()
})

beforeEach(async () => {
  sbp('chelonia/_init')
  pubsub = await connectChelonia(relay, { skipActionProcessing: true, pubsubReconcileInterval: 0 })
})

afterEach(() => {
  // Destroy the client first, so that it doesn't reconnect
  pubsub?.destroy()
  server.reset()
  relay.reset()
})

after(() => {
  sbp('chelonia/private/stopClockSync')
  logs.restore()
  server.uninstall()
})

// Where the frames sent from now on start
const mark = () => server.frames.length

// The `authorization` of each SUB to `contractID` sent since `from`
const authorizations = (contractID: string, from = 0) => server.frames.slice(from)
  .filter(({ msg }) => msg.type === REQUEST_TYPE.SUB && msg.channelID === contractID)
  .map(({ msg }) => msg.authorization)

// Drops the connection and waits until the new one has subscribed again
async function reconnect (contractIDs: string[]) {
  server.killClients()
  assert.ok(await waitFor(isOpen(pubsub)), 'not reconnected')
  assert.ok(await waitFor(subscribed(pubsub, contractIDs)), 'not subscribed again')
}

describe('chelonia/pubsub/setIdentity', () => {
  it('sends the SUB to the identity again with an authorization, then every SUB has one', async () => {
    const identity = await retainedContract(relay, pubsub)
    const other = await retainedContract(relay, pubsub)
    assert.deepEqual(authorizations(identity.contractID), [undefined])

    let from = mark()
    sbp('chelonia/pubsub/setIdentity', identity.contractID)
    const [first, ...rest] = authorizations(identity.contractID, from)
    assert.deepEqual(rest, [])
    assert.equal(verifyShelterAuthorizationHeader(first as string), identity.contractID)

    from = mark()
    await reconnect([identity.contractID, other.contractID])
    const [again] = authorizations(identity.contractID, from)
    assert.equal(verifyShelterAuthorizationHeader(again as string), identity.contractID)
    // A new one each time, since the server only accepts a recent one
    assert.notEqual(again, first)
    assert.deepEqual(authorizations(other.contractID), [undefined, undefined])
  })

  it('carries over to a new pubsub client', async () => {
    const identity = await retainedContract(relay, pubsub)
    sbp('chelonia/pubsub/setIdentity', identity.contractID)
    const from = mark()
    pubsub = sbp('chelonia/connect')
    assert.ok(await waitFor(subscribed(pubsub, [identity.contractID])), 'not subscribed')
    const [authorization] = authorizations(identity.contractID, from)
    assert.equal(verifyShelterAuthorizationHeader(authorization as string), identity.contractID)
  })

  it('stops with null', async () => {
    const identity = await retainedContract(relay, pubsub)
    sbp('chelonia/pubsub/setIdentity', identity.contractID)
    sbp('chelonia/pubsub/setIdentity', null)
    const from = mark()
    await reconnect([identity.contractID])
    assert.deepEqual(authorizations(identity.contractID, from), [undefined])
  })

  it('stops with chelonia/reset, e.g. when logging out', async () => {
    const identity = await retainedContract(relay, pubsub)
    sbp('chelonia/pubsub/setIdentity', identity.contractID)
    await sbp('chelonia/reset')
    // The same user logs in again, before the app sets the identity again
    const from = mark()
    storeSecretKeys(identity)
    await sbp('chelonia/contract/retain', identity.contractID)
    assert.ok(await waitFor(subscribed(pubsub, [identity.contractID])), 'not subscribed')
    assert.deepEqual(authorizations(identity.contractID, from), [undefined])
  })

  it('set before the contract is retained, its first SUB has one', async () => {
    // Like logging in: Chelonia subscribes after the first sync, which brings
    // the keys
    const identity = createTestContract()
    assert.equal(relay.append(identity.first), 200)
    sbp('chelonia/pubsub/setIdentity', identity.contractID)
    storeSecretKeys(identity)
    await sbp('chelonia/contract/retain', identity.contractID)
    assert.ok(await waitFor(subscribed(pubsub, [identity.contractID])), 'not subscribed')
    const [authorization, ...rest] = authorizations(identity.contractID)
    assert.deepEqual(rest, [])
    assert.equal(verifyShelterAuthorizationHeader(authorization as string), identity.contractID)
  })

  it('without the secret #sak, the SUB still goes, without one, and says why', async () => {
    const identity = createTestContract()
    assert.equal(relay.append(identity.first), 200)
    sbp('chelonia/pubsub/setIdentity', identity.contractID)
    const warnings = logs.fromNow()
    await sbp('chelonia/contract/retain', identity.contractID)
    assert.ok(await waitFor(subscribed(pubsub, [identity.contractID])), 'not subscribed')
    assert.deepEqual(authorizations(identity.contractID), [undefined])
    assert.equal(warnings.grep(/without an authorization: .*Missing secret #sak/).length, 1)
  })
})
