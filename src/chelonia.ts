import '@sbp/okturtles.eventqueue'
import '@sbp/okturtles.events'
import sbp from '@sbp/sbp'
import {
  cloneDeep,
  difference,
  has,
  intersection,
  merge,
  randomHexString,
  randomIntFromRange
} from 'turtledash'
import { createCID, maybeParseCID, multicodes, parseCID } from './functions.js'
import { Buffer } from 'buffer'
import {
  NOTIFICATION_TYPE, PUBSUB_RECONNECTION_SUCCEEDED, REQUEST_TYPE, createClient,
  oldestPendingSubSince
} from './pubsub/index.js'
import { clearReingestTrackerAll } from './reingestTracker.js'
import { timerDelay, unrefTimer } from './timer-utils.js'
import type {
  ProtoSPOpKeyRequestInnerV2,
  SPKey,
  SPKeyPurpose,
  SPOpActionUnencrypted,
  SPOpContract,
  SPOpKeyAdd,
  SPOpKeyDel,
  SPOpKeyRequestSeen,
  SPOpKeyShare,
  SPOpKeyUpdate,
  SPOpValue
} from './SPMessage.js'
import type { Key } from '@chelonia/crypto'
import {
  EDWARDS25519SHA512BATCH,
  deserializeKey,
  keyId,
  keygen,
  serializeKey
} from '@chelonia/crypto'
import {
  ChelErrorInvalidMessageHeight,
  ChelErrorKvHeightMalformed,
  ChelErrorKvUpdateInvalid,
  ChelErrorResourceGone,
  ChelErrorUnexpected,
  ChelErrorUnexpectedHttpResponseCode,
  ChelErrorUnrecoverable
} from './errors.js'
import { kvMaxAttemptsError, type KvMaxAttemptsReason } from './internal-errors.js'
import { CHELONIA_RESET, CONTRACTS_MODIFIED, CONTRACT_REGISTERED } from './events.js'
import { SPMessage } from './SPMessage.js'
import type { Secret } from './Secret.js'
import './chelonia-utils.js'
import { DEFAULT_SNAPSHOT_INTERVAL, defaultJournalConfig } from './journal.js'
import type { EncryptedData } from './encryptedData.js'
import {
  encryptedOutgoingData,
  encryptedOutgoingDataWithRawKey,
  isEncryptedData,
  maybeEncryptedIncomingData,
  unwrapMaybeEncryptedData
} from './encryptedData.js'
import './files.js'
import {
  clearReprocessDebounceAll, reconcilePubsub, syncIfBehind, type PublishOptions
} from './internals.js'
import './kv.js'
import { assertIntegerOption } from './kv-checks.js'
import {
  heightAheadError,
  localHeight,
  MAX_STALE_STAMP_RETRIES,
  readHeightStamp,
  sessionSignal,
  waitForHeight,
  waitForHeightAfterSync,
  waitForSyncEnd,
  WEBSOCKET_OPEN
} from './kv-height.js'
import { initKvRuntime, resetKvRuntime } from './kv-runtime.js'
import {
  isSignedData,
  type RawSignedData,
  signedIncomingData,
  signedOutgoingData,
  signedOutgoingDataWithRawKey
} from './signedData.js'
import './time-sync.js'
import {
  abortableDelay,
  abortReason,
  buildShelterAuthorizationHeader,
  checkCanBeGarbageCollected,
  clearObject,
  collectEventStream,
  eventsAfter,
  findForeignKeysByContractID,
  findKeyIdByName,
  findRevokedKeyIdsByName,
  findSuitableSecretKeyId,
  getContractIDfromKeyId,
  handleFetchResult,
  httpErrorMessage,
  queueEventOrReject,
  raceAbort,
  reactiveClearObject
} from './utils.js'
import {
  ChelContractKey,
  ChelContractProcessMessageObject,
  ChelContractSideeffectMutationObject,
  ChelContractState,
  ChelKvOnConflictCallback,
  ChelPubSubStatus,
  ChelRootState,
  CheloniaConfig,
  CheloniaContext,
  CheloniaContractCtx,
  JSONType,
  JournalConfig,
  KvConflictCause,
  KvConflictServerValue,
  ParsedEncryptedOrUnencryptedMessage,
  ChelKvGetResult
} from './types.js'
import type { Options as PubSubOptions, PubSubClient } from './pubsub/index.js'

// TODO: define ChelContractType for /defineContract

export type { PublishOptions }

export type ChelRegParams = {
  contractName: string;
  server?: string; // TODO: implement!
  data: object;
  signingKeyId: string;
  actionSigningKeyId: string;
  actionEncryptionKeyId?: string | null | undefined;
  keys: (SPKey | EncryptedData<SPKey>)[];
  namespaceRegistration?: string | null | undefined;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    postpublishContract?: (msg: SPMessage) => void;
    preSendCheck?: (msg: SPMessage, state: ChelContractState) => void;
    beforeRequest?: (msg1: SPMessage, msg2: SPMessage) => Promise<void> | void;
    prepublish?: (msg: SPMessage) => Promise<void> | void;
    postpublish?: (msg: SPMessage) => Promise<void> | void;
    onprocessed?: (msg: SPMessage) => Promise<void> | void;
  };
  publishOptions?: PublishOptions;
};

export type ChelActionParams = {
  action: string;
  server?: string; // TODO: implement!
  contractID: string;
  data: object;
  signingKeyId: string;
  innerSigningKeyId: string | null;
  encryptionKeyId?: string | null | undefined;
  encryptionKey?: Key | null | undefined;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void> | void;
    postpublish?: (msg: SPMessage) => Promise<void> | void;
  };
  publishOptions?: PublishOptions;
  atomic?: boolean;
};

export type ChelKeyAddParams = {
  contractName: string;
  contractID: string;
  data: SPOpKeyAdd;
  signingKeyId: string;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void> | void;
    postpublish?: (msg: SPMessage) => Promise<void> | void;
  };
  publishOptions?: PublishOptions;
  atomic: boolean;
  // Usually `keyAdd` will ignore calls for keys that already exist in the
  // contract, for convenience. In some cases, e.g., when using OP_KEY_DEL
  // and OP_KEY_ADD inside of OP_ATOMIC, we might want to skip this check.
  skipExistingKeyCheck?: boolean;
};

export type ChelKeyDelParams = {
  contractName: string;
  contractID: string;
  data: SPOpKeyDel;
  signingKeyId: string;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void>;
    postpublish?: (msg: SPMessage) => Promise<void>;
  };
  publishOptions?: PublishOptions;
  atomic: boolean;
};

export type ChelKeyUpdateParams = {
  contractName: string;
  contractID: string;
  data: SPOpKeyUpdate;
  signingKeyId: string;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void>;
    postpublish?: (msg: SPMessage) => Promise<void>;
  };
  publishOptions?: PublishOptions;
  atomic: boolean;
};

export type ChelKeyShareParams = {
  originatingContractID?: string;
  originatingContractName?: string;
  contractID: string;
  contractName: string;
  data: SPOpKeyShare;
  signingKeyId?: string;
  signingKey?: Key;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void>;
    postpublish?: (msg: SPMessage) => Promise<void>;
  };
  publishOptions?: PublishOptions;
  atomic: boolean;
};

export type ChelKeyRequestParams = {
  originatingContractID: string;
  originatingContractName: string;
  contractName: string;
  contractID: string;
  signingKeyId: string;
  innerSigningKeyId: string;
  encryptionKeyId: string;
  innerEncryptionKeyId: string;
  encryptKeyRequestMetadata?: boolean;
  permissions?: '*' | string[];
  allowedActions?: '*' | string[];
  // Arbitrary data the requester can use as reference (e.g., the hash
  // of the user-initiated action that triggered this key request)
  reference?: string;
  // Contract-defined string describing which keys are being requested
  // The special value '*' (default) means that all 'shareable' keys will be
  // shared. Otherwise, this value is passed on to a contract-defined handler
  // for processing. For example, this string could be something like 'missing'
  // or it could be a comma-separated list of key names to share.
  request?: string;
  // Use an existing #krrk key instead of creating a new one
  keyRequestResponseId?: string;
  // Mark request as not consuming invites (this will be enforced by the responder)
  skipInviteAccounting?: boolean;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void>;
    postpublish?: (msg: SPMessage) => Promise<void>;
  };
  publishOptions?: PublishOptions;
  atomic: boolean;
};

export type ChelKeyRequestResponseParams = {
  contractName: string;
  contractID: string;
  data: SPOpKeyRequestSeen;
  signingKeyId: string;
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void>;
    postpublish?: (msg: SPMessage) => Promise<void>;
  };
  publishOptions?: PublishOptions;
  atomic: boolean;
};

export type ChelAtomicParams = {
  originatingContractID: string;
  originatingContractName: string;
  contractName: string;
  contractID: string;
  signingKeyId: string;
  data: [sel: string, data: ChelActionParams | ChelKeyRequestParams | ChelKeyShareParams][];
  hooks?: {
    prepublishContract?: (msg: SPMessage) => void;
    prepublish?: (msg: SPMessage) => Promise<void>;
    postpublish?: (msg: SPMessage) => Promise<void>;
  };
  publishOptions?: PublishOptions;
};

export { SPMessage }

type ClassifiedKvValue<T> =
  | { status: 'present'; parsed: ParsedEncryptedOrUnencryptedMessage<T> }
  | { status: 'ahead'; requiredHeight: number }
  | { status: 'malformed'; error: Error }

type KvServerValue = (ClassifiedKvValue<JSONType> | { status: 'absent' }) & {
  etag: string | null;
  httpStatus: number;
}

export const ACTION_REGEX: RegExp = /^((([\w.]+)\/([^/]+))(?:\/(?:([^/]+)\/)?)?)\w*/
// ACTION_REGEX.exec('gi.contracts/group/payment/process')
// 0 => 'gi.contracts/group/payment/process'
// 1 => 'gi.contracts/group/payment/'
// 2 => 'gi.contracts/group'
// 3 => 'gi.contracts'
// 4 => 'group'
// 5 => 'payment'

export default sbp('sbp/selectors/register', {
  // https://www.wordnik.com/words/chelonia
  // https://gitlab.okturtles.org/okturtles/group-income/-/wikis/E2E-Protocol/Framework.md#alt-names
  'chelonia/_init': function (this: CheloniaContext) {
    this.config = {
      // TODO: handle connecting to multiple servers for federation
      get connectionURL () {
        throw new Error('Invalid use of connectionURL before initialization')
      },
      // override!
      set connectionURL (value: string) {
        Object.defineProperty(this, 'connectionURL', { value, writable: true })
      },
      stateSelector: 'chelonia/private/state', // override to integrate with, for example, vuex
      contracts: {
        defaults: {
          modules: {}, // '<module name>' => resolved module import
          exposedGlobals: {},
          allowedDomains: [],
          allowedSelectors: [],
          preferSlim: false
        },
        overrides: {}, // override default values per-contract
        manifests: {} // override! contract names => manifest hashes
      },
      whitelisted: (action: string): boolean => !!this.whitelistedActions[action],
      reactiveSet: (obj, key, value) => {
        obj[key] = value
        return value
      }, // example: set to Vue.set
      fetch: (...args) => fetch(...args),
      reactiveDel: (obj, key) => {
        delete obj[key]
      },
      // acceptAllMessages disables checking whether we are expecting a message
      // or not for processing
      acceptAllMessages: false,
      skipActionProcessing: false,
      skipDecryptionAttempts: false,
      skipSideEffects: false,
      // Strict processing will treat all processing errors as unrecoverable
      // This is useful, e.g., in the server, to prevent invalid messages from
      // being added to the database
      strictProcessing: false,
      // Strict ordering will throw on past events with ChelErrorAlreadyProcessed
      // Similarly, future events will not be reingested and will throw
      // with ChelErrorDBBadPreviousHEAD
      strictOrdering: false,
      // Chelonia will store some information (e.g., date it was received) about
      // messages. This is primarily useful in the server, and not so useful for
      // clients, especially for lightweight clients that don't store messages.
      saveMessageMetadata: false,
      connectionOptions: {
        maxRetries: Infinity, // See https://github.com/okTurtles/group-income/issues/1183
        // Retry a timed-out attempt sooner (its time counts against the delay)
        reconnectOnTimeout: true
      },
      // Check that the pubsub client hasn't lost any of our subscriptions
      // every minute (and after every reconnection)
      pubsubReconcileInterval: 60000,
      // Sync a contract if an event published to it hasn't come back over
      // pubsub after 5 seconds
      publishReceiptTimeout: 5000,
      // Abort the requests that still hold up `chelonia/reset` after 30 seconds
      resetDrainTimeout: 30000,
      hooks: {
        preHandleEvent: null, // async (message: SPMessage) => {}
        postHandleEvent: null, // async (message: SPMessage) => {}
        processError: null, // (e: Error, message: SPMessage, meta: object) => {}
        sideEffectError: null, // (e: Error, message: SPMessage) => {}
        handleEventError: null, // (e: Error, message: SPMessage) => {}
        syncContractError: null, // (e: Error, contractID: string) => {}
        pubsubError: null // (e: Error, client: PubSubClient) => {}
      },
      // Per-contract journal of state changes. See `src/journal.ts`.
      // Opt-in by default: enabling it imposes per-event CPU (deep clones
      // + diff) and persisted-state cost (up to ~2X entries plus full
      // snapshots) on every active contract. Consumers turn it on via
      // `chelonia/configure`. See `defaultJournalConfig` for why the block
      // is deliberately partial (function fields must survive `merge()`;
      // `markRedactedChanges` is derived, not stored).
      journal: defaultJournalConfig(),
      unwrapMaybeEncryptedData
    }
    // Used in publishEvent to cancel sending events after reset (logout)
    this._instance = Object.create(null)
    this.abortController = new AbortController()
    // A reset still in its waits after its abort counts across this call
    this.resetsAfterAbort ??= 0
    this.state = {
      contracts: {}, // contractIDs => { type, HEAD } (contracts we've subscribed to)
      pending: [] // prevents processing unexpected data from a malicious server
    }
    this.manifestToContract = {}
    this.whitelistedActions = {}
    this.currentSyncs = Object.create(null)
    this.postSyncOperations = Object.create(null)
    this.sideEffectStacks = Object.create(null) // [contractID]: Array<unknown>
    this.sideEffectStack = (contractID: string) => {
      let stack = this.sideEffectStacks[contractID]
      if (!stack) {
        this.sideEffectStacks[contractID] = stack = []
      }
      return stack
    }
    // setPostSyncOp defines operations to be run after all recent events have
    // been processed. This is useful, for example, when responding to
    // OP_KEY_REQUEST, as we want to send an OP_KEY_SHARE only to yet-unanswered
    // requests, which is information in the future (from the point of view of
    // the event handler).
    // We could directly enqueue the operations, but by using a map we avoid
    // enqueueing more operations than necessary
    // The operations defined here will be executed:
    //   (1) After a call to /sync or /syncContract; or
    //   (2) After an event has been handled, if it was received on a web socket
    this.setPostSyncOp = (contractID: string, key: string, op: Parameters<typeof sbp>) => {
      this.postSyncOperations[contractID] =
        this.postSyncOperations[contractID] || Object.create(null)
      this.postSyncOperations[contractID][key] = op
    }
    const secretKeyGetter = (o: Record<string, Key>, p: string) => {
      if (has(o, p)) return o[p]
      const rootState = sbp(this.config.stateSelector)
      if (rootState?.secretKeys && has(rootState.secretKeys, p)) {
        const key = deserializeKey(rootState.secretKeys[p])
        o[p] = key
        return key
      }
    }
    const secretKeyList = (o: Record<string, Key>) => {
      const rootState = sbp(this.config.stateSelector)
      const stateKeys = Object.keys(rootState?.secretKeys || {})
      return Array.from(new Set([...Object.keys(o), ...stateKeys]))
    }
    this.transientSecretKeys = new Proxy(Object.create(null), {
      get: secretKeyGetter,
      ownKeys: secretKeyList
    })
    this.ephemeralReferenceCount = Object.create(null)
    this.contractTypesBeforeResync = Object.create(null)
    // subscriptionSet includes all the contracts in state.contracts for which
    // we can process events (contracts for which we have called /sync)
    // The reason we can't use, e.g., Object.keys(state.contracts), is that
    // when resetting the state (calling /reset, e.g., after logging out) we may
    // still receive events for old contracts that belong to the old session.
    // Those events must be ignored or discarded until the new session is set up
    // (i.e., login has finished running) because we don't necessarily have
    // all the information needed to process events in those contracts, such as
    // secret keys.
    // A concrete example is:
    //   1. user1 logs in to the group and rotates the group keys, then logs out
    //   2. user2 logs in to the group.
    //   3. If an event came over the web socket for the group, we must not
    //      process it before we've processed the OP_KEY_SHARE containing the
    //      new keys, or else we'll build an incorrect state.
    // The example above is simplified, but this is even more of an issue
    // when there is a third contract (for example, a group chatroom) using
    // those rotated keys as foreign keys.
    this.subscriptionSet = new Set()
    this.identityContractID = undefined
    // KV slot registry — see KV-REVAMPED.md §11.2.
    initKvRuntime(this)
    // pending includes contracts that are scheduled for syncing or in the
    // process of syncing for the first time. After sync completes for the
    // first time, they are removed from pending and added to subscriptionSet
    this.pending = []
    const rootState = sbp(this.config.stateSelector)
    rootState.secretKeys = rootState.secretKeys || Object.create(null)
    // Initialise the KV mirror lazily (see docs/kv.md, "The local
    // mirror" / "Lazy initialization"). Created as a null-prototype
    // plain object so reactive frameworks (Vue) can observe additions
    // via `config.reactiveSet`.
    if (!rootState._kv) {
      this.config.reactiveSet(rootState, '_kv', Object.create(null))
    }
  },
  'chelonia/config': function (this: CheloniaContext) {
    const out = {
      ...cloneDeep(this.config),
      fetch: this.config.fetch,
      reactiveSet: this.config.reactiveSet,
      reactiveDel: this.config.reactiveDel,
      // `cloneDeep` turns `Infinity` (e.g., `maxRetries`) into `null`
      connectionOptions: { ...this.config.connectionOptions }
    } as ReturnType<typeof cloneDeep> & { journal?: CheloniaConfig['journal'] }
    // `cloneDeep` also drops functions, and `chelonia/configure` would put
    // these function-less copies in place of the live objects
    if (out.contracts?.defaults) {
      out.contracts.defaults.modules = this.config.contracts.defaults.modules
      out.contracts.defaults.exposedGlobals = this.config.contracts.defaults.exposedGlobals
    }
    // `cloneDeep` strips function values (same pitfall handled below by
    // `chelonia/configure`). Re-attach the journal's function fields so
    // the returned snapshot is a faithful copy of the live config and
    // round-trips correctly through `chelonia/configure`.
    if (this.config.journal) {
      out.journal = {
        ...out.journal,
        // Deep-copy each redaction entry: `.slice()` alone shares the
        // `{ path, redact }` objects with the live config, so a caller
        // could mutate the live redaction path via the returned snapshot.
        // The `redact` function is intentionally shared by reference
        // (functions can't be cloned).
        redactions: this.config.journal.redactions?.map(r => ({
          path: r.path,
          redact: r.redact
        })),
        diff: this.config.journal.diff,
        applyPatch: this.config.journal.applyPatch
      }
    }
    return out
  },
  'chelonia/configure': async function (this: CheloniaContext, config: CheloniaConfig) {
    // Pull the journal override aside before `merge`: `merge` deep-clones
    // via JSON.stringify (so function fields like `redact` callbacks and
    // optional `diff`/`applyPatch` overrides disappear) and deep-merges
    // arrays (so callers cannot clear `contractIDs` / `redactions` by
    // passing an empty array). Handling the journal field-by-field below
    // keeps `merge`'s behaviour for every other key while giving the
    // journal config the by-reference semantics it needs.
    // Strip the journal field rather than letting `merge` see it:
    // turtledash's `merge` enumerates own keys (including own keys whose
    // value is `undefined`!) and would either overwrite the live
    // `this.config.journal` with the literal value (e.g. `null` or
    // `undefined`) or deep-merge arrays in ways that can't clear
    // `contractIDs` / `redactions`. We handle the journal ourselves
    // below so `merge`'s behaviour is preserved for every other key
    // while the journal config gets the reset/by-reference semantics it
    // needs. We also key off `'journal' in config` rather than
    // `journal !== undefined` so that an explicit `{ journal: undefined }`
    // (commonly produced by spreads / conditional builders) is treated
    // the same as omission — "leave alone" — rather than silently
    // wiping the live block by letting `merge` plant `undefined` over
    // it.
    const hasJournalKey = config !== null &&
      typeof config === 'object' &&
      Object.prototype.hasOwnProperty.call(config, 'journal')
    const journalOverride = hasJournalKey ? config.journal : undefined
    let configForMerge = config
    if (hasJournalKey) {
      configForMerge = { ...config }
      delete (configForMerge as { journal?: unknown }).journal
    }
    merge(this.config, configForMerge)
    // merge will strip the hooks off of config.hooks when merging from the root of the object
    // because they are functions and cloneDeep doesn't clone functions
    Object.assign(this.config.hooks, config.hooks || {})
    // ...and turns `Infinity` into `null`: `maxRetries: Infinity` would then
    // stop reconnecting after one failed attempt. Like `merge`, skip a field
    // set to `undefined`: it would override the pubsub client's default
    if (config.connectionOptions && this.config.connectionOptions) {
      for (const [key, value] of Object.entries(config.connectionOptions)) {
        if (value !== undefined) {
          (this.config.connectionOptions as Record<string, unknown>)[key] = value
        }
      }
    }
    if (journalOverride === null) {
      // Explicit `journal: null` means "stop journaling": reset the
      // whole block to disabled defaults and wipe any persisted
      // journals. This is the documented "don't journal" escape hatch
      // and is symmetric with the way other config blocks accept a
      // null/empty value to mean "off".
      this.config.journal = defaultJournalConfig()
      sbp('chelonia/journal/clear')
    } else if (journalOverride !== undefined) {
      // The journal block must be an object. Anything else (a number, a
      // boolean, a string, an array) makes every field lookup below come
      // back empty, so the call would silently do nothing at all — the
      // exact "silently surprising effects" the per-field checks that
      // follow exist to prevent. `null` is already handled above as the
      // documented reset, so it cannot reach here.
      if (typeof journalOverride !== 'object' || Array.isArray(journalOverride)) {
        throw new TypeError(
          '[chelonia][journal] config.journal must be an object, `null` to ' +
          'reset the whole block to disabled defaults, or omitted to leave ' +
          `it alone; got ${Array.isArray(journalOverride) ? 'array' : typeof journalOverride}`
        )
      }
      // Reject `null` per individual field: docs/configure.md documents that
      // only the typed values are accepted and that callers should
      // omit a field (or pass `undefined`) to leave it alone. Silently
      // accepting `null` here would let it slip through to the read
      // path with surprising effects (e.g. `enabled: null` disables,
      // `contractIDs: null` re-broadens to "all"), so fail loudly
      // instead. Use `in` so the message is precise about which field
      // the caller actually supplied.
      const rejectNull = (name: keyof JournalConfig) => {
        // Use `has` (own-property check) rather than `in`: the latter
        // walks the prototype chain, so e.g. `'toString' in {}` is
        // `true`. The `keyof JournalConfig` type bound makes that
        // unreachable in practice, but own-property checks are the
        // codebase convention and avoid the foot-gun outright.
        if (has(journalOverride, name) && journalOverride[name] === null) {
          throw new TypeError(
            `[chelonia][journal] config.journal.${name} cannot be null; ` +
            'omit the field to leave it alone, or pass `journal: null` ' +
            'to reset the whole block to disabled defaults'
          )
        }
      }
      rejectNull('enabled')
      rejectNull('snapshotInterval')
      rejectNull('contractIDs')
      rejectNull('redactions')
      rejectNull('markRedactedChanges')
      rejectNull('diff')
      rejectNull('applyPatch')
      // Everything below validates into `staged` and nothing touches the
      // live config until the whole override has been accepted. A rejected
      // call must leave journaling exactly as it was: applying it halfway
      // would journal events under directives the caller never got
      // accepted — e.g. `{ enabled: true, redactions: [<malformed>] }`
      // throws, and would otherwise have started journaling under the
      // *previous* (possibly empty) redaction set.
      const staged: JournalConfig = {}
      let intervalWarning: string | undefined
      // Stage `name` only if the caller supplied it, and only if it has
      // the declared type. Wrong types must fail loudly rather than be
      // coerced, because the read path uses strict comparisons: e.g.
      // `resolveJournalConfig` checks `cfg?.enabled === true`, so a truthy
      // `"true"` would silently leave journaling disabled, and it reads
      // `cfg?.markRedactedChanges ?? (derived)`, so a truthy `"false"`
      // would silently keep the marking on instead of opting out. Same
      // rationale as `rejectNull` above.
      const stageTypedField = <K extends keyof JournalConfig>(
        name: K,
        type: 'boolean' | 'function'
      ) => {
        const value = journalOverride[name]
        if (value === undefined) return
        const actualType = typeof value
        if (actualType !== type) {
          throw new TypeError(
            `[chelonia][journal] config.journal.${name} must be a ${type}; got ${actualType}`
          )
        }
        staged[name] = value as JournalConfig[K]
      }
      stageTypedField('enabled', 'boolean')
      stageTypedField('markRedactedChanges', 'boolean')
      stageTypedField('diff', 'function')
      stageTypedField('applyPatch', 'function')
      if (journalOverride.snapshotInterval !== undefined) {
        // `snapshotInterval` directly bounds journal retention. Reject
        // non-finite / non-positive / non-integer values that would break
        // the trim invariant (Infinity / NaN never trim, <=0 makes the
        // retention nonsensical, fractions break the boundary arithmetic)
        // and fall back to the default in that case.
        const si = journalOverride.snapshotInterval
        staged.snapshotInterval = (Number.isInteger(si) && si > 0)
          ? si
          : DEFAULT_SNAPSHOT_INTERVAL
        if (staged.snapshotInterval !== si) {
          // Deferred with the assignment: a call that ends up rejected must
          // not log a fallback it never applied.
          intervalWarning = (
            `[chelonia][journal] invalid snapshotInterval ${String(si)}; ` +
            `falling back to ${DEFAULT_SNAPSHOT_INTERVAL}`
          )
        }
      }
      if (journalOverride.contractIDs !== undefined) {
        if (!Array.isArray(journalOverride.contractIDs)) {
          throw new TypeError(
            `[chelonia][journal] config.journal.contractIDs must be an array; got ${typeof journalOverride.contractIDs}`
          )
        }
        staged.contractIDs = journalOverride.contractIDs.slice()
      }
      if (journalOverride.redactions !== undefined) {
        if (!Array.isArray(journalOverride.redactions)) {
          throw new TypeError(
            `[chelonia][journal] config.journal.redactions must be an array; got ${typeof journalOverride.redactions}`
          )
        }
        // Deep-copy each redaction entry: `slice()` alone shares the
        // `{ path, redact }` objects with the caller, who could then
        // re-point `path` and silently change the live journal config.
        // The `redact` function is intentionally shared by reference.
        //
        // Validate each entry while copying it. A malformed directive is
        // not a harmless no-op: a missing `path` makes the dotted-path
        // parser throw on *every* projection of *every* event, which turns
        // journaling into a stream of unusable placeholder entries and a
        // permanently `undefined` `chelonia/journal/reconstruct`, while a
        // non-function `redact` replaces every matched leaf with the
        // redaction-error sentinel. Both are silent deaths from a one-key
        // typo, so fail loudly here instead — same rationale as
        // `rejectNull` and `stageTypedField` above.
        staged.redactions = journalOverride.redactions.map((r, i) => {
          const path = (r as { path?: unknown } | null | undefined)?.path
          const redact = (r as { redact?: unknown } | null | undefined)?.redact
          if (
            r === null || typeof r !== 'object' || Array.isArray(r) ||
            typeof path !== 'string' || typeof redact !== 'function'
          ) {
            throw new TypeError(
              `[chelonia][journal] config.journal.redactions[${i}] must be ` +
              '`{ path: string, redact: function }`; got ' +
              `path=${typeof path}, redact=${typeof redact}`
            )
          }
          return { path: r.path, redact: r.redact }
        })
        // We deliberately do NOT auto-clear journals here. Two reasons:
        //   1. `redactions` contains user functions that cannot be
        //      stably compared across process restarts (function
        //      identity is per-process), so we cannot reliably tell
        //      "same redactor as last time" from "different redactor".
        //   2. `chelonia/configure` is typically called on every app
        //      start with the same redaction set; auto-clearing here
        //      would wipe persisted journal history every relaunch.
        // If the caller is genuinely *changing* the redaction set
        // (paths, redactor behaviour) versus what produced the
        // persisted entries, they MUST call `chelonia/journal/clear`
        // themselves before/after `chelonia/configure` so subsequent
        // events re-seed with a fresh snapshot under the new
        // redactions. Mixing entries across redaction sets will leave
        // `reconstruct` output inconsistent until the next snapshot.
      }
      // The single commit point. Every check above either threw or
      // produced a validated value, so the live block can never be left
      // half-updated. Seeding the defaults is part of the commit for the
      // same reason: a rejected call on a context that has no journal
      // block yet (configure before `_init`, e.g. in tests) must leave it
      // absent rather than materialize one.
      if (!this.config.journal) {
        this.config.journal = defaultJournalConfig()
      }
      // Only the keys the caller actually supplied are present on
      // `staged`, so omitted fields keep their live values — the
      // documented "omit to leave alone" semantics.
      Object.assign(this.config.journal, staged)
      if (intervalWarning !== undefined) console.warn(intervalWarning)
    }
    // using Object.assign here instead of merge to avoid stripping away imported modules
    if (config.contracts) {
      Object.assign(this.config.contracts.defaults, config.contracts.defaults || {})
      const manifests = this.config.contracts.manifests
      console.debug('[chelonia] preloading manifests:', Object.keys(manifests))
      for (const contractName in manifests) {
        await sbp('chelonia/private/loadManifest', contractName, manifests[contractName])
      }
    }
    if (has(config, 'skipDecryptionAttempts')) {
      if (config.skipDecryptionAttempts) {
        this.config.unwrapMaybeEncryptedData = (data) => {
          if (data == null) return
          if (!isEncryptedData(data)) {
            return {
              encryptionKeyId: null,
              data
            }
          }
        }
      } else {
        this.config.unwrapMaybeEncryptedData = unwrapMaybeEncryptedData
      }
    }
  },
  'chelonia/reset': async function (
    this: CheloniaContext,
    newState: ChelRootState | undefined,
    postCleanupFn?: () => Promise<void> | void
  ) {
    // Allow optional newState OR postCleanupFn
    if (typeof newState === 'function' && typeof postCleanupFn === 'undefined') {
      postCleanupFn = newState
      newState = undefined
    }
    if (this.pubsub) {
      sbp('chelonia/private/stopClockSync')
    }
    // A request that never settles (e.g. a queued KV write on a dead link)
    // would hold up the waits below for good
    const { abortController } = this
    // Each time the timer fires, it also aborts the controller in place: another
    // reset or `chelonia/_init` may have replaced this one, also after a first
    // firing, and the queues may hold work that runs on the new one
    let timedOut: AbortController | undefined
    const drainTimeout = timerDelay(this.config.resetDrainTimeout)
    const drainTimer = drainTimeout === undefined
      ? undefined
      : unrefTimer(setInterval(() => {
        abortController.abort()
        timedOut = this.abortController
        timedOut.abort()
      }, drainTimeout))
    // The drain is best effort, like the timer above. An SBP filter can veto
    // a contract's queue, and waiting on it then rejects. Stopping the reset
    // would keep the state and the secret keys in memory, so log the failure
    // and still wait for the other contracts' queues
    const logDrainError = (what: string, e: unknown) => {
      console.error(`[chelonia/reset] Draining ${what} failed; resetting anyway`, e)
    }
    const drain = async (selector: string) => {
      const contractIDs = Object.keys(sbp(this.config.stateSelector).contracts)
      const results = await Promise.allSettled(
        contractIDs.map(async (cID) => { await sbp(selector, cID) })
      )
      results.forEach((result, i) => {
        if (result.status === 'rejected') {
          logDrainError(`${selector} for ${contractIDs[i]}`, result.reason)
        }
      })
    }
    // The controller this reset aborts after its drain
    let ended: AbortController | undefined
    // Whether this reset is in the waits that follow its abort. The last reset
    // to leave them puts a live controller in place: work started on one before
    // could hold the waits of the others.
    let waiting = false
    const leaveWaits = () => {
      if (!waiting) return
      waiting = false
      if (--this.resetsAfterAbort === 0 && this.abortController.signal.aborted) {
        this.abortController = new AbortController()
      }
    }
    try {
      // wait for any pending sync operations to finish before saving
      Object.keys(this.postSyncOperations).forEach((cID) => {
        sbp('chelonia/private/enqueuePostSyncOps', cID)
      })
      await drain('chelonia/contract/waitPublish')
      await drain('chelonia/contract/wait')
      // do this again to catch operations that are the result of side-effects
      // or post sync ops
      Object.keys(this.postSyncOperations).forEach((cID) => {
        sbp('chelonia/private/enqueuePostSyncOps', cID)
      })
      await drain('chelonia/contract/waitPublish')
      await drain('chelonia/contract/wait')
      // Not only in `finally`: the timer bounds the drain and must not abort
      // anything later (e.g. if `chelonia/_init` replaced the controller)
      clearInterval(drainTimer)
      // The waits above drained the queued KV writes (`kv/update`, `kv/clear`,
      // `kv/queuedSet`). Before `postCleanupFn` and the teardown, abort what runs
      // outside those queues (e.g. a raw `kv/set`) and drain what is still queued.
      ended = this.abortController
      ended.abort()
      waiting = true
      this.resetsAfterAbort++
      try {
        await sbp('chelonia/kv/_waitInFlight')
      } catch (e) {
        logDrainError('chelonia/kv/_waitInFlight', e)
      }
      await drain('chelonia/contract/wait')
      // Only now: work that starts during the waits above must get the aborted
      // signal, or it would run on a fresh one that nothing aborts
      leaveWaits()
      const result = await postCleanupFn?.()
      // The following are all synchronous operations
      const rootState = sbp(this.config.stateSelector)
      try {
        // Cancel all outgoing messages by replacing this._instance
        this._instance = Object.create(null)
        // Remove all contracts, including all contracts from pending
        reactiveClearObject(rootState, this.config.reactiveDel)
        this.config.reactiveSet(rootState, 'contracts', Object.create(null))
        this.config.reactiveSet(rootState, 'secretKeys', Object.create(null))
        this.config.reactiveSet(rootState, '_kv', Object.create(null))
      } finally {
        // KV writes were drained above. Start a fresh KV session even if the
        // teardown throws, so nothing from this one leaks into the next.
        resetKvRuntime(this)
      }
      clearObject(this.ephemeralReferenceCount)
      clearObject(this.contractTypesBeforeResync)
      this.pending.splice(0)
      clearObject(this.currentSyncs)
      clearObject(this.postSyncOperations)
      clearObject(this.sideEffectStacks)
      const removedContractIDs = Array.from(this.subscriptionSet)
      this.subscriptionSet.clear()
      // Drop every pending re-ingest entry. The tracker is module-level
      // state that would otherwise survive `chelonia/reset` and poison
      // the next session with "Already attempted to reingest" on hashes
      // that belong to a contract timeline we've now torn down.
      clearReingestTrackerAll()
      // Cancel any pending forced-resync timers. Otherwise a timer
      // scheduled before the reset would fire `chelonia/private/in/sync`
      // against a contract whose state has been torn down.
      clearReprocessDebounceAll()
      // Belongs to the session, like the keys that sign its authorizations
      this.identityContractID = undefined
      sbp('chelonia/clearTransientSecretKeys')
      sbp('okTurtles.events/emit', CHELONIA_RESET)
      sbp('okTurtles.events/emit', CONTRACTS_MODIFIED, Array.from(this.subscriptionSet), {
        added: [],
        removed: removedContractIDs
      })
      if (newState) {
        Object.entries(newState).forEach(([key, value]) => {
          this.config.reactiveSet(rootState, key, value)
        })
      }
      return result
    } finally {
      leaveWaits()
      clearInterval(drainTimer)
      // Leave no controller this reset aborted in place, unless another reset is
      // still in its waits: the last one to leave them replaces it
      const current = this.abortController
      if (
        this.resetsAfterAbort === 0 && current.signal.aborted &&
        [abortController, timedOut, ended].includes(current)
      ) {
        this.abortController = new AbortController()
      }
      // Stop first: an overlapping reset may have restarted it already
      if (this.pubsub) {
        sbp('chelonia/private/stopClockSync')
        sbp('chelonia/private/startClockSync')
      }
    }
  },
  'chelonia/storeSecretKeys': function (
    this: CheloniaContext,
    wkeys: Secret<{ key: Key | string; transient?: boolean }[]>
  ) {
    const rootState = sbp(this.config.stateSelector)
    if (!rootState.secretKeys) { this.config.reactiveSet(rootState, 'secretKeys', Object.create(null)) }
    let keys = wkeys.valueOf()
    if (!keys) return
    if (!Array.isArray(keys)) keys = [keys]
    keys.forEach(({ key, transient }) => {
      if (!key) return
      if (typeof key === 'string') {
        key = deserializeKey(key)
      }
      const id = keyId(key)
      // Store transient keys transientSecretKeys
      if (!has(this.transientSecretKeys, id)) {
        this.transientSecretKeys[id] = key
      }
      if (transient) return
      // If the key is marked as persistent, write it to the state as well
      if (!has(rootState.secretKeys, id)) {
        this.config.reactiveSet(rootState.secretKeys, id, serializeKey(key, true))
      }
    })
  },
  'chelonia/clearTransientSecretKeys': function (this: CheloniaContext, ids?: string[]) {
    if (Array.isArray(ids)) {
      ids.forEach((id) => {
        delete this.transientSecretKeys[id]
      })
    } else {
      Object.keys(this.transientSecretKeys).forEach((id) => {
        delete this.transientSecretKeys[id]
      })
    }
  },
  'chelonia/haveSecretKey': function (this: CheloniaContext, keyId: string, persistent?: boolean) {
    if (!persistent && has(this.transientSecretKeys, keyId)) return true
    const rootState = sbp(this.config.stateSelector)
    return !!rootState?.secretKeys && has(rootState.secretKeys, keyId)
  },
  'chelonia/contract/isResyncing': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    return (
      !!(contractIDOrState as ChelContractState)?._volatile?.dirty ||
      !!(contractIDOrState as ChelContractState)?._volatile?.resyncing
    )
  },
  'chelonia/contract/hasKeyShareBeenRespondedBy': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState | null | undefined,
    requestedToContractID: string,
    reference?: string
  ): boolean {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    const result = Object.values(
      (contractIDOrState as ChelContractState)?._vm.authorizedKeys || {}
    ).some((r) => {
      return (
        r?.meta?.keyRequest?.responded &&
        r.meta.keyRequest.contractID === requestedToContractID &&
        (!reference || r.meta.keyRequest.reference === reference)
      )
    })

    return result
  },
  'chelonia/contract/waitingForKeyShareTo': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    requestingContractID?: string,
    reference?: string
  ): null | string[] {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector) as ChelRootState
      contractIDOrState = rootState[contractIDOrState]
    }
    const result = (contractIDOrState as ChelContractState)._volatile?.pendingKeyRequests
      ?.filter((r) => {
        return (
          r &&
          (!requestingContractID || r.contractID === requestingContractID) &&
          (!reference || r.reference === reference)
        )
      })
      ?.map(({ name }) => name)

    if (!result?.length) return null
    return result
  },
  'chelonia/contract/successfulKeySharesByContractID': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    requestingContractID?: string
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    const keyShares = Object.values((contractIDOrState as ChelContractState)._vm.keyshares || {})
    if (!keyShares?.length) return
    const result = Object.create(null) as Record<string, { height: number; hash?: string }[]>
    keyShares.forEach((kS) => {
      if (!kS.success) return
      if (requestingContractID && kS.contractID !== requestingContractID) return
      if (!result[kS.contractID]) result[kS.contractID] = []
      result[kS.contractID].push({ height: kS.height, hash: kS.hash })
    })
    Object.keys(result).forEach((cID) => {
      result[cID].sort((a, b) => {
        return b.height - a.height
      })
    })
    return result
  },
  'chelonia/contract/hasKeysToPerformOperation': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    operation: string
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    const op = operation !== '*' ? [operation] : operation
    return !!findSuitableSecretKeyId(contractIDOrState as ChelContractState, op, ['sig'])
  },
  // Did sourceContractIDOrState receive an OP_KEY_SHARE to perform the given
  // operation on contractIDOrState?
  'chelonia/contract/receivedKeysToPerformOperation': function (
    this: CheloniaContext,
    sourceContractIDOrState: string | ChelContractState,
    contractIDOrState: string | ChelContractState,
    operation: string
  ) {
    const rootState = sbp(this.config.stateSelector)
    if (typeof sourceContractIDOrState === 'string') {
      sourceContractIDOrState = rootState[sourceContractIDOrState]
    }
    if (typeof contractIDOrState === 'string') {
      contractIDOrState = rootState[contractIDOrState]
    }
    const op = operation !== '*' ? [operation] : operation
    const keyId = findSuitableSecretKeyId(contractIDOrState as ChelContractState, op, ['sig'])

    return (sourceContractIDOrState as ChelContractState)?._vm?.sharedKeyIds?.some(
      (sK) => sK.id === keyId
    )
  },
  'chelonia/contract/currentKeyIdByName': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    name: string,
    requireSecretKey?: boolean
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    const currentKeyId = findKeyIdByName(contractIDOrState as ChelContractState, name)
    if (requireSecretKey && !sbp('chelonia/haveSecretKey', currentKeyId)) {
      return
    }
    return currentKeyId
  },
  'chelonia/contract/foreignKeysByContractID': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    foreignContractID: string
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    return findForeignKeysByContractID(contractIDOrState as ChelContractState, foreignContractID)
  },
  'chelonia/contract/historicalKeyIdsByName': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    name: string
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    const currentKeyId = findKeyIdByName(contractIDOrState as ChelContractState, name)
    const revokedKeyIds = findRevokedKeyIdsByName(contractIDOrState as ChelContractState, name)
    return currentKeyId ? [currentKeyId, ...revokedKeyIds] : revokedKeyIds
  },
  'chelonia/contract/suitableSigningKey': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    permissions: '*' | string[],
    purposes: SPKeyPurpose[],
    ringLevel?: number,
    allowedActions?: '*' | string[]
  ) {
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractIDOrState = rootState[contractIDOrState]
    }
    const keyId = findSuitableSecretKeyId(
      contractIDOrState as ChelContractState,
      permissions,
      purposes,
      ringLevel,
      allowedActions
    )
    return keyId
  },
  // setPendingKeyRevocation is meant to be called by contracts (or applications)
  // to mark a set of keys as pending revocation / rotation (that is, adding the
  // key to `_volatile.pendingKeyRevocations`).
  // Keys that are marked as pending revocation can then be collected by key
  // rotation logic (currently, 'gi.actions/out/rotateKeys') to rotate them or
  // delete them.
  // Calling this selector in itself doesn't revoke or rotate the key. It will
  // just set a flag on that key for later handling. The flag is automatically
  // cleared when the key is updated or deleted.
  'chelonia/contract/setPendingKeyRevocation': function (
    this: CheloniaContext,
    contractIDOrState: string | ChelContractState,
    names: string[],
    keyIds?: string[]
  ) {
    let state: ChelContractState
    let contractID: string | undefined
    if (typeof contractIDOrState === 'string') {
      const rootState = sbp(this.config.stateSelector)
      contractID = contractIDOrState
      state = rootState[contractIDOrState]
    } else {
      state = contractIDOrState
    }

    if (!state._volatile) this.config.reactiveSet(state, '_volatile', Object.create(null))
    if (!state._volatile!.pendingKeyRevocations) {
      this.config.reactiveSet(state._volatile!, 'pendingKeyRevocations', Object.create(null))
    }

    for (const name of names) {
      const keyId = findKeyIdByName(state, name)
      if (keyId) {
        if (keyIds && !keyIds.includes(keyId)) continue
        this.config.reactiveSet(state._volatile!.pendingKeyRevocations!, keyId, true)
      } else {
        console.warn('[setPendingKeyRevocation] Unable to find keyId for name', {
          contractID: contractID ?? '(unknown)',
          name
        })
      }
    }
  },
  'chelonia/shelterAuthorizationHeader' (this: CheloniaContext, contractID: string) {
    return buildShelterAuthorizationHeader.call(this, contractID)
  },
  // The purpose of the 'chelonia/crypto/*' selectors is so that they can be called
  // from contracts without including the crypto code (i.e., importing crypto.js)
  // This function takes a function as a parameter that returns a string
  // It does not a string directly to prevent accidentally logging the value,
  // which is a secret
  'chelonia/crypto/keyId': (inKey: Secret<Key | string>) => {
    return keyId(inKey.valueOf())
  },
  // TODO: allow connecting to multiple servers at once
  'chelonia/connect': function (
    this: CheloniaContext,
    options: Partial<PubSubOptions> = {}
  ): PubSubClient {
    if (!this.config.connectionURL) throw new Error('config.connectionURL missing')
    if (!this.config.connectionOptions) throw new Error('config.connectionOptions missing')
    // A client that never opened got no KV pushes, so it missed none
    const replacing = !!this.pubsub && !this.pubsub.isNew
    if (this.pubsub) {
      this.pubsub.destroy()
    }
    let pubsubURL = this.config.connectionURL
    if (process.env.NODE_ENV === 'development') {
      // This is temporarily used in development mode to help the server improve
      // its console output until we have a better solution. Do not use for auth.
      pubsubURL += `?debugID=${randomHexString(6)}`
    }
    if (this.pubsub) {
      sbp('chelonia/private/stopClockSync')
    }
    sbp('chelonia/private/startClockSync')
    const rawKvHandler = options.messageHandlers?.[NOTIFICATION_TYPE.KV]
    // Checked in the contract's queue, i.e. after a removal queued earlier:
    // syncing a contract that Chelonia no longer wants would bring it back
    const syncIfWanted = (channelID: string): Promise<boolean> =>
      queueEventOrReject(channelID, async () => {
        if (!this.subscriptionSet.has(channelID)) return false
        await sbp('chelonia/private/in/syncContract', channelID)
        return true
      })
    this.pubsub = createClient(pubsubURL, {
      ...this.config.connectionOptions,
      // See `chelonia/pubsub/setIdentity`
      subAuthorization: (channelID) => channelID === this.identityContractID
        ? buildShelterAuthorizationHeader.call(this, channelID)
        : undefined,
      handlers: {
        ...options.handlers,
        // Every time we get a REQUEST_TYPE.SUB response, which happens for
        // 'new' subscriptions as well as every time the connection is reset
        'subscription-succeeded': function (event: CustomEvent<{ channelID: string }>) {
          const { channelID } = event.detail
          // For new subscriptions, some messages could have been lost
          // between the time the subscription was requested and it was
          // actually set up. In these cases, force sync contracts to get them
          // updated.
          syncIfWanted(channelID).then((synced) => {
            if (synced) sbp('chelonia/kv/_onContractResynced', channelID)
          }).catch((err: Error) => {
            console.warn(`[chelonia] Syncing contract ${channelID} failed: ${err.message}`)
          })
          options.handlers?.['subscription-succeeded']?.call(this, event)
        }
      },
      // Map message handlers to transparently handle encryption and signatures
      messageHandlers: {
        ...Object.fromEntries(
          Object.entries(options.messageHandlers || {}).map(([k, v]) => {
            switch (k) {
              case NOTIFICATION_TYPE.PUB:
                return [
                  k,
                  (msg: {
                    data?: RawSignedData<{ height: string }>;
                    channelID: string;
                  }) => {
                    if (!msg.channelID) {
                      console.info('[chelonia] Discarding pub event without channelID')
                      return
                    }
                    if (!this.subscriptionSet.has(msg.channelID)) {
                      console.info(
                        `[chelonia] Discarding pub event for ${msg.channelID} because it's not in the current subscriptionSet`
                      )
                      return
                    }
                    sbp('chelonia/queueInvocation', msg.channelID, () => {
                      (
                        v as (
                          this: PubSubClient,
                          msg: ParsedEncryptedOrUnencryptedMessage<object>,
                        ) => void
                      ).call(
                        this.pubsub,
                        parseEncryptedOrUnencryptedMessage<{ channelID: string; data: JSONType }>(
                          this,
                          {
                            contractID: msg.channelID,
                            serializedData: msg.data!
                          }
                        )
                      )
                    }).catch((e: Error) => {
                      console.error(
                        `[chelonia] Error processing pub event for ${msg.channelID}`,
                        e
                      )
                    })
                  }
                ]
              case NOTIFICATION_TYPE.DELETION:
                return [
                  k,
                  (msg: { data: unknown }) =>
                    (v as unknown as (this: PubSubClient, data: unknown) => void).call(
                      this.pubsub,
                      msg.data
                    )
                ]
              default:
                return [k, v]
            }
          })
        ),
        [NOTIFICATION_TYPE.KV]: (msg: {
          channelID: string; key: string; data: string; cid?: string
        }) => {
          if (!msg.channelID || !msg.key) {
            console.warn('[chelonia] Discarding kv event without channelID or key')
            return
          }
          if (!this.subscriptionSet.has(msg.channelID)) {
            console.warn(
              `[chelonia] Discarding kv event for ${msg.channelID} because it's not in the current subscriptionSet`
            )
            return
          }
          // Fast path: skip the queue lane entirely when no raw KV callback
          // is configured and no slot is registered for this contract. This
          // matches `_handleRemote`'s own no-op-on-miss semantics.
          if (!rawKvHandler && !this.kvSlotsByContractID.get(msg.channelID)?.size) return
          sbp('chelonia/queueInvocation', msg.channelID, async () => {
            const body: unknown = JSON.parse(Buffer.from(msg.data).toString())
            const frame = classifyKvValue<object>(this, msg.channelID, msg.key, body)
            if (frame.status === 'malformed') throw frame.error
            if (frame.status === 'ahead') {
              console.warn(`[chelonia] kv pubsub frame for ${msg.channelID}::${msg.key} has height ahead of local state; dropping until contract syncs`)
              return
            }
            // Share one lazy parsed wrapper between the raw KV callback and the
            // slot layer. If either consumer forces `.data`, the decoded value
            // or thrown error is cached; both consumers can therefore observe
            // and log the same decode failure, and the raw KV callback may
            // decode frames the slot layer would skip as self-echoes.
            const { parsed } = frame
            if (rawKvHandler) {
              try {
                ;(
                  rawKvHandler as unknown as (
                    this: PubSubClient,
                    msg: [string, ParsedEncryptedOrUnencryptedMessage<object>],
                  ) => void
                ).call(this.pubsub, [msg.key, parsed])
              } catch (e) {
                console.error(
                  `[chelonia] raw kv pubsub callback threw for ${msg.channelID}::${msg.key}`,
                  e
                )
              }
            }
            try {
              await sbp('chelonia/kv/_handleRemote', msg.channelID, msg.key, parsed, msg.cid)
            } catch (e) {
              console.error(
                `[chelonia] kv slot _handleRemote threw for ${msg.channelID}::${msg.key}`,
                e
              )
            }
          }).catch((e: unknown) => {
            console.error(
              `[chelonia] Error processing kv event for ${msg.channelID} and key ${msg.key}`,
              msg,
              e
            )
          })
        },
        [NOTIFICATION_TYPE.ENTRY] (msg) {
          // We MUST use 'chelonia/private/in/enqueueHandleEvent' to ensure handleEvent()
          // is called AFTER any currently-running calls to 'chelonia/private/in/sync'
          // to prevent gi.db from throwing "bad previousHEAD" errors.
          // Calling via SBP also makes it simple to implement 'test/backend.js'
          const { contractID } = SPMessage.deserializeHEAD(msg.data as string)
          // Nothing waits for this promise, so log its failures here: an
          // unhandled rejection can stop a Node process. It rejects when a
          // filter vetoes queueing on the contract's queue, or when
          // handleEvent throws (handleEvent has already logged that error).
          // If a filter vetoes this selector itself, `sbp` returns `undefined`.
          sbp('chelonia/private/in/enqueueHandleEvent', contractID, msg.data)?.catch(
            (e: unknown) => {
              console.error(`[chelonia] Error processing entry event for ${contractID}`, e)
            }
          )
        }
      }
    })
    if (this.kvActiveFilters.size > 0) {
      for (const [contractID, keys] of this.kvActiveFilters) {
        this.pubsub.kvFilter.set(contractID, [...keys])
      }
    }
    try {
      // The SUBs stay pending until the first `open` sends them, so no
      // contract counts as missing (or lost) meanwhile
      sbp('chelonia/pubsub/update')
      // The old client's KV pushes stopped before the new one subscribes
      if (replacing) sbp('chelonia/kv/_markForRefresh', this.kvSlotsByContractID.keys())
    } catch (e) {
      // `hooks.pubsubError` may throw: the listeners below must be set up anyway
      console.error('[chelonia] subscribing the new pubsub client threw', e)
    }
    if (!this.contractsModifiedListener) {
      // Keep pubsub in sync (logged into the right "rooms") with 'state.contracts'
      this.contractsModifiedListener = () => sbp('chelonia/pubsub/update')
      sbp('okTurtles.events/on', CONTRACTS_MODIFIED, this.contractsModifiedListener)
    }
    if (!this.kvReconnectListener) {
      // KV-REVAMPED §11.4 bullet 3: on websocket reconnect-open, clear
      // echo CIDs and re-fetch every slot with `refreshOnReconnect: true`.
      // `client.isNew` is `true` on the initial connection and `false`
      // on reconnects, so we skip the initial connection to avoid
      // duplicating the load that `_reconcileForSlot` already scheduled.
      this.kvReconnectListener = (client: PubSubClient) => {
        if (client !== this.pubsub || client.isNew) return
        sbp('chelonia/kv/_onReconnect')
      }
      sbp('okTurtles.events/on', PUBSUB_RECONNECTION_SUCCEEDED, this.kvReconnectListener)
    }
    // Chelonia and the pubsub client must agree on which contracts are
    // subscribed to, but the client can lose one without Chelonia noticing
    // (e.g., when the server rejects a SUB), and `chelonia/pubsub/update`
    // otherwise only runs when `subscriptionSet` changes. So, also run it
    // after every (re)connection and periodically (`reconcilePubsub`). It's
    // cheap: `sub()` skips contracts that are already subscribed or pending.
    if (!this.pubsubReconcileListener) {
      this.pubsubReconcileListener = (client: PubSubClient) => {
        if (client !== this.pubsub) return
        // Read `isNew` now: `open` sets it to `false` after emitting the event
        const trigger = client.isNew ? 'connected' : 'reconnected'
        // `open` emits PUBSUB_RECONNECTION_SUCCEEDED before it re-sends the
        // pending SUBs, so wait for that to happen
        setTimeout(() => {
          if (client === this.pubsub && client.socket?.readyState === WEBSOCKET_OPEN) {
            reconcilePubsub.call(this, trigger)
          }
        }, 0)
      }
      sbp('okTurtles.events/on', PUBSUB_RECONNECTION_SUCCEEDED, this.pubsubReconcileListener)
    }
    clearInterval(this.pubsubReconcileIntervalID)
    this.pubsubReconcileIntervalID = undefined
    const reconcileInterval = timerDelay(this.config.pubsubReconcileInterval)
    if (reconcileInterval !== undefined) {
      const client = this.pubsub
      const intervalID = setInterval(() => {
        // Stop once the client has been replaced or destroyed (note that
        // `chelonia/reset` keeps the client)
        if (client !== this.pubsub || !client.shouldReconnect) {
          clearInterval(intervalID)
          if (this.pubsubReconcileIntervalID === intervalID) {
            this.pubsubReconcileIntervalID = undefined
          }
          return
        }
        if (client.socket?.readyState === WEBSOCKET_OPEN) {
          reconcilePubsub.call(this, 'periodic')
        }
      }, reconcileInterval)
      this.pubsubReconcileIntervalID = unrefTimer(intervalID)
    }
    if (!this.kvContractsModifiedListener) {
      // KV-REVAMPED §11.4: on CONTRACTS_MODIFIED(added), reconcile every
      // matching slot for newly-synced contracts. Registered per-instance
      // so multi-instance deployments dispatch against the correct context.
      this.kvContractsModifiedListener = (
        _contracts: string[],
        payload: { added: string[]; removed: string[] }
      ) => {
        try {
          sbp('chelonia/kv/_onContractsModified', payload)
        } catch (e) {
          console.error('[chelonia/kv] CONTRACTS_MODIFIED listener threw', e)
        }
      }
      sbp('okTurtles.events/on', CONTRACTS_MODIFIED, this.kvContractsModifiedListener)
    }
    if (
      this.subscriptionSet.size > 0
    ) {
      try {
        sbp('chelonia/kv/_onContractsModified', {
          added: Array.from(this.subscriptionSet),
          removed: []
        })
      } catch (e) {
        console.error('[chelonia/kv] initial contract reconciliation threw', e)
      }
    }
    return this.pubsub
  },
  // This selector is defined primarily for ingesting web push notifications,
  // although it can be used as a general-purpose API to process events received
  // from other external sources that are not managed by Chelonia itself (i.e. sources
  // other than the Chelonia-managed websocket connection and RESTful API).
  'chelonia/handleEvent': async function (event: string) {
    const { contractID } = SPMessage.deserializeHEAD(event)
    return await sbp('chelonia/private/in/enqueueHandleEvent', contractID, event)
  },
  'chelonia/defineContract': function (this: CheloniaContext, contract: CheloniaContractCtx) {
    if (!ACTION_REGEX.exec(contract.name)) throw new Error(`bad contract name: ${contract.name}`)
    if (!contract.metadata) contract.metadata = { validate () {}, create: () => ({}) }
    if (!contract.getters) contract.getters = {}
    contract.state = (contractID) => sbp(this.config.stateSelector)[contractID]
    contract.manifest = this.defContractManifest
    contract.sbp = this.defContractSBP
    // KV co-location bookkeeping (KV-REVAMPED §4.8 / §11.3 steps 7–8).
    // Capture the previous `kv` block for this manifest *before*
    // rebuilding selectors so the cleanup pass can diff old vs new
    // key sets. `contract.kv` may legitimately be absent on a
    // replacement; an absent `kv` with a non-empty `prevKv` is the
    // signal to unregister every previously-declared key.
    const prevKv = this.defContractKvByManifest.get(contract.manifest)
    this.defContractSelectors = []
    this.defContract = contract
    this.defContractSelectors.push(
      ...sbp('sbp/selectors/register', {
        // expose getters for Vuex integration and other conveniences
        [`${contract.manifest}/${contract.name}/getters`]: () => contract.getters,
        // 2 ways to cause sideEffects to happen: by defining a sideEffect function in the
        // contract, or by calling /pushSideEffect w/async SBP call. Can also do both.
        [`${contract.manifest}/${contract.name}/pushSideEffect`]: (
          contractID: string,
          asyncSbpCall: [string, ...unknown[]]
        ) => {
          // if this version of the contract is pushing a sideEffect to a function defined by the
          // contract itself, make sure that it calls the same version of the sideEffect
          const [sel] = asyncSbpCall
          if (sel.startsWith(contract.name + '/')) {
            asyncSbpCall[0] = `${contract.manifest}/${sel}`
          }
          this.sideEffectStack(contractID).push(asyncSbpCall)
        }
      })
    )
    for (const action in contract.actions) {
      contractNameFromAction(action) // ensure actions are appropriately named
      this.whitelistedActions[action] = true
      // TODO: automatically generate send actions here using `${action}/send`
      //       allow the specification of:
      //       - the optype (e.g. OP_ACTION_(UN)ENCRYPTED)
      //       - a localized error message
      //       - whatever keys should be passed in as well
      //       base it off of the design of encryptedAction()
      this.defContractSelectors.push(
        ...(sbp('sbp/selectors/register', {
          [`${contract.manifest}/${action}/process`]: async (
            message: ChelContractProcessMessageObject,
            state: ChelContractState
          ) => {
            const { meta, data, contractID } = message
            // TODO: optimize so that you're creating a proxy object only when needed
            // TODO: Note: when sandboxing contracts, contracts may not have
            // access to the state directly, meaning that modifications would need
            // to be re-applied
            state = state || contract.state(contractID)
            const gProxy = gettersProxy(state, contract.getters)
            // These `await` are here to help with sandboxing in the future
            // Sandboxing may mean that contracts are executed in another context
            // (e.g., a worker), which would require asynchronous communication
            // between Chelonia and the contract.
            // Even though these are asynchronous calls, contracts should not
            // call side effects from these functions
            await contract.metadata.validate(meta, { state, ...gProxy, contractID })

            await contract.actions[action].validate(data, {
              state,
              ...gProxy,
              meta,
              message,
              contractID
            })
            // it's possible that the sideEffect stack got filled up by the call to `processMessage` from
            // a call to `publishEvent` (when an outgoing message is being sent).
            this.sideEffectStacks[contractID] = []
            await contract.actions[action].process(message, { state, ...gProxy })
          },
          // 'mutation' is an object that's similar to 'message', but not identical
          [`${contract.manifest}/${action}/sideEffect`]: async (
            mutation: ChelContractSideeffectMutationObject,
            state: ChelContractState
          ) => {
            if (contract.actions[action].sideEffect) {
              state = state || contract.state(mutation.contractID)
              if (!state) {
                console.warn(
                  `[${contract.manifest}/${action}/sideEffect]: Skipping side-effect since there is no contract state for contract ${mutation.contractID}`
                )
                return
              }
              // TODO: Copy to simulate a sandbox boundary without direct access
              // as well as to enforce the rule that side-effects must not mutate
              // state
              const stateCopy = cloneDeep(state)
              const gProxy = gettersProxy(stateCopy, contract.getters)
              await contract.actions[action].sideEffect!(mutation, { state: stateCopy, ...gProxy })
            }
            // since both /process and /sideEffect could call /pushSideEffect, we make sure
            // to process the side effects on the stack after calling /sideEffect.
            const sideEffects = this.sideEffectStack(mutation.contractID)
            while (sideEffects.length > 0) {
              const sideEffect = sideEffects.shift()
              try {
                await contract.sbp(...sideEffect!)
              } catch (e_) {
                const e = e_ as Error
                console.error(
                  `[chelonia] ERROR: '${e.name}' ${e.message}, for pushed sideEffect of ${mutation.description}:`,
                  sideEffect
                )
                this.sideEffectStacks[mutation.contractID] = [] // clear the side effects
                throw e
              }
            }
          }
        }) as string[])
      )
    }
    for (const method in contract.methods) {
      this.defContractSelectors.push(
        ...sbp('sbp/selectors/register', {
          [`${contract.manifest}/${method}`]: contract.methods[method]
        })
      )
    }
    // Diff KV blocks and (re)register manifest-scoped slots.
    // - Cleanup runs first so removed keys are unregistered before
    //   the new ones are registered (keys present in both are handled
    //   by `defineSlot`'s replacement path, which preserves persisted
    //   mirror values and re-validates them against the new schema).
    // - Bookkeeping update keeps the next `defineContract` call able
    //   to diff against the current key set.
    if (prevKv || contract.kv) {
      sbp('chelonia/kv/_cleanupContractSlots',
        contract.name, contract.manifest, prevKv, contract.kv ?? {})
    }
    if (contract.kv) {
      sbp('chelonia/kv/_registerContractSlots', contract.name, contract.manifest, contract.kv)
      this.defContractKvByManifest.set(contract.manifest, contract.kv)
    } else if (prevKv) {
      this.defContractKvByManifest.delete(contract.manifest)
    }
    sbp('okTurtles.events/emit', CONTRACT_REGISTERED, contract)
  },
  'chelonia/queueInvocation': (contractID: string, sbpInvocation: Parameters<typeof sbp>) => {
    // We maintain two queues, contractID, used for internal events (i.e.,
    // from chelonia) and public:contractID, used for operations that need to
    // be done after all the current internal events (if any) have
    // finished processing.
    // Once all of the current internal events (in the contractID queue)
    // have completed, the operation requested is put into the public queue.
    // The reason for maintaining two different queues is to provide users
    // a way to run operations after internal operations have been processed
    // (for example, a side-effect might call queueInvocation to do work
    // after the current and future events have been processed), without the
    // work in these user-functions blocking Chelonia and prventing it from
    // processing events.
    // For example, a contract could have an action called
    // 'example/setProfilePicture'. The side-effect could look like this:
    //
    //    sideEffect ({ data, contractID }, { state }) {
    //      const profilePictureUrl = data.url
    //
    //      sbp('chelonia/queueInvocation', contractID, () => {
    //        const rootState = sbp('state/vuex/state')
    //        if  (rootState[contractID].profilePictureUrl !== profilePictureUrl)
    //          return // The profile picture changed, so we do nothing
    //
    //        // The following could take a long time. We want Chelonia
    //        // to still work and process events as normal.
    //        return this.config.fetch(profilePictureUrl).then(doSomeWorkWithTheFile)
    //      })
    //    }
    return queueEventOrReject(contractID, ['chelonia/private/noop']).then(() =>
      queueEventOrReject('public:' + contractID, sbpInvocation)
    )
  },
  'chelonia/begin': async (...invocations: Parameters<typeof sbp>[]) => {
    for (const invocation of invocations) {
      await sbp(...invocation)
    }
  },
  // call this manually to resubscribe/unsubscribe from contracts as needed
  // if you are using a custom stateSelector and reload the state (e.g. upon login)
  'chelonia/pubsub/update': function (this: CheloniaContext) {
    const client = this.pubsub
    // A channel whose UNSUB is pending is being left: wanting it again needs
    // a `sub()` (which cancels the UNSUB). One whose SUB is pending must be
    // `unsub()`ed once unwanted, or its answer brings the contract back
    const subscribedIDs = [
      ...client.subscriptionSet,
      ...(client.pendingOperations.get(REQUEST_TYPE.SUB)?.keys() ?? [])
    ].filter((id) => !client.pendingOperations.tHas(REQUEST_TYPE.UNSUB, id))
    const currentIDs = Array.from(this.subscriptionSet)
    const leaveSubscribed = intersection(subscribedIDs, currentIDs)
    const toUnsubscribe = difference(subscribedIDs, leaveSubscribed)
    const toSubscribe = difference(currentIDs, leaveSubscribed)
    // There is currently no need to tell other clients about our sub/unsubscriptions.
    try {
      for (const contractID of toUnsubscribe) {
        client.unsub(contractID)
      }
      for (const contractID of toSubscribe) {
        client.sub(contractID)
      }
    } catch (e) {
      console.error(
        `[chelonia] pubsub/update: error ${(e as Error).name}: ${(e as Error).message}`,
        { toUnsubscribe, toSubscribe },
        e
      )
      this.config.hooks.pubsubError?.(e, client)
    }
  },
  // Connection state, plus the contracts that Chelonia is subscribed to but
  // the pubsub client is not (`missing`) or not yet (`pending`). For UIs and
  // diagnostics.
  'chelonia/pubsub/status': function (this: CheloniaContext): ChelPubSubStatus {
    const client = this.pubsub as PubSubClient | undefined
    const wanted = Array.from(this.subscriptionSet)
    if (!client) {
      return {
        state: 'closed',
        since: null,
        wanted: wanted.length,
        missing: wanted,
        pending: [],
        oldestPendingSince: null
      }
    }
    const status = client.getStatus()
    const subscribed = new Set(status.subscribed)
    const pending = new Set(status.pending)
    const wantedPending = wanted.filter((id) => pending.has(id))
    return {
      state: status.state,
      since: status.since,
      wanted: wanted.length,
      missing: wanted.filter((id) => !subscribed.has(id) && !pending.has(id)),
      pending: wantedPending,
      oldestPendingSince: oldestPendingSubSince(client, wantedPending)
    }
  },
  // Tells the server which contract is the user's identity, so that it can send
  // the user its own messages (SERVER_MESSAGE). From now on, each SUB to that
  // contract carries a shelter authorization for it, also after reconnecting.
  // Call it when the user logs in or a session is restored, before or after
  // retaining the contract. `null` stops it, and so does `chelonia/reset`.
  'chelonia/pubsub/setIdentity': function (this: CheloniaContext, contractID: string | null) {
    this.identityContractID = contractID ?? undefined
    // Already subscribed, so its SUB went without one
    if (contractID) this.pubsub?.resub(contractID)
  },
  // resolves when all pending actions for these contractID(s) finish
  'chelonia/contract/wait': function (
    this: CheloniaContext,
    contractIDs?: string | string[]
  ): Promise<unknown> {
    const listOfIds = contractIDs
      ? typeof contractIDs === 'string'
        ? [contractIDs]
        : contractIDs
      : Object.keys(sbp(this.config.stateSelector).contracts)
    return Promise.all(
      listOfIds.flatMap((cID) => {
        return sbp('chelonia/queueInvocation', cID, ['chelonia/private/noop'])
      })
    )
  },
  // resolves when all pending *writes* for these contractID(s) finish
  'chelonia/contract/waitPublish': function (
    this: CheloniaContext,
    contractIDs?: string | string[]
  ): Promise<unknown> {
    const listOfIds = contractIDs
      ? typeof contractIDs === 'string'
        ? [contractIDs]
        : contractIDs
      : Object.keys(sbp(this.config.stateSelector).contracts)
    return Promise.all(
      listOfIds.flatMap((cID) => {
        return queueEventOrReject(`publish:${cID}`, ['chelonia/private/noop'])
      })
    )
  },
  // 'chelonia/contract' - selectors related to injecting remote data and monitoring contracts
  // TODO: add an optional parameter to "retain" the contract (see #828)
  // eslint-disable-next-line require-await
  'chelonia/contract/sync': async function (
    this: CheloniaContext,
    contractIDs: string | string[],
    params?: { resync?: boolean }
  ): Promise<void> {
    // The exposed `chelonia/contract/sync` selector is meant for users of
    // Chelonia and not for internal use within Chelonia.
    // It should only be called after `/retain` where needed (for example, when
    // starting up Chelonia with a saved state)
    const listOfIds = typeof contractIDs === 'string' ? [contractIDs] : contractIDs
    // Verify that there's a valid reference count
    listOfIds.forEach((id) => {
      if (checkCanBeGarbageCollected.call(this, id)) {
        if (process.env.CI) {
          Promise.reject(new Error('[chelonia] Missing reference count for contract ' + id))
        }
        console.error('[chelonia] Missing reference count for contract ' + id)
        throw new Error('Missing reference count for contract')
      }
    })
    // Call the internal sync selector. `force` is always true as using `/sync`
    // besides internally is only needed to force sync a contract
    return sbp('chelonia/private/in/sync', listOfIds, { ...params, force: true })
  },
  'chelonia/contract/isSyncing': function (
    this: CheloniaContext,
    contractID: string,
    { firstSync = false } = {}
  ): boolean {
    const isSyncing = !!this.currentSyncs[contractID]
    return firstSync ? isSyncing && this.currentSyncs[contractID].firstSync : isSyncing
  },
  'chelonia/contract/currentSyncs': function (this: CheloniaContext) {
    return Object.keys(this.currentSyncs)
  },
  // Because `/remove` is done asynchronously and a contract might be removed
  // much later than when the call to remove was made, an optional callback
  // can be passed to verify whether to proceed with removal. This is used as
  // part of the `/release` mechanism to prevent removing contracts that have
  // acquired new references since the call to `/remove`.
  'chelonia/contract/remove': function (
    this: CheloniaContext,
    contractIDs: string | string[],
    {
      confirmRemovalCallback,
      permanent
    }: {
      confirmRemovalCallback?: (contractID: string) => boolean;
      permanent?: boolean;
    } = {}
  ): Promise<void | void[]> {
    const rootState = sbp(this.config.stateSelector)
    const listOfIds = typeof contractIDs === 'string' ? [contractIDs] : contractIDs
    return Promise.all(
      listOfIds.map((contractID) => {
        // Only skip contracts already removed for good: one whose first sync
        // failed may have no entry (ephemeral), but still needs cleaning up
        if (!rootState?.contracts || rootState.contracts[contractID] === null) {
          return undefined
        }

        return queueEventOrReject(contractID, () => {
          // This allows us to double-check that the contract is meant to be
          // removed, as circumstances could have changed from the time remove
          // was called and this function is executed. For example, `/release`
          // makes a synchronous check, but processing of other events since
          // require this to be re-checked (in this case, for reference counts).
          if (confirmRemovalCallback && !confirmRemovalCallback(contractID)) {
            return
          }
          const rootState = sbp(this.config.stateSelector)
          const fkContractIDs = Array.from(
            new Set(
              Object.values((rootState[contractID] as ChelContractState)?._vm?.authorizedKeys ?? {})
                .filter((k) => {
                  return !!k.foreignKey
                })
                .map((k) => {
                  try {
                    const fkUrl = new URL(k.foreignKey!)
                    return fkUrl.pathname
                  } catch {
                    return undefined
                  }
                })
                .filter(Boolean)
            )
          )

          sbp('chelonia/private/removeImmediately', contractID, { permanent })

          if (fkContractIDs.length) {
            // Attempt to release all contracts that are being monitored for
            // foreign keys
            sbp('chelonia/contract/release', fkContractIDs, { try: true }).catch((e: unknown) => {
              console.error('[chelonia] Error attempting to release foreign key contracts', e)
            })
          }
        })
      })
    )
  },
  'chelonia/contract/retain': async function (
    this: CheloniaContext,
    contractIDs: string | string[],
    params?: { ephemeral?: boolean }
  ): Promise<void> {
    const listOfIds = typeof contractIDs === 'string' ? [contractIDs] : contractIDs
    const rootState = sbp(this.config.stateSelector)
    if (listOfIds.length === 0) return Promise.resolve()
    const checkIfDeleted = (id: string) => {
      // Contract has been permanently deleted
      if (rootState.contracts[id] === null) {
        console.error(
          '[chelonia/contract/retain] Called /retain on permanently deleted contract.',
          id
        )
        throw new ChelErrorResourceGone('Unable to retain permanently deleted contract ' + id)
      }
    }
    if (!params?.ephemeral) {
      listOfIds.forEach((id) => {
        checkIfDeleted(id)
        if (!has(rootState.contracts, id)) {
          this.config.reactiveSet(rootState.contracts, id, Object.create(null))
        }
        this.config.reactiveSet(
          rootState.contracts[id],
          'references',
          (rootState.contracts[id].references ?? 0) + 1
        )
      })
    } else {
      listOfIds.forEach((id) => {
        checkIfDeleted(id)
        if (!has(this.ephemeralReferenceCount, id)) {
          this.ephemeralReferenceCount[id] = 1
        } else {
          this.ephemeralReferenceCount[id] = this.ephemeralReferenceCount[id] + 1
        }
      })
    }
    return await sbp('chelonia/private/in/sync', listOfIds)
  },
  // the `try` parameter does not affect (ephemeral or persistent) reference
  // counts, but rather removes a contract if the reference count is zero
  // and the contract isn't being monitored for foreign keys. This parameter
  // is meant mostly for internal chelonia use, so that removing or releasing
  // a contract can also remove other contracts that this first contract
  // was monitoring.
  'chelonia/contract/release': async function (
    this: CheloniaContext,
    contractIDs: string | string[],
    params?: { ephemeral?: boolean; try?: boolean }
  ): Promise<unknown> {
    const listOfIds = typeof contractIDs === 'string' ? [contractIDs] : contractIDs
    const rootState = sbp(this.config.stateSelector)
    if (!params?.try) {
      if (!params?.ephemeral) {
        listOfIds.forEach((id) => {
          // Contract has been permanently deleted
          if (rootState.contracts[id] === null) {
            console.warn(
              '[chelonia/contract/release] Called /release on permanently deleted contract. This has no effect.',
              id
            )
            return
          }
          if (has(rootState.contracts, id) && has(rootState.contracts[id], 'references')) {
            const current = rootState.contracts[id].references
            if (current === 0) {
              console.error('[chelonia/contract/release] Invalid negative reference count for', id)
              if (process.env.CI) {
                // If running in CI, force tests to fail
                Promise.reject(new Error('Invalid negative reference count: ' + id))
              }
              throw new Error('Invalid negative reference count')
            }
            if (current <= 1) {
              this.config.reactiveDel(rootState.contracts[id], 'references')
            } else {
              this.config.reactiveSet(rootState.contracts[id], 'references', current - 1)
            }
          } else {
            console.error('[chelonia/contract/release] Invalid negative reference count for', id)
            if (process.env.CI) {
              // If running in CI, force tests to fail
              Promise.reject(new Error('Invalid negative reference count: ' + id))
            }
            throw new Error('Invalid negative reference count')
          }
        })
      } else {
        listOfIds.forEach((id) => {
          // Contract has been permanently deleted
          if (rootState.contracts[id] === null) {
            console.warn(
              '[chelonia/contract/release] Called /release on permanently deleted contract. This has no effect.',
              id
            )
            return
          }
          if (has(this.ephemeralReferenceCount, id)) {
            const current = this.ephemeralReferenceCount[id] ?? 0
            if (current <= 1) {
              delete this.ephemeralReferenceCount[id]
            } else {
              this.ephemeralReferenceCount[id] = current - 1
            }
          } else {
            console.error(
              '[chelonia/contract/release] Invalid negative ephemeral reference count for',
              id
            )
            if (process.env.CI) {
              // If running in CI, force tests to fail
              Promise.reject(new Error('Invalid negative ephemeral reference count: ' + id))
            }
            throw new Error('Invalid negative ephemeral reference count')
          }
        })
      }
    }

    // This function will be called twice. The first time, it provides a list of
    // candidate contracts to remove. The second time, it confirms that the
    // contract is safe to remove
    const boundCheckCanBeGarbageCollected = checkCanBeGarbageCollected.bind(this)
    const idsToRemove = listOfIds.filter(boundCheckCanBeGarbageCollected)
    return idsToRemove.length
      ? await sbp('chelonia/contract/remove', idsToRemove, {
        confirmRemovalCallback: boundCheckCanBeGarbageCollected
      })
      : undefined
  },
  // Higher level function to automatically retain / release a contract
  'chelonia/contract/withRetained': async function (
    this: CheloniaContext,
    contractIDs: string | string[],
    callback: () => unknown | Promise<unknown>
  ) {
    const release = (ids: string | string[]) =>
      sbp('chelonia/contract/release', ids, { ephemeral: true }).catch((e: unknown) => {
        console.error('[withRetained] Error releasing contract:', e)
      })
    const countsBefore = { ...this.ephemeralReferenceCount }
    // `retain` takes its references before its first await, so the ones it
    // took are known here even if it then rejects (e.g., a failed first sync)
    const retaining = sbp('chelonia/contract/retain', contractIDs, { ephemeral: true })
    const taken: string[] = []
    for (const [id, count] of Object.entries(this.ephemeralReferenceCount)) {
      for (let i = countsBefore[id] ?? 0; i < count; i++) taken.push(id)
    }
    try {
      await retaining
    } catch (e) {
      if (taken.length) await release(taken)
      throw e
    }
    try {
      return await callback()
    } finally {
      await release(contractIDs)
    }
  },
  'chelonia/contract/disconnect': async function (
    this: CheloniaContext,
    contractID: string,
    contractIDToDisconnect: string
  ) {
    const state = sbp(this.config.stateSelector)
    const contractState = state[contractID] as ChelContractState

    const keyIds = Object.values(contractState._vm.authorizedKeys)
      .filter((k) => {
        return (
          k._notAfterHeight == null && k.meta?.keyRequest?.contractID === contractIDToDisconnect
        )
      })
      .map((k) => k.id)

    if (!keyIds.length) return

    return await sbp('chelonia/out/keyDel', {
      contractID,
      contractName: contractState._vm.type,
      data: keyIds,
      signingKeyId: findSuitableSecretKeyId(contractState, [SPMessage.OP_KEY_DEL], ['sig'])
    })
  },
  // Helper function to deserialize an `SPMessage` from a raw string. This
  // function invokes `SPMessage.deserialize` with the correct internal
  // state, serving as a useful primitive for applications that require low-level
  // access to an `SPMessage`, whether for debugging or other purposes.
  // This selector differs from `chelonia/in/processMessage` in that this one
  // returns the SPMessage (or message head, depending on options), while
  // `chelonia/in/processMessage` takes in a state parameter and applies the
  // message to the state.
  // If one starts with a raw string with a message, `spm`, the following are
  // roughly equivalent:
  //    const state1 = sbp('chelonia/in/processMessage', spm, state)
  //    const state2 = sbp('chelonia/in/processMessage',
  //      sbp('chelonia/in/deserializeMessage', spm, { state }),
  //      state
  //    )
  // The main difference is that calling `processMessage` directly will use a
  // cloned copy of the state in the deserialization step, while manually
  // deserializing a message will not perform any cloning. However, since
  // calling `SPMessage.deserialize` should not mutate the state argument,
  // the observable behaviour should be the same.
  'chelonia/in/deserializeMessage': function (
    this: CheloniaContext,
    rawMessage: string,
    options: { headOnly?: boolean, state?: ChelContractState } = {}
  ) {
    if (options.headOnly) {
      return SPMessage.deserializeHEAD(rawMessage)
    } else {
      return SPMessage.deserialize(
        rawMessage,
        this.transientSecretKeys,
        options.state,
        this.config.unwrapMaybeEncryptedData
      )
    }
  },
  'chelonia/in/processMessage': function (
    this: CheloniaContext,
    messageOrRawMessage: SPMessage | string,
    state: ChelContractState
  ) {
    const stateCopy = cloneDeep(state)
    const message =
      typeof messageOrRawMessage === 'string'
        ? SPMessage.deserialize(
          messageOrRawMessage,
          this.transientSecretKeys,
          stateCopy,
          this.config.unwrapMaybeEncryptedData
        )
        : messageOrRawMessage
    return sbp('chelonia/private/in/processMessage', message, stateCopy)
      .then(() => stateCopy)
      .catch((e: unknown) => {
        console.warn(
          `chelonia/in/processMessage: reverting mutation ${message.description()}: ${message.serialize()}`,
          e
        )
        return state
      })
  },
  'chelonia/out/fetchResource': async function (
    this: CheloniaContext,
    cid: string,
    { code }: { code?: number } = {}
  ) {
    const parsedCID = parseCID(cid)
    if (code != null) {
      if (parsedCID.code !== code) {
        throw new Error(`Invalid CID content type. Expected ${code}, got ${parsedCID.code}`)
      }
    }
    // Note that chelonia.db/get (set) is a no-op for lightweight clients
    // This was added for consistency (processing an event also adds it to the DB)
    const local = await sbp('chelonia.db/get', cid)
    // We don't verify the CID because it's already been verified when it was set
    if (local != null) return local
    const url = `${this.config.connectionURL}/file/${cid}`
    const data = (await this.config
      .fetch(url, { signal: this.abortController.signal })
      .then(handleFetchResult('text'))) as unknown as string
    const ourHash = createCID(data, parsedCID.code)
    if (ourHash !== cid) {
      throw new Error(`expected hash ${cid}. Got: ${ourHash}`)
    }
    await sbp('chelonia.db/set', cid, data)
    return data
  },
  'chelonia/out/latestHEADInfo': function (this: CheloniaContext, contractID: string) {
    return this.config
      .fetch(`${this.config.connectionURL}/latestHEADinfo/${contractID}`, {
        cache: 'no-store',
        signal: this.abortController.signal
      })
      .then(handleFetchResult('json'))
  },
  // Resolves a registered name (e.g., a username) to a contract ID.
  // A 404 means that the name isn't registered (or a 410 that the mapping
  // was deleted), and a 400 that the name can't be registered at all
  // because it's malformed. All three are reported as `null` rather than
  // as errors; with `throwOnInvalidName` set, a 400 instead rejects with
  // ChelErrorUnexpectedHttpResponseCode (see below), while 404 and 410
  // still resolve to `null`.
  'chelonia/out/nameToContractID': async function (
    this: CheloniaContext,
    name: string,
    { throwOnInvalidName }: { throwOnInvalidName?: boolean } = {}
  ): Promise<string | null> {
    // A missing name is a caller bug, not a name the relay might reject, so
    // it's deliberately not routed through `throwOnInvalidName`: reporting
    // `nameToContractID(undefined)` as an unregistered name would hide the
    // bug from the caller.
    if (!name) {
      throw new TypeError('A name must be provided')
    }
    // The WHATWG URL parser collapses dot segments before the request is
    // sent (`/name/..` -> `/`, `/name/.` -> `/name/`), and
    // `encodeURIComponent` does not escape `.`, so these two names would
    // silently query an unrelated endpoint. They're also names no relay can
    // register, so they're handled locally as an invalid name (HTTP 400).
    if (name === '.' || name === '..') {
      if (!throwOnInvalidName) return null
      throw new ChelErrorUnexpectedHttpResponseCode(
        `400: invalid name ${name}`, { cause: 400 }
      )
    }
    const response = await this.config.fetch(
      `${this.config.connectionURL}/name/${encodeURIComponent(name)}`,
      {
        cache: 'no-store',
        signal: this.abortController.signal
      }
    )
    // 400 means the name doesn't conform to the server's name rules, so it
    // can't possibly be registered. It's reported as `null` by default
    // because callers looking up a name usually only care whether a mapping
    // exists. Set `throwOnInvalidName` to surface it as a
    // ChelErrorUnexpectedHttpResponseCode instead, e.g. to tell a user that
    // the name they typed is invalid rather than merely unknown.
    if (response.status === 400 && !throwOnInvalidName) return null
    // 404 means the name was never registered; 410 means the mapping was
    // deleted (e.g. the account was). Both are reported as `null`: from
    // the caller's perspective there simply is no current mapping, and
    // deliberately no ChelErrorResourceGone is thrown (unlike
    // handleFetchResult) because callers have no use for distinguishing
    // "gone" from "never registered".
    if (response.status === 404 || response.status === 410) return null
    if (!response.ok) {
      throw new ChelErrorUnexpectedHttpResponseCode(
        httpErrorMessage(response), { cause: response.status }
      )
    }
    // Contract IDs are CID strings and never contain whitespace, so
    // trimming guards against proxies that append newlines / BOMs. An
    // empty body is treated as an absent mapping, same as 404.
    const value = (await response.text()).trim()
    if (value === '') return null
    // A 200 whose body isn't a contract CID means we didn't talk to the
    // name endpoint at all (captive portal, transparent proxy, misrouted
    // path), so it must not be handed back as a contract ID.
    if (maybeParseCID(value)?.code !== multicodes.SHELTER_CONTRACT_DATA) {
      throw new ChelErrorUnexpected(
        `Invalid contract ID in name lookup response for ${name}`
      )
    }
    return value
  },
  'chelonia/out/deserializedHEAD': async function (
    this: CheloniaContext, hash: string, { contractID }: { contractID?: string } = {}
  ) {
    // contractID is optional because this selector could be used for looking up
    // a contractID given a hash.
    const message = await sbp('chelonia/out/fetchResource', hash, {
      code: multicodes.SHELTER_CONTRACT_DATA
    })
    const deserializedHEAD = SPMessage.deserializeHEAD(message)
    if (contractID && deserializedHEAD.contractID !== contractID) {
      throw new Error('chelonia/out/deserializedHEAD: Mismatched contract ID')
    }
    return deserializedHEAD
  },
  'chelonia/out/eventsAfter': eventsAfter,
  'chelonia/out/eventsBefore': function (
    this: CheloniaContext,
    contractID: string,
    { beforeHeight, limit, stream }: { beforeHeight: number; limit: number; stream: boolean }
  ) {
    if (limit <= 0) {
      console.error('[chelonia] invalid params error: "limit" needs to be positive integer')
    }
    const offset = Math.max(0, beforeHeight - limit + 1)
    const eventsAfterLimit = Math.min(beforeHeight + 1, limit)
    return sbp('chelonia/out/eventsAfter', contractID, {
      sinceHeight: offset,
      limit: eventsAfterLimit,
      stream
    })
  },
  'chelonia/out/eventsBetween': function (
    this: CheloniaContext,
    contractID: string,
    {
      startHash,
      endHeight = Number.POSITIVE_INFINITY,
      offset = 0,
      limit = 0,
      stream = true
    }: { startHash: string; endHeight: number; offset?: number; limit: number; stream: boolean }
  ) {
    if (offset < 0) {
      console.error(
        '[chelonia] invalid params error: "offset" needs to be positive integer or zero'
      )
      return
    }
    let reader: ReadableStreamDefaultReader<string>
    const s = new ReadableStream({
      start: async (controller) => {
        const deserializedHEAD = await sbp('chelonia/out/deserializedHEAD', startHash, { contractID })
        const startOffset = Math.max(0, deserializedHEAD.head.height - offset)
        const ourLimit = limit
          ? Math.min(endHeight - startOffset + 1, limit)
          : endHeight - startOffset + 1
        if (ourLimit < 1) {
          controller.close()
          return
        }
        reader = sbp('chelonia/out/eventsAfter', contractID, {
          sinceHeight: startOffset,
          limit: ourLimit
        }).getReader()
      },
      async pull (controller) {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
        } else {
          controller.enqueue(value)
        }
      }
    })

    if (stream) return s
    // Workaround for <https://bugs.webkit.org/show_bug.cgi?id=215485>
    return collectEventStream(s)
  },
  'chelonia/rootState': function (this: CheloniaContext) {
    return sbp(this.config.stateSelector)
  },
  'chelonia/latestContractState': async function (
    this: CheloniaContext,
    contractID: string,
    options = { forceSync: false }
  ) {
    const rootState = sbp(this.config.stateSelector)
    // return a copy of the state if we already have it, unless the only key that's in it is _volatile,
    // in which case it means we should sync the contract to get more info.
    if (rootState.contracts[contractID] === null) {
      throw new ChelErrorResourceGone('Permanently deleted contract ' + contractID)
    }
    if (
      !options.forceSync &&
      rootState[contractID] &&
      Object.keys(rootState[contractID]).some((x) => x !== '_volatile')
    ) {
      return cloneDeep(rootState[contractID])
    }
    let state = Object.create(null)
    let contractName = rootState.contracts[contractID]?.type
    const eventsStream = sbp('chelonia/out/eventsAfter', contractID, {
      sinceHeight: 0,
      sinceHash: contractID
    })
    const eventsStreamReader = eventsStream.getReader()
    if (rootState[contractID]) state._volatile = rootState[contractID]._volatile
    for (;;) {
      const { value: event, done } = await eventsStreamReader.read()
      if (done) return state
      const stateCopy = cloneDeep(state)
      try {
        await sbp(
          'chelonia/private/in/processMessage',
          SPMessage.deserialize(
            event,
            this.transientSecretKeys,
            state,
            this.config.unwrapMaybeEncryptedData
          ),
          state,
          undefined,
          contractName
        )
        if (!contractName && state._vm) {
          contractName = state._vm.type
        }
      } catch (e) {
        console.warn(
          `[chelonia] latestContractState: '${(e as Error).name}': ${(e as Error).message} processing:`,
          event,
          (e as Error).stack
        )
        if (e instanceof ChelErrorUnrecoverable) throw e
        state = stateCopy
      }
    }
  },
  'chelonia/contract/state': function (
    this: CheloniaContext,
    contractID: string,
    height?: number | null | undefined
  ) {
    const state = sbp(this.config.stateSelector)[contractID]
    const stateCopy = state && cloneDeep(state)
    if (stateCopy?._vm && height != null) {
      // Remove keys in the future
      Object.keys(stateCopy._vm.authorizedKeys).forEach((keyId) => {
        if (stateCopy._vm.authorizedKeys[keyId]._notBeforeHeight > height) {
          delete stateCopy._vm.authorizedKeys[keyId]
        }
      })
    }
    return stateCopy
  },
  'chelonia/contract/fullState': function (
    this: CheloniaContext,
    contractID: string | string[],
    key?: string,
    options?: { includeJournal?: boolean } | null
  ) {
    const { includeJournal = false } = options ?? {}
    const rootState = sbp(this.config.stateSelector)
    const stateFor = (id: string) => {
      const meta = rootState.contracts?.[id]
      // A falsy `meta` is meaningful and must be returned as-is: `null` marks
      // a permanently-deleted contract and `undefined` one that was never
      // synced. Spreading either would produce a truthy `{}`, which callers
      // (e.g. `chelonia/externalStateWait`, the external state mirror) test
      // for to decide whether there's anything to wait for or copy over.
      let cheloniaState = meta
      if (meta != null) {
        // Shallow copy: nested values (`missingDecryptionKeyIds`, the journal)
        // stay shared by reference with live state. `_journal` is re-attached
        // only when it was requested AND exists, so an opted-in caller never
        // sees an `_journal: undefined` key advertising a journal we lack.
        const { _journal, ...rest } = meta
        // Returned by reference, unlike `chelonia/journal/get`, which clones.
        cheloniaState = includeJournal && _journal !== undefined ? { ...rest, _journal } : rest
      }
      return {
        contractState: rootState[id],
        cheloniaState,
        kvState: rootState._kv?.[id],
        kvEntry: key === undefined ? undefined : rootState._kv?.[id]?.[key]
      }
    }
    if (Array.isArray(contractID)) {
      return Object.fromEntries(contractID.map((id) => [id, stateFor(id)]))
    }
    return stateFor(contractID)
  },
  // 'chelonia/out' - selectors that send data out to the server
  'chelonia/out/registerContract': async function (this: CheloniaContext, params: ChelRegParams) {
    const {
      contractName,
      keys,
      hooks,
      publishOptions,
      signingKeyId,
      actionSigningKeyId,
      actionEncryptionKeyId
    } = params
    const manifestHash = this.config.contracts.manifests[contractName]
    const contractInfo = this.manifestToContract[manifestHash]
    if (!contractInfo) throw new Error(`contract not defined: ${contractName}`)
    const signingKey = this.transientSecretKeys[signingKeyId]
    if (!signingKey) throw new Error(`Signing key ${signingKeyId} is not defined`)
    const payload = {
      type: contractName,
      keys
    } as SPOpContract
    const contractMsg = SPMessage.createV1_0({
      contractID: null,
      height: 0,
      op: [
        SPMessage.OP_CONTRACT,
        signedOutgoingDataWithRawKey<SPOpValue, object>(signingKey, payload)
      ],
      manifest: manifestHash
    })
    const contractID = contractMsg.hash()
    await sbp(
      'chelonia/private/out/publishEvent',
      contractMsg,
      params.namespaceRegistration
        ? {
            ...publishOptions,
            headers: {
              ...publishOptions?.headers,
              'shelter-namespace-registration': params.namespaceRegistration
            }
          }
        : publishOptions,
      hooks && {
        prepublish: hooks.prepublishContract,
        postpublish: hooks.postpublishContract
      }
    )
    await sbp('chelonia/private/in/sync', contractID)
    const msg = await sbp(
      actionEncryptionKeyId ? 'chelonia/out/actionEncrypted' : 'chelonia/out/actionUnencrypted',
      {
        action: contractName,
        contractID,
        data: params.data,
        signingKeyId: actionSigningKeyId ?? signingKeyId,
        encryptionKeyId: actionEncryptionKeyId,
        hooks,
        publishOptions
      }
    )
    return msg
  },
  'chelonia/out/ownResources': async function (this: CheloniaContext, contractID: string) {
    if (!contractID) {
      throw new TypeError('A contract ID must be provided')
    }

    const response = await this.config.fetch(`${this.config.connectionURL}/ownResources`, {
      method: 'GET',
      signal: this.abortController.signal,
      headers: new Headers([
        ['authorization', buildShelterAuthorizationHeader.call(this, contractID)]
      ])
    })
    if (!response.ok) {
      console.error('Unable to fetch own resources', contractID, response.status)
      throw new ChelErrorUnexpectedHttpResponseCode(
        `Unable to fetch own resources for ${contractID}: ${httpErrorMessage(response)}`,
        { cause: response.status }
      )
    }

    return response.json()
  },
  'chelonia/out/deleteContract': async function (
    this: CheloniaContext,
    contractID: string | string[],
    credentials: {
      [contractID: string]: { token?: string; billableContractID?: string };
    } = {}
  ) {
    if (!contractID) {
      throw new TypeError('A contract ID must be provided')
    }
    if (!Array.isArray(contractID)) contractID = [contractID]
    return await Promise.allSettled(
      contractID.map(async (cid) => {
        const hasCredential = has(credentials, cid)
        const hasToken = has(credentials[cid], 'token') && credentials[cid].token
        const hasBillableContractID =
          has(credentials[cid], 'billableContractID') && credentials[cid].billableContractID
        if (!hasCredential || hasToken === hasBillableContractID) {
          throw new TypeError(
            `Either a token or a billable contract ID must be provided for ${cid}`
          )
        }

        const response = await this.config.fetch(
          `${this.config.connectionURL}/deleteContract/${cid}`,
          {
            method: 'POST',
            signal: this.abortController.signal,
            headers: new Headers([
              [
                'authorization',
                hasToken
                  ? `bearer ${credentials[cid].token!.valueOf()}`
                  : buildShelterAuthorizationHeader.call(
                    this,
                      credentials[cid].billableContractID!
                  )
              ]
            ])
          }
        )
        if (!response.ok) {
          if (response.status === 404 || response.status === 410) {
            console.warn('Contract appears to have been deleted already', cid, response.status)
            return
          }
          console.error('Unable to delete contract', cid, response.status)
          throw new Error(`Unable to delete contract ${cid}: ${response.status}`)
        }
      })
    )
  },
  // all of these functions will do both the creation of the SPMessage
  // and the sending of it via 'chelonia/private/out/publishEvent'
  'chelonia/out/actionEncrypted': function (
    this: CheloniaContext,
    params: ChelActionParams
  ): Promise<SPMessage> {
    return outEncryptedOrUnencryptedAction.call(this, SPMessage.OP_ACTION_ENCRYPTED, params)
  },
  'chelonia/out/actionUnencrypted': function (
    this: CheloniaContext,
    params: ChelActionParams
  ): Promise<SPMessage> {
    return outEncryptedOrUnencryptedAction.call(this, SPMessage.OP_ACTION_UNENCRYPTED, params)
  },
  'chelonia/out/keyShare': async function (
    this: CheloniaContext,
    params: ChelKeyShareParams
  ): Promise<SPMessage> {
    const {
      atomic,
      originatingContractName,
      originatingContractID,
      contractName,
      contractID,
      data,
      hooks,
      publishOptions
    } = params
    const originatingManifestHash = this.config.contracts.manifests[originatingContractName!]
    const destinationManifestHash = this.config.contracts.manifests[contractName]
    const originatingContract = originatingContractID
      ? this.manifestToContract[originatingManifestHash]?.contract
      : undefined
    const destinationContract = this.manifestToContract[destinationManifestHash]?.contract

    if ((originatingContractID && !originatingContract) || !destinationContract) {
      throw new Error('Contract name not found')
    }

    const payload = data as SPOpKeyShare

    if (!params.signingKeyId && !params.signingKey) {
      throw new TypeError('Either signingKeyId or signingKey must be specified')
    }

    let msg = SPMessage.createV1_0({
      contractID,
      op: [
        SPMessage.OP_KEY_SHARE,
        params.signingKeyId
          ? signedOutgoingData<SPOpValue>(
            contractID,
            params.signingKeyId,
            payload,
            this.transientSecretKeys
          )
          : signedOutgoingDataWithRawKey<SPOpValue>(params.signingKey!, payload)
      ],
      manifest: destinationManifestHash
    })
    if (!atomic) {
      msg = await sbp('chelonia/private/out/publishEvent', msg, publishOptions, hooks)
    }
    return msg
  },
  'chelonia/out/keyAdd': async function (
    this: CheloniaContext,
    params: ChelKeyAddParams
  ): Promise<SPMessage | void> {
    // TODO: For foreign keys, recalculate the key id
    // TODO: Make this a noop if the key already exsits with the given permissions
    const { atomic, contractID, contractName, data, hooks, publishOptions } = params
    const manifestHash = this.config.contracts.manifests[contractName]
    const contract = this.manifestToContract[manifestHash]?.contract
    if (!contract) {
      throw new Error('Contract name not found')
    }
    const state = contract.state(contractID)

    const payload = params.skipExistingKeyCheck
      ? (data as SPOpKeyAdd)
      : (data as SPOpKeyAdd).filter((wk) => {
          const k = (isEncryptedData(wk) ? wk.valueOf() : wk) as SPKey
          if (has(state._vm.authorizedKeys, k.id)) {
            if (state._vm.authorizedKeys[k.id]._notAfterHeight == null) {
              // Can't add a key that exists
              return false
            }
          }

          return true
        })

    if (payload.length === 0) return
    let msg = SPMessage.createV1_0({
      contractID,
      op: [
        SPMessage.OP_KEY_ADD,
        signedOutgoingData<SPOpValue>(
          contractID,
          params.signingKeyId,
          payload,
          this.transientSecretKeys
        )
      ],
      manifest: manifestHash
    })
    if (!atomic) {
      msg = await sbp('chelonia/private/out/publishEvent', msg, publishOptions, hooks)
    }
    return msg
  },
  'chelonia/out/keyDel': async function (
    this: CheloniaContext,
    params: ChelKeyDelParams
  ): Promise<SPMessage> {
    const { atomic, contractID, contractName, data, hooks, publishOptions } = params
    const manifestHash = this.config.contracts.manifests[contractName]
    const contract = this.manifestToContract[manifestHash]?.contract
    if (!contract) {
      throw new Error('Contract name not found')
    }
    const state = contract.state(contractID)
    const payload = (data as SPOpKeyDel)
      .map((keyId) => {
        if (isEncryptedData(keyId)) return keyId
        if (
          !has(state._vm.authorizedKeys, keyId) ||
          state._vm.authorizedKeys[keyId]._notAfterHeight != null
        ) { return undefined }
        if (state._vm.authorizedKeys[keyId]._private) {
          return encryptedOutgoingData(
            contractID,
            state._vm.authorizedKeys[keyId]._private!,
            keyId
          )
        } else {
          return keyId
        }
      })
      .filter(Boolean)
    let msg = SPMessage.createV1_0({
      contractID,
      op: [
        SPMessage.OP_KEY_DEL,
        signedOutgoingData<SPOpValue>(
          contractID,
          params.signingKeyId,
          payload as SPOpValue,
          this.transientSecretKeys
        )
      ],
      manifest: manifestHash
    })
    if (!atomic) {
      msg = await sbp('chelonia/private/out/publishEvent', msg, publishOptions, hooks)
    }
    return msg
  },
  'chelonia/out/keyUpdate': async function (
    this: CheloniaContext,
    params: ChelKeyUpdateParams
  ): Promise<SPMessage> {
    const { atomic, contractID, contractName, data, hooks, publishOptions } = params
    const manifestHash = this.config.contracts.manifests[contractName]
    const contract = this.manifestToContract[manifestHash]?.contract
    if (!contract) {
      throw new Error('Contract name not found')
    }
    const state = contract.state(contractID)
    const payload = (data as SPOpKeyUpdate).map((key) => {
      if (isEncryptedData(key)) return key
      const { oldKeyId } = key
      if (state._vm.authorizedKeys[oldKeyId]._private) {
        return encryptedOutgoingData(contractID, state._vm.authorizedKeys[oldKeyId]._private!, key)
      } else {
        return key
      }
    })
    let msg = SPMessage.createV1_0({
      contractID,
      op: [
        SPMessage.OP_KEY_UPDATE,
        signedOutgoingData<SPOpValue>(
          contractID,
          params.signingKeyId,
          payload,
          this.transientSecretKeys
        )
      ],
      manifest: manifestHash
    })
    if (!atomic) {
      msg = await sbp('chelonia/private/out/publishEvent', msg, publishOptions, hooks)
    }
    return msg
  },
  'chelonia/out/keyRequest': async function (
    this: CheloniaContext,
    params: ChelKeyRequestParams
  ): Promise<SPMessage | null | undefined> {
    const {
      originatingContractID,
      originatingContractName,
      contractID,
      contractName,
      hooks,
      publishOptions,
      innerSigningKeyId,
      encryptionKeyId,
      innerEncryptionKeyId,
      encryptKeyRequestMetadata,
      reference,
      request,
      keyRequestResponseId,
      skipInviteAccounting
    } = params
    // `encryptKeyRequestMetadata` is optional because it could be desirable
    // sometimes to allow anyone to audit OP_KEY_REQUEST and OP_KEY_SHARE
    // operations. If `encryptKeyRequestMetadata` were always true, it would
    // be harder in these situations to see interactions between two contracts.
    const manifestHash = this.config.contracts.manifests[contractName]
    const originatingManifestHash = this.config.contracts.manifests[originatingContractName]
    const contract = this.manifestToContract[manifestHash]?.contract
    const originatingContract = this.manifestToContract[originatingManifestHash]?.contract
    if (!contract) {
      throw new Error('Contract name not found')
    }
    return await sbp('chelonia/contract/withRetained', contractID, async () => {
      const rootState = sbp(this.config.stateSelector)
      const state = contract.state(contractID)
      const originatingState = originatingContract.state(originatingContractID)

      const havePendingKeyRequest =
        Object.values(originatingState._vm.authorizedKeys).some((k: ChelContractKey) => {
          return (
            k._notAfterHeight == null &&
            k.meta?.keyRequest?.contractID === contractID &&
            state?._volatile?.pendingKeyRequests?.some(
              (pkr) => pkr.name === k.name && pkr.reference === reference
            )
          )
        })

      // If there's a pending key request for this contract, return
      // TODO: This won't work if re-using a request key using keyRequestResponseId
      // because `_volatile.pendingKeyRequests` only gets set on `OP_KEY_ADD`.
      if (havePendingKeyRequest) {
        return
      }

      let keyRequestReplyKeyS: string
      let keyAddOp: () => Promise<void>

      // NOTE: This doesn't currently check for key permissions
      if (keyRequestResponseId) {
        // Use an existing key (i.e., avoid sending OP_KEY_ADD)
        // TODO: This option currently breaks `pendingKeyRequests` due to this
        // being set on `OP_KEY_ADD`.
        if (
          !originatingState._vm.authorizedKeys[keyRequestResponseId] ||
          originatingState._vm.authorizedKeys[keyRequestResponseId]._notAfterHeight != null
        ) {
          throw new Error(`Contract ID ${originatingContractID} is missing key or it has expired: ${keyRequestResponseId}`)
        }
        if (!rootState.secretKeys[keyRequestResponseId]) {
          throw new Error('Missing secret key ID ' + keyRequestResponseId)
        }
        keyRequestReplyKeyS = rootState.secretKeys[keyRequestResponseId]
        keyAddOp = () => Promise.resolve()
      } else {
        const keyRequestReplyKey = keygen(EDWARDS25519SHA512BATCH)
        const keyRequestReplyKeyId = keyId(keyRequestReplyKey)
        const keyRequestReplyKeyP = serializeKey(keyRequestReplyKey, false)
        keyRequestReplyKeyS = serializeKey(keyRequestReplyKey, true)

        const signingKeyId = findSuitableSecretKeyId(
          originatingState,
          [SPMessage.OP_KEY_ADD],
          ['sig']
        )
        if (!signingKeyId) {
          throw new ChelErrorUnexpected(
          `Unable to send key request. Originating contract is missing a key with OP_KEY_ADD permission. contractID=${contractID} originatingContractID=${originatingContractID}`
          )
        }
        keyAddOp = () =>
          sbp('chelonia/out/keyAdd', {
            contractID: originatingContractID,
            contractName: originatingContractName,
            data: [
              {
                id: keyRequestReplyKeyId,
                name: '#krrk-' + keyRequestReplyKeyId,
                purpose: ['sig'],
                ringLevel: Number.MAX_SAFE_INTEGER,
                permissions:
                params.permissions === '*'
                  ? '*'
                  : Array.isArray(params.permissions)
                    ? [...params.permissions, SPMessage.OP_KEY_SHARE]
                    : [SPMessage.OP_KEY_SHARE],
                allowedActions: params.allowedActions,
                meta: {
                  private: {
                    content: encryptedOutgoingData(
                      originatingContractID,
                      encryptionKeyId,
                      keyRequestReplyKeyS
                    ),
                    shareable: false
                  },
                  keyRequest: {
                    ...(reference && {
                      reference: encryptKeyRequestMetadata
                        ? encryptedOutgoingData(originatingContractID, encryptionKeyId, reference)
                        : reference
                    }),
                    contractID: encryptKeyRequestMetadata
                      ? encryptedOutgoingData(originatingContractID, encryptionKeyId, contractID)
                      : contractID
                  }
                },
                data: keyRequestReplyKeyP
              }
            ],
            signingKeyId
          }).catch((e: Error) => {
            console.error(
            `[chelonia] Error sending OP_KEY_ADD for ${originatingContractID} during key request to ${contractID}`,
            e
            )
            throw e
          })
      }
      const payload = {
        contractID: originatingContractID,
        height: rootState.contracts[originatingContractID].height,
        replyWith: signedOutgoingData(
          originatingContractID,
          innerSigningKeyId,
          {
            encryptionKeyId,
            responseKey: encryptedOutgoingData(
              contractID,
              innerEncryptionKeyId,
              keyRequestReplyKeyS
            )
          },
          this.transientSecretKeys
        ),
        request: request ?? '*'
      } as ProtoSPOpKeyRequestInnerV2
      let msg = SPMessage.createV1_0({
        contractID,
        op: [
          SPMessage.OP_KEY_REQUEST,
          signedOutgoingData<SPOpValue>(
            contractID,
            params.signingKeyId,
            {
              ...(skipInviteAccounting && { skipInviteAccounting: true }),
              innerData: encryptKeyRequestMetadata
                ? encryptedOutgoingData(contractID, innerEncryptionKeyId, payload)
                : payload
            },
            this.transientSecretKeys
          )
        ],
        manifest: manifestHash
      })
      msg = await sbp('chelonia/private/out/publishEvent', msg, publishOptions, {
        ...hooks,
        // We ensure that both messages are placed into the publish queue
        prepublish: (...args: unknown[]) => {
          return keyAddOp().then(() =>
            (hooks?.prepublish as unknown as undefined | { (...args: unknown[]): void })?.(...args)
          )
        }
      })
      return msg
    })
  },
  'chelonia/out/keyRequestResponse': async function (
    this: CheloniaContext,
    params: ChelKeyRequestResponseParams
  ): Promise<SPMessage> {
    const { atomic, contractID, contractName, data, hooks, publishOptions } = params
    const manifestHash = this.config.contracts.manifests[contractName]
    const contract = this.manifestToContract[manifestHash]?.contract
    if (!contract) {
      throw new Error('Contract name not found')
    }
    const payload = data
    let message = SPMessage.createV1_0({
      contractID,
      op: [
        SPMessage.OP_KEY_REQUEST_SEEN,
        signedOutgoingData<SPOpValue>(
          contractID,
          params.signingKeyId,
          payload,
          this.transientSecretKeys
        )
      ],
      manifest: manifestHash
    })
    if (!atomic) {
      message = await sbp('chelonia/private/out/publishEvent', message, publishOptions, hooks)
    }
    return message
  },
  'chelonia/out/atomic': async function (
    this: CheloniaContext,
    params: ChelAtomicParams
  ): Promise<SPMessage> {
    const { contractID, contractName, data, hooks, publishOptions } = params
    const manifestHash = this.config.contracts.manifests[contractName]
    const contract = this.manifestToContract[manifestHash]?.contract
    if (!contract) {
      throw new Error('Contract name not found')
    }
    const payload = (
      await Promise.all(
        data.map(([selector, opParams]) => {
          if (
            ![
              'chelonia/out/actionEncrypted',
              'chelonia/out/actionUnencrypted',
              'chelonia/out/keyAdd',
              'chelonia/out/keyDel',
              'chelonia/out/keyUpdate',
              'chelonia/out/keyRequestResponse',
              'chelonia/out/keyShare'
            ].includes(selector)
          ) {
            throw new Error('Selector not allowed in OP_ATOMIC: ' + selector)
          }
          return sbp(selector, {
            ...opParams,
            ...params,
            data: (opParams as ChelActionParams).data,
            atomic: true
          })
        })
      )
    )
      .flat()
      .filter(Boolean)
      .map((msg) => {
        return [msg.opType(), msg.opValue()]
      })
    let msg = SPMessage.createV1_0({
      contractID,
      op: [
        SPMessage.OP_ATOMIC,
        signedOutgoingData<SPOpValue>(
          contractID,
          params.signingKeyId,
          payload as SPOpValue,
          this.transientSecretKeys
        )
      ],
      manifest: manifestHash
    })
    msg = await sbp('chelonia/private/out/publishEvent', msg, publishOptions, hooks)
    return msg
  },
  'chelonia/out/protocolUpgrade': async function () {},
  'chelonia/out/propSet': async function () {},
  'chelonia/out/propDel': async function () {},
  'chelonia/out/encryptedOrUnencryptedPubMessage': function (
    this: CheloniaContext,
    {
      contractID,
      innerSigningKeyId,
      encryptionKeyId,
      signingKeyId,
      data
    }: {
      contractID: string;
      innerSigningKeyId?: string | null | undefined;
      encryptionKeyId?: string | null | undefined;
      signingKeyId: string;
      data: JSONType;
    }
  ) {
    const serializedData = outputEncryptedOrUnencryptedMessage.call(this, {
      contractID,
      innerSigningKeyId,
      encryptionKeyId,
      signingKeyId,
      data
    })
    this.pubsub.pub(contractID, serializedData)
  },
  // Note: This is a bare-bones function designed for precise control. In many
  // situations, the `chelonia/kv/queuedSet` selector (in chelonia-utils.js)
  // will be simpler and more appropriate to use.
  // In most situations, you want to use some queuing strategy (which this
  // selector doesn't provide) alongside writing to the KV store. Therefore, as
  // a general rule, you shouldn't be calling this selector directly unless
  // you're building a utility library or if you have very specific needs. In
  // this case, see if `chelonia/kv/queuedSet` covers your needs.
  // With `data` undefined, the current value is fetched first and
  // `onconflict` computes what to write.
  // On a 409 (the value wasn't signed with the contract's current height),
  // this selector may sync the contract before retrying. So, it must not be
  // awaited from inside that contract's internal queue (e.g., in a side
  // effect), as that would deadlock.
  'chelonia/kv/set': async function (
    this: CheloniaContext,
    contractID: string,
    key: string,
    data: JSONType | undefined,
    {
      ifMatch,
      innerSigningKeyId,
      encryptionKeyId,
      signingKeyId,
      maxAttempts,
      heightWaitMs,
      allowUnverifiedConflict,
      onconflict,
      signal: callerSignal
    }: {
      ifMatch?: string;
      innerSigningKeyId?: string | null | undefined;
      encryptionKeyId?: string | null | undefined;
      signingKeyId: string;
      maxAttempts?: number | null | undefined;
      // How long a conflict value stamped ahead of the local contract may
      // wait for the contract to reach its height; also bounds the wait
      // after a `409` (stale height stamp)
      heightWaitMs?: number | null | undefined;
      // Give `onconflict` values that can't be verified instead of failing
      allowUnverifiedConflict?: boolean;
      onconflict?: ChelKvOnConflictCallback | null | undefined;
      signal?: AbortSignal | null;
    }
  ) {
    const label = `set: ${contractID}::${key}`
    assertIntegerOption('maxAttempts', maxAttempts, 1, label, TypeError)
    if (heightWaitMs != null && !(Number.isFinite(heightWaitMs) && heightWaitMs >= 0)) {
      throw new TypeError(`[chelonia/kv] ${label}: \`heightWaitMs\` must be a finite number >= 0`)
    }
    if (onconflict != null && typeof onconflict !== 'function') {
      throw new TypeError(`[chelonia/kv] ${label}: \`onconflict\` must be a function`)
    }
    if (data === undefined && typeof onconflict !== 'function') {
      throw new TypeError(
        `[chelonia/kv] ${label}: \`onconflict\` is required when \`data\` is undefined`
      )
    }
    let attemptsLeft = maxAttempts ?? 3
    let staleStampRetries = 0
    let syncedAfterConflict = false
    const url = kvUrl(this, contractID, key)
    const signal = sessionSignal(this, callerSignal)
    const get = () => fetchKv(this, url, contractID, signal)
    const isPreconditionFailed = (response: Response) => response.status === 412
    const conflictError = (
      reason: KvMaxAttemptsReason, value: KvServerValue | null | undefined, response: Response
    ) => kvMaxAttemptsError(label, reason, conflictCause(value ?? undefined, response))
    let recoveryGetDone = false
    // A 412 with neither body nor etag can't be retried as is: `recover` allows one
    // GET per call to fetch both. `wait` gives an ahead value one chance to verify.
    const readServerValue = async (
      response: Response,
      { recover = false, wait = false } = {}
    ): Promise<KvServerValue> => {
      const etag = responseEtag(response)
      const text = response.ok || isPreconditionFailed(response) ? await response.text() : ''
      if (recover && !text && !etag && !recoveryGetDone) {
        recoveryGetDone = true
        const recovered = await get()
        if (recovered.ok) return readServerValue(recovered, { wait })
        // A 404 or 410 just means the key is absent
        if (recovered.status !== 404 && recovered.status !== 410) {
          throw unexpectedKvResponse(label, 'GET', recovered)
        }
      }
      if (!text && !response.ok) return { status: 'absent', etag, httpStatus: response.status }
      const body = JSON.parse(text)
      conflictBody = body
      let value = classifyKvValue<JSONType>(this, contractID, key, body)
      if (value.status === 'ahead' && wait && !allowUnverifiedConflict) {
        await waitForHeight(this, contractID, value.requiredHeight, {
          timeoutMs: heightWaitMs ?? undefined, signal
        })
        value = classifyKvValue<JSONType>(this, contractID, key, body)
      }
      return { ...value, etag, httpStatus: response.status }
    }
    // A conflict value that can't be read (not JSON) is `null`; a final
    // conflict's is unknown (`undefined`) when reading it fails otherwise
    const readConflict = async (
      response: Response,
      { recover = false, wait = false, final = false } = {}
    ) => {
      try {
        return await readServerValue(response, { recover, wait })
      } catch (e) {
        if (signal.aborted) throw abortReason(signal)
        if (e instanceof SyntaxError) return null
        if (!final) throw e
        return undefined
      }
    }
    const verified = <T extends KvServerValue | null | undefined>(value: T): T => {
      const error = allowUnverifiedConflict || !value
        ? null
        : unverifiedError(this, contractID, key, value)
      if (error) throw error
      return value
    }
    const resolveConflict = async (read: KvServerValue, status: number) => {
      // A present value decodes against the contract state it was read with,
      // which a resync (e.g. during the backoff) replaces: decode it again
      let value = read
      if (read.status === 'present') {
        await resyncEnded()
        value = verified({
          ...classifyKvValue<JSONType>(this, contractID, key, conflictBody),
          etag: read.etag,
          httpStatus: read.httpStatus
        })
      }
      const unverified = () => unverifiedError(this, contractID, key, value)
      const serverValue: KvConflictServerValue = value.status === 'present'
        ? { currentStatus: 'present', currentValue: value.parsed }
        : value.status === 'ahead'
          ? { currentStatus: 'ahead', currentValue: undefined, requiredHeight: value.requiredHeight }
          : { currentStatus: value.status, currentValue: undefined }
      const result = await onconflict!({
        contractID,
        key,
        failedData: data,
        status,
        etag: value.etag,
        ...serverValue,
        get currentData () {
          const error = unverified()
          if (error) throw error
          return serverValue.currentValue?.data
        }
      })
      if (!result) return false
      // Undefined `data` would start over with the fetch-first GET, without end
      if (!Array.isArray(result) || result[0] === undefined) {
        throw new TypeError(
          `[chelonia/kv] ${label}: \`onconflict\` must return [data, etag] or false ` +
          "(data can't be undefined)"
        )
      }
      ;[data, ifMatch] = result
      return true
    }
    // The server's height is at least that of the value it stores (unverified)
    const storedHeight = async (response: Response) => {
      try {
        return readHeightStamp(JSON.parse(await response.text()))
      } catch {
        if (signal.aborted) throw abortReason(signal)
        return 0
      }
    }
    // The contract's keys are in local state, and no resync is replacing them
    const ready = () => {
      const state = sbp(this.config.stateSelector)[contractID]
      return !!state?._vm && !state._volatile?.resyncing
    }
    // A resync removes the contract's keys and height, then replays its events
    // into a new state object: until it ends, signing fails, and so does
    // decoding a value read before it. Waits up to `heightWaitMs` for it to end
    const resyncEnded = async () => {
      if (this.currentSyncs[contractID]) loadedOrSynced = true
      return ready() || ((await waitForSyncEnd(this, contractID, {
        timeoutMs: heightWaitMs ?? undefined, signal
      })) && ready())
    }
    // A lower bound of the server's contract height
    const heightAtCall = localHeight(this, contractID) ?? 0
    // Whether the contract was in local state at the call, or a sync of it ran
    // since: if neither, a missing state is not a sync's doing
    let loadedOrSynced = !!sbp(this.config.stateSelector)[contractID]?._vm
    // The body of the last value read (`readServerValue`)
    let conflictBody: unknown

    try {
      for (;;) {
        if (data === undefined) {
          const response = await get()
          if (!response.ok && response.status !== 404 && response.status !== 410) {
            throw unexpectedKvResponse(label, 'GET', response)
          }
          // Read like a non-final 412: nothing to merge with a value that can't be read
          const value = verified(await readConflict(response, { wait: true }))
          if (!value) throw conflictError('unreadable', value, response)
          if (await resolveConflict(value, response.status)) continue
          return { etag: null }
        }
        if (!(await resyncEnded())) {
          // Not loaded, or removed but not by a sync (a resync keeps the state object, a
          // release doesn't): a height error's remedy (a sync) would subscribe to it
          const removedBySync = loadedOrSynced && !!sbp(this.config.stateSelector)[contractID]
          if (!removedBySync && !this.currentSyncs[contractID]) {
            throw new ChelErrorKvUpdateInvalid(
              `[chelonia/kv] ${label}: ${contractID} is not in local state`
            )
          }
          throw heightAheadError(this, contractID, key, {
            requiredHeight: heightAtCall, exact: false, etag: ifMatch ?? null, httpStatus: 0
          }, { syncing: !!this.currentSyncs[contractID] })
        }
        // A release or a resync can run during the await above: check again before signing
        if (!ready()) continue
        // The stamp is the registry height: without one, the server would reject it
        if (localHeight(this, contractID) === undefined) {
          throw heightAheadError(this, contractID, key, {
            requiredHeight: heightAtCall, exact: false, etag: ifMatch ?? null, httpStatus: 0
          }, { syncing: !!this.currentSyncs[contractID] })
        }
        const message = outputEncryptedOrUnencryptedMessage.call(this, {
          contractID, innerSigningKeyId, encryptionKeyId, signingKeyId, data, meta: key
        })
        const response = await kvRequest(this, url, {
          headers: new Headers([
            ['authorization', buildShelterAuthorizationHeader.call(this, contractID)],
            ['if-match', ifMatch || '""']
          ]),
          method: 'POST',
          body: JSON.stringify(message),
          signal
        })
        if (response.ok) return { etag: responseEtag(response) }
        // A stale height stamp: the same write, signed at the server's height, is accepted
        if (response.status === 409) {
          const requiredHeight = Math.max(Number(message.height) + 1, await storedHeight(response))
          const cause = {
            requiredHeight, exact: false, etag: responseEtag(response), httpStatus: 409
          }
          if (++staleStampRetries > MAX_STALE_STAMP_RETRIES) {
            throw heightAheadError(this, contractID, key, cause, {
              resigns: MAX_STALE_STAMP_RETRIES
            })
          }
          // A 409 means that the value wasn't signed with the contract's
          // current height: some events haven't reached us. Only contracts that
          // Chelonia wants are synced, as syncing subscribes to a contract.
          if (!syncedAfterConflict) {
            const instance = this._instance
            const globalSignal = this.abortController.signal
            let synced = false
            // Unless an event reaching the required height arrived meanwhile
            const sync = syncIfBehind.call(this, contractID, requiredHeight, () => {
              synced = true
            }, signal).finally(() => {
              // Like publishing, re-subscribe to the contract if the pubsub
              // client lost it, also if an abort ended the wait for the sync.
              // Not during or after a reset (which aborts `globalSignal` first).
              if (
                synced && this.pubsub && instance === this._instance && !globalSignal.aborted
              ) {
                reconcilePubsub.call(this, 'kv/set')
              }
            })
            try {
              // An abort ends the wait at once but not the sync, which other
              // work queued for the contract may be waiting for
              await raceAbort(sync, signal)
            } catch (e) {
              if (signal.aborted) throw abortReason(signal)
              console.warn(
                `[kv/set] Error syncing ${contractID} after a conflict setting ${key}; retrying anyway: ${(e as Error)?.message || e}`
              )
            }
            syncedAfterConflict = synced
          }
          if (!(await waitForHeightAfterSync(this, contractID, requiredHeight, {
            timeoutMs: heightWaitMs ?? undefined, signal
          }))) {
            throw heightAheadError(this, contractID, key, cause, {
              syncing: !!this.currentSyncs[contractID]
            })
          }
          // `requiredHeight` is only a lower bound: let a burst of events
          // settle before each re-sign after the first
          if (staleStampRetries > 1) await abortableDelay(randomIntFromRange(250, 500), signal)
          continue
        }
        if (!isPreconditionFailed(response)) throw unexpectedKvResponse(label, 'POST', response)
        if (typeof onconflict !== 'function') {
          throw conflictError(
            'no-onconflict', await readConflict(response, { final: true }), response
          )
        }
        const final = --attemptsLeft <= 0
        const value = verified(await readConflict(response, { recover: true, wait: !final, final }))
        // Nothing to merge with a value that can't be read
        if (value === null) throw conflictError('unreadable', value, response)
        if (final || !value) throw conflictError('attempts', value, response)
        await abortableDelay(randomIntFromRange(0, 1500), signal)
        if (!(await resolveConflict(value, response.status))) return { etag: null }
      }
    } finally {
      signal._cleanup?.()
    }
  },
  'chelonia/kv/get': async function (
    this: CheloniaContext,
    contractID: string,
    key: string,
    options?: { signal?: AbortSignal | null } | null
  ): Promise<ChelKvGetResult | null> {
    const label = `get: ${contractID}::${key}`
    // Aborted by `signal` or by `chelonia/reset`, also while the body downloads
    const signal = sessionSignal(this, options?.signal)
    let response: Response
    let body: unknown
    try {
      response = await fetchKv(this, kvUrl(this, contractID, key), contractID, signal)
      if (response.ok) {
        body = await response.json().catch((e: unknown) => {
          // An aborted body errors with the abort reason as is too (see `kvRequest`)
          if (signal.aborted) throw abortReason(signal)
          if (!(e instanceof SyntaxError)) throw e
          throw new ChelErrorUnexpected(
            `[chelonia/kv] ${label}: GET returned a body that isn't JSON`, { cause: e }
          )
        })
      }
    } finally {
      signal._cleanup?.()
    }
    if (response.status === 404) {
      return null
    }
    if (!response.ok) throw unexpectedKvResponse(label, 'GET', response)
    const etag = responseEtag(response)
    const value: KvServerValue = {
      ...classifyKvValue<JSONType>(this, contractID, key, body),
      etag,
      httpStatus: response.status
    }
    if (value.status !== 'present') throw unverifiedError(this, contractID, key, value)
    const parsed = value.parsed
    // Attach `etag` in place rather than spreading: `parsed` exposes
    // `data` / `encryptionKeyId` / `innerSigningKeyId` / etc. as
    // accessors that force eager unwrap (and throw on decryption
    // failure) — spreading would materialise them synchronously here,
    // changing the failure mode for callers that only need headers and
    // collapsing the laziness `parseEncryptedOrUnencryptedMessage` is
    // designed for.
    Object.defineProperty(parsed, 'etag', {
      value: etag,
      enumerable: true,
      writable: true,
      configurable: true
    })
    return parsed as ChelKvGetResult
  },
  // To set filters for a contract, call with `filter` set to an array of KV
  // keys to receive updates for over the WebSocket. An empty array means that
  // no KV updates will be sent.
  // Calling with a single argument (the contract ID) will remove filters,
  // meaning that KV updates will be sent for _any_ KV key.
  // The last call takes precedence, so, for example, calling with filter
  // set to `['foo', 'bar']` and then with `['baz']` means that KV updates will
  // be received for `baz` only, not for `foo`, `bar` or any other keys.
  'chelonia/kv/setFilter': function (this: CheloniaContext, contractID: string, filter?: string[]) {
    if (!this.pubsub) return
    this.pubsub.setKvFilter(contractID, filter)
  },
  'chelonia/parseEncryptedOrUnencryptedDetachedMessage': function (
    this: CheloniaContext,
    {
      contractID,
      serializedData,
      meta
    }: {
      contractID: string;
      serializedData: RawSignedData<{ height: string }>;
      meta?: string | null | undefined;
    }
  ) {
    return parseEncryptedOrUnencryptedMessage(this, {
      contractID,
      serializedData,
      meta
    })
  }
}) as string[]

function contractNameFromAction (action: string): string {
  const regexResult = ACTION_REGEX.exec(action)
  const contractName = regexResult?.[2]
  if (!contractName) throw new Error(`Poorly named action '${action}': missing contract name.`)
  return contractName
}

function outputEncryptedOrUnencryptedMessage (
  this: CheloniaContext,
  {
    contractID,
    innerSigningKeyId,
    encryptionKeyId,
    signingKeyId,
    data,
    meta
  }: {
    contractID: string;
    innerSigningKeyId?: string | null | undefined;
    encryptionKeyId?: string | null | undefined;
    signingKeyId: string;
    data: JSONType;
    meta?: string | null | undefined;
  }
) {
  const state = sbp(this.config.stateSelector)[contractID]
  const signedMessage = innerSigningKeyId
    ? state._vm.authorizedKeys[innerSigningKeyId] &&
      state._vm.authorizedKeys[innerSigningKeyId]?._notAfterHeight == null
      ? signedOutgoingData(contractID, innerSigningKeyId, data, this.transientSecretKeys)
      : signedOutgoingDataWithRawKey(this.transientSecretKeys[innerSigningKeyId], data)
    : data
  const payload = !encryptionKeyId
    ? signedMessage
    : encryptedOutgoingData(contractID, encryptionKeyId, signedMessage)
  const message = signedOutgoingData(contractID, signingKeyId, payload, this.transientSecretKeys)
  const rootState = sbp(this.config.stateSelector)
  const height = String(rootState.contracts[contractID].height)
  const serializedData = { ...message.serialize((meta ?? '') + height), height }
  return serializedData
}

// `label` is `<selector>: <contractID>::<key>`
const unexpectedKvResponse = (label: string, method: 'GET' | 'POST', response: Response) =>
  new ChelErrorUnexpectedHttpResponseCode(
    `[chelonia/kv] ${label}: ${method} failed with ${httpErrorMessage(response)}`,
    { cause: response.status }
  )

const responseEtag = (response: Response): string | null =>
  response.headers.get('x-cid') || response.headers.get('etag')

const kvUrl = (ctx: CheloniaContext, contractID: string, key: string) =>
  `${ctx.config.connectionURL}/kv/${encodeURIComponent(contractID)}/${encodeURIComponent(key)}`

// `fetch` rejects with the abort reason as is, even one that isn't an `Error`
const kvRequest = (
  ctx: CheloniaContext,
  url: string,
  init: { headers: Headers; method?: string; body?: string; signal: AbortSignal }
): Promise<Response> => ctx.config.fetch(url, init).catch((e: unknown) => {
  throw init.signal.aborted ? abortReason(init.signal) : e
})

const fetchKv = (ctx: CheloniaContext, url: string, contractID: string, signal: AbortSignal) =>
  kvRequest(ctx, url, {
    headers: new Headers([['authorization', buildShelterAuthorizationHeader.call(ctx, contractID)]]),
    signal
  })

// For values that can't be verified yet (ahead) or ever (malformed)
function unverifiedError (
  ctx: CheloniaContext, contractID: string, key: string, value: KvServerValue | undefined
): Error | null {
  if (value?.status === 'malformed') return value.error
  if (value?.status !== 'ahead') return null
  const { requiredHeight, etag, httpStatus } = value
  return heightAheadError(ctx, contractID, key, { requiredHeight, exact: true, etag, httpStatus })
}

// Only what the last 412 (or, without `data`, a GET whose body isn't JSON) revealed;
// fields that couldn't be read are omitted
function conflictCause (value: KvServerValue | undefined, response: Response): KvConflictCause {
  if (!value) return { etag: responseEtag(response) }
  const { etag } = value
  if (value.status === 'absent') return { currentStatus: 'absent', currentData: undefined, etag }
  if (value.status === 'ahead') {
    return { currentStatus: 'ahead', requiredHeight: value.requiredHeight, etag }
  }
  if (value.status === 'malformed') return { currentStatus: 'malformed', etag }
  try {
    return { currentStatus: 'present', currentData: value.parsed.data, etag }
  } catch {}
  return { etag }
}

// Only a value stamped at or below the local height can be verified (lazily, on `.data`)
function classifyKvValue<T> (
  ctx: CheloniaContext,
  contractID: string,
  key: string,
  serializedData: unknown
): ClassifiedKvValue<T> {
  let height: number
  try {
    // Keeps the cause a malformed-stamp error: older guards that walk `.cause`
    // would read `ChelErrorInvalidMessageHeight` as "sync and retry"
    height = readHeightStamp(serializedData, ChelErrorKvHeightMalformed)
  } catch (e) {
    return {
      status: 'malformed',
      error: new ChelErrorKvHeightMalformed(
        `[chelonia/kv] ${contractID}::${key} has an invalid height stamp`, { cause: e }
      )
    }
  }
  const local = localHeight(ctx, contractID)
  if (local === undefined || height > local) return { status: 'ahead', requiredHeight: height }
  return {
    status: 'present',
    parsed: parseEncryptedOrUnencryptedMessage<T>(ctx, {
      contractID,
      serializedData: serializedData as RawSignedData<{ height: string }>,
      meta: key
    })
  }
}

function parseEncryptedOrUnencryptedMessage<T> (
  ctx: CheloniaContext,
  {
    contractID,
    serializedData,
    meta
  }: {
    contractID: string;
    serializedData: RawSignedData<{ height: string }>;
    meta?: string | null | undefined;
  }
): ParsedEncryptedOrUnencryptedMessage<T> {
  if (!serializedData) {
    throw new TypeError(
      '[chelonia] parseEncryptedOrUnencryptedMessage: serializedData is required'
    )
  }
  const state = sbp(ctx.config.stateSelector)[contractID]
  const numericHeight = readHeightStamp(serializedData)
  const rootState = sbp(ctx.config.stateSelector)
  const currentHeight = rootState.contracts[contractID].height
  if (!(numericHeight <= currentHeight)) {
    throw new ChelErrorInvalidMessageHeight(
      `[chelonia] parseEncryptedOrUnencryptedMessage: Invalid height ${serializedData.height}; it must be between 0 and ${currentHeight}`
    )
  }

  // Additional data used for verification
  const aad = (meta ?? '') + serializedData.height

  const v = signedIncomingData<T | EncryptedData<T>, T>(
    contractID,
    state,
    serializedData,
    numericHeight,
    aad,
    (message) => {
      return maybeEncryptedIncomingData<T>(
        contractID,
        state,
        message,
        numericHeight,
        ctx.transientSecretKeys,
        aad,
        undefined
      )
    }
  )

  // Cached values
  let encryptionKeyId: string | null
  let innerSigningKeyId: string | null

  // Lazy unwrap function
  // We don't use `unwrapMaybeEncryptedData`, which would almost do the same,
  // because it swallows decryption errors, which we want to propagate to
  // consumers of the KV API.
  const unwrap = (() => {
    let result: [T] | [undefined, unknown]

    return (): T => {
      if (!result) {
        try {
          let unwrapped: unknown
          // First, we unwrap the signed data
          unwrapped = v.valueOf() as T | EncryptedData<T>
          // If this is encrypted data, attempt decryption
          if (isEncryptedData(unwrapped)) {
            encryptionKeyId = unwrapped.encryptionKeyId
            unwrapped = unwrapped.valueOf()

            // There could be inner signed data (inner signatures), so we unwrap
            // that too
            if (isSignedData(unwrapped)) {
              innerSigningKeyId = unwrapped.signingKeyId
              unwrapped = unwrapped.valueOf()
            } else {
              innerSigningKeyId = null
            }
          } else {
            encryptionKeyId = null
            innerSigningKeyId = null
          }
          result = [unwrapped as T]
        } catch (e) {
          result = [undefined, e]
        }
      }

      if (result.length === 2) {
        throw result[1]
      }
      return result[0]
    }
  })()

  const result = {
    get contractID () {
      return contractID
    },
    get innerSigningKeyId () {
      if (innerSigningKeyId === undefined) {
        try {
          unwrap()
        } catch {
          // We're not interested in an error, that'd only be for the 'data'
          // accessor.
        }
      }
      return innerSigningKeyId
    },
    get encryptionKeyId () {
      if (encryptionKeyId === undefined) {
        try {
          unwrap()
        } catch {
          // We're not interested in an error, that'd only be for the 'data'
          // accessor.
        }
      }
      return encryptionKeyId
    },
    get signingKeyId () {
      return v.signingKeyId
    },
    get data () {
      return unwrap()
    },
    get signingContractID () {
      return getContractIDfromKeyId(contractID, result.signingKeyId, state)
    },
    get innerSigningContractID () {
      return getContractIDfromKeyId(contractID, result.innerSigningKeyId, state)
    }
  }

  return result
}

async function outEncryptedOrUnencryptedAction (
  this: CheloniaContext,
  opType: 'ae' | 'au',
  params: ChelActionParams
) {
  const { atomic, action, contractID, data, hooks, publishOptions } = params
  const contractName = contractNameFromAction(action)
  const manifestHash = this.config.contracts.manifests[contractName]
  const { contract } = this.manifestToContract[manifestHash]
  const state = contract.state(contractID)
  const meta = await contract.metadata.create()
  const unencMessage = { action, data, meta } as SPOpActionUnencrypted
  const signedMessage = params.innerSigningKeyId
    ? state._vm.authorizedKeys[params.innerSigningKeyId] &&
      state._vm.authorizedKeys[params.innerSigningKeyId]?._notAfterHeight == null
      ? signedOutgoingData(
        contractID,
        params.innerSigningKeyId,
        unencMessage,
        this.transientSecretKeys
      )
      : signedOutgoingDataWithRawKey(
        this.transientSecretKeys[params.innerSigningKeyId],
        unencMessage
      )
    : unencMessage
  if (opType === SPMessage.OP_ACTION_ENCRYPTED && !params.encryptionKeyId) {
    throw new Error('OP_ACTION_ENCRYPTED requires an encryption key ID be given')
  }
  if (params.encryptionKey) {
    if (params.encryptionKeyId !== keyId(params.encryptionKey)) {
      throw new Error('OP_ACTION_ENCRYPTED raw encryption key does not match encryptionKeyId')
    }
  }

  const payload =
    opType === SPMessage.OP_ACTION_UNENCRYPTED
      ? signedMessage
      : params.encryptionKey
        ? encryptedOutgoingDataWithRawKey(params.encryptionKey, signedMessage)
        : encryptedOutgoingData(contractID, params.encryptionKeyId!, signedMessage)
  let message = SPMessage.createV1_0({
    contractID,
    op: [
      opType,
      signedOutgoingData(
        contractID,
        params.signingKeyId,
        payload as SPOpValue,
        this.transientSecretKeys
      )
    ],
    manifest: manifestHash
  })
  if (!atomic) {
    message = await sbp('chelonia/private/out/publishEvent', message, publishOptions, hooks)
  }
  return message
}

// The gettersProxy is what makes Vue-like getters possible. In other words,
// we want to make sure that the getter functions that we defined in each
// contract get passed the 'state' when a getter is accessed.
// We pass in the state by creating a Proxy object that does it for us.
// This allows us to maintain compatibility with Vue.js and integrate
// the contract getters into the Vue-facing getters.
// For this to work, other getters need to be implemented relative to a
// 'current' getter that returns the state itself. For example:
// ```
// {
//   currentMailboxState: (state) => state, // In the contract
//   currentMailboxState: (state) => state[state.currentMailboxId], // In the app
//   lastMessage: (state, getters) => // Shared getter for both app and contract
//     getters.currentMailboxState.messages.slice(-1).pop()
// }
// ```
function gettersProxy<T extends object, K extends keyof T> (
  state: ChelContractState,
  getters: Record<K, (state: ChelContractState, obj: T) => T[K]>
) {
  const proxyGetters: T = new Proxy<T>({} as unknown as T, {
    get (_target, prop) {
      return getters[prop as K](state, proxyGetters)
    }
  })
  return { getters: proxyGetters }
}

sbp('sbp/domains/lock', ['chelonia'])
