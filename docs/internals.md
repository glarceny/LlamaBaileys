# Internals

How the library is put together. Paths are relative to `lib/`.

## Socket layers

`Socket/index.js` exports `makeWASocket`, which merges your config over
`DEFAULT_CONNECTION_CONFIG` and calls `makeCommunitiesSocket`. Each file adds a
feature area and spreads the previous socket:

```text
makeSocket              Socket/socket.js       transport, noise handshake, pairing, queries
  makeChatsSocket       Socket/chats.js        app state, privacy, profile, presence, init queries
    makeGroupsSocket    Socket/groups.js       group IQs
      makeNewsletterSocket Socket/newsletter.js  channel MEX queries
        makeMessagesSocket Socket/messages-send.js  encryption, relayMessage, sendMessage
          makeMessagesRecvSocket Socket/messages-recv.js  receive pipeline, receipts, retries, calls
            makeBusinessSocket Socket/business.js  catalog, products, profile
              makeCommunitiesSocket Socket/communities.js  communities
```

(Indented = calls into.) The returned object contains every layer's methods,
for example `sock.sendMessage`, `sock.groupMetadata`,
`sock.newsletterCreate`, `sock.getCatalog` and `sock.requestPairingCode`.

### The raw socket

`Socket/socket.js`:

- opens the WebSocket (`Socket/Client/websocket.js`, using the global
  `WebSocket` or the `ws` peer),
- performs the Noise handshake (`Utils/noise-handler.js`),
- sends/receives binary nodes (`WABinary/encode.js` / `decode.js`),
- dispatches stanzas by callback tag (`CB:<tag>,<attr>:<value>,<child>`),
- handles pairing (QR refs, pairing code, `pair-success`),
- keeps the connection alive with pings,
- runs the offline batch catch-up,
- exposes `query`, `sendNode`, `waitForMessage`, `logout`, `end`, ... .

`query(node, timeoutMs?)` assigns a tag id, sends the node and waits for the
matching response; error responses throw `HttpError` with the server's status
code.

### Event buffer

`Utils/event-buffer.js` wraps `node:events` with buffering. During history sync
important events are collected and flushed in consolidated form
(`messaging-history.set`, chat/contact/message upserts, ...). The buffer also
re-emits each consolidated event individually and exposes the raw
`event` event. Conditional chat updates are queued per chat across flushes,
requestId resends are emitted immediately, and changes absorbed into a
buffered message are kept for a recovered copy (see the Events guide).

## Message add-on pipeline

Files: `Utils/message-addon.js`, `Utils/message-secret-crypto.js`,
`Utils/message-secret-store.js`, wired in `Utils/process-message.js`.

1. Every incoming message's secret is stored by `MessageSecretStore.rememberMessages`.
2. `processMessage` sees an add-on kind (`getMessageAddonKind`) and calls
   `processMessageAddon`.
3. `decryptMessageAddon` extracts the envelope (poll vote, encrypted reaction,
   comment, event response, secret-encrypted edit/add-option/bot message),
   resolves the parent's secret (memory -> key store -> `getMessage`), tries
   LID/PN sender pairs in WhatsApp Web's order, decrypts with
   HKDF-SHA256 + AES-256-GCM and validates the plaintext.
4. The result is surfaced through the ordinary events:
   `messages.update` (`pollUpdates`, `eventResponses`, edited `message`),
   `messages.reaction`, or `messages.upsert` for decrypted comments.

Failure reasons are `not-addon`, `invalid-envelope`, `sender-mismatch`,
`parent-missing`, `secret-missing`, `secret-bad-length`, `decrypt-failed`,
`decode-failed`, `invalid-payload` and `outside-edit-window`. Edits older than
20 minutes are rejected (`MESSAGE_EDIT_WINDOW_SECONDS`).

## App state sync

App state collections (`regular`, `critical_unblock_low`, ...) are synced by
`resyncAppState` in `Socket/chats.js`: it asks `w:sync:app:state` for patches
and snapshots, decodes them in `Utils/chat-utils.js`, applies mutations through
`processSyncAction`, and saves `app-state-sync-version` per collection inside
the key-store transaction.

- A `server_sync` notification is acked immediately: every `<collection>` it
  lists is resynced independently in the background, so one slow collection
  holds up neither the ack nor the others.
- A mutation that decrypts but does not decode as `SyncActionData` is skipped
  instead of aborting the collection, but its value MAC is still mixed into the
  LTHash (the server counted it), so the collection hash stays verifiable.
- Failed collections retry with a snapshot; missing keys park a collection
  until `APP_STATE_SYNC_KEY_SHARE` arrives.
- A key id can hold several key versions (`${id}.1` ... `${id}.3`): the
  decoder verifies patch/snapshot MACs and picks the record key against every
  stored version, and a shared key never overwrites a different earlier one.
- A `REMOVE` mutation is not applied as the action it retracts: contacts get a
  cleared update and other types are ignored. Snapshot records are `SET`s.

`resyncAppState` is exposed on the socket for manual resyncs:

```js
await sock.resyncAppState(['regular'], false) // collections, isInitialSync
```

## Message-secret store

`MessageSecretStore` (`Utils/message-secret-store.js`) is a batching writer in
front of the auth key store:

- in-memory LRU of 1024 recent records,
- `pending` -> `inFlight` -> persisted (`message-secret` key type),
- 500 records per write, exponential retry (1 s .. 60 s),
- writes run through an `AsyncLocalStorage.snapshot()` so they never join the
  caller's transaction,
- `close()` stops retries when the socket ends.

## LID / PN identity

WhatsApp addresses users by phone number (`@s.whatsapp.net`, "PN") or by a
hidden identifier (`@lid`, "LID"), and devices as `user:device@server`. Helpers
live in `WABinary/jid-utils.js` (`jidDecode`, `jidEncode`, `jidNormalizedUser`,
`isLidUser`, `isPnUser`, `isHostedLidUser`, `isHostedPnUser`, ...) and
`Signal/lid-mapping.js` (`LIDMappingStore` with `getLIDForPN`, `getPNForLID`,
`storeLIDPNMappings`).

Message keys may carry `remoteJidAlt` / `participantAlt` with the alternate
form, groups have an `addressingMode` (`lid` or `pn`), and the add-on resolver
tries both forms when deriving keys.

## Retry manager

`Utils/message-retry-manager.js`:

- caches recently sent messages for retry receipts
  (`recentMessageCache: { maxMessages, ttlMs }`, default 256 messages, no TTL),
- tracks retry counts per message (`msgRetryCounterCache` can persist them),
- recreates Signal sessions on request (`enableAutoSessionRecreation`, MAC
  errors recreate immediately),
- sends phone-number requests and tracks statistics.

`messages-recv.js` also recovers from PHASH mismatches by invalidating the
sender key memory and resending the cached message.

## Proto wire helpers

`Utils/proto-wire.js` contains minimal protobuf wire encoding/decoding
(varint, length-delimited fields) for messages and fields that the bundled
proto package does not ship yet - protobufjs drops unknown fields when
decoding. Fixed-width fields are skipped. Field tags are computed as
`field * 8` (no 32-bit shift overflow), malformed tags (field 0 or above
uint32) are rejected, and varints are capped at 10 bytes.

`WABinary/encode.js` only writes a JID as `AD_JID` when decoding it gives the
same string back; otherwise it writes a raw string. The token map has no
prototype, so a string like `constructor` is never mistaken for a token, and
32-bit integer reads in the decoder are unsigned.

## Signal layers

- `Transport/` - the Signal protocol layer: `curve.js` (Curve25519 key
  operations backed by `baileys-core`), `crypto.js`, `session-builder.js`,
  `session-cipher.js`, `session-record.js`, `internals.js`.
- `Signal/libsignal.js` - `makeLibSignalRepository(auth, logger, pnToLIDFunc)`
  exposes `encryptMessage`, `decryptMessage`, `encryptGroupMessage`,
  `decryptGroupMessage`, `processSenderKeyDistributionMessage`,
  `hasSenderKey`, `validateSession`, `deleteSession`, `migrateSession`,
  `injectE2ESession`, `jidToSignalProtocolAddress`, `lidMapping` and `close()`.
- `Signal/Group/` - sender-key protocol (`SenderKeyName`, `SenderKeyRecord`,
  `GroupCipher`, `GroupSessionBuilder`, `SenderKeyDistributionMessage`, ...).

The socket uses `authState.keys` for all of it, so any auth store works.

## Other subsystems

- `WAM/` - WhatsApp metrics events (`BinaryInfo`, `constants.js`); the socket
  collects them in `sock.wamBuffer` and can send them with `sendWAMBuffer`.
- `WAUSync/` - the USync protocol for contacts, devices, LID and status lookup
  (`executeUSyncQuery`, `onWhatsApp`).
- `Socket/mex.js` - `executeWMexQuery` for the newer JSON/MEX endpoints used by
  channels, communities and business.
- `Addon/` - shared primitives from `@itsliaaa/starforge` (cache, mutex,
  queue, zip, file-type detection, QR encoding, audio waveform), `HttpError`,
  `KeyedDB` and link-preview helpers.
- `Utils/make-mutex.js` - `makeMutex` and `makeKeyedMutex` (per-key locks plus
  `exclusive()` which waits for every key).

## Capturing unknown message types

WhatsApp can add message types after the proto revision bundled here. Unknown fields are
dropped by the decoder, so the decoded message looks empty. To research such a message,
set `captureUnknownMessages`: it is called with `{ key, message, raw }`, where `raw` is the
decrypted payload before decoding (the only place the new fields still exist).

```js
import { appendFile } from 'node:fs/promises'

const sock = makeWASocket({
  auth: state,
  captureUnknownMessages: async ({ key, raw }) => {
    await appendFile('unknown-messages.jsonl', JSON.stringify({
      at: Date.now(),
      key,
      raw: raw.toString('base64')
    }) + '\n')
  }
})
```

Decode the saved payload offline with a newer `protococktail`, match it against
`WAProto/WAProto.proto`, then add the definition and regenerate the bindings.
