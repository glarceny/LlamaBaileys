# Connection

## Creating the socket

```js
import makeWASocket, { Browsers, fetchLatestBaileysVersion } from 'llamabaileys'

const { version, isLatest } = await fetchLatestBaileysVersion()
const sock = makeWASocket({
  version,
  browser: Browsers.macOS('Chrome'),
  auth: state
})
```

`makeWASocket(config)` layers the socket: communities -> business -> message
receive -> message send -> newsletter -> groups -> chats -> the raw socket. All
layers' methods are spread onto the returned object.

Defaults from `DEFAULT_CONNECTION_CONFIG`:

| Option | Default |
|---|---|
| `version` | `[2, 3000, 1054623785]` |
| `browser` | `Browsers.macOS('Chrome')` |
| `waWebSocketUrl` | `wss://web.whatsapp.com/ws/chat` |
| `connectTimeoutMs` | 30000 |
| `keepAliveIntervalMs` | 15000 |
| `defaultQueryTimeoutMs` | 30000 |
| `markOnlineOnConnect` | true |
| `syncFullHistory` | true |
| `emitOwnEvents` | true |
| `retryRequestDelayMs` | 750 |
| `maxMsgRetryCount` | 3 |
| `fireInitQueries` | true |
| `enableRecentMessageCache` | true |
| `enableAutoSessionRecreation` | true |
| `autoImportGroupHistory` | false |
| `transactionOpts` | `{ maxCommitRetries: 5, delayBetweenTriesMs: 2000 }` |
| `appStateMacVerification` | `{ patch: false, snapshot: false }` |
| `countryCode` | `'US'` |

`Browsers` offers `ubuntu`, `macOS`, `windows`, `android`, `baileys` and
`appropriate` (based on your OS) - each takes the browser name.

## Version fetching

```js
const { version, isLatest, error } = await fetchLatestBaileysVersion({ headers, dispatcher })
```

It fetches `lib/Defaults/index.js` from the project's GitHub `main` branch and
parses the version line. On failure it resolves with the bundled version and
`isLatest: false` plus the error.

`fetchLatestWaWebVersion(options)` parses the current revision from WhatsApp
Web's `sw.js` instead.

## Pairing

QR:

```js
const sock = makeWASocket({ auth: state, printQRInTerminal: true })
sock.ev.on('connection.update', ({ qr }) => { if (qr) show(qr) })
```

`qrTimeout` controls QR lifetime (60 s first, 20 s afterwards).

Pairing code:

```js
const code = await sock.requestPairingCode('6281234567890')
```

`requestPairingCode` waits for the `companion_hello` RPC reply; if WhatsApp
refuses, the credentials are restored and the promise rejects. A custom code
must be 8 characters.

## Reconnect and disconnect

Sockets created with the default `autoConnect: true` are destroyed when their
connection closes; recreate the socket with the same auth state:

```js
sock.ev.on('connection.update', ({ connection, lastDisconnect, isNewLogin }) => {
  if (connection === 'close') {
    const code = lastDisconnect?.error?.output?.statusCode
    if (code !== DisconnectReason.loggedOut) {
      // recreate the socket with the same auth state
    }
  }
})
```

With `autoConnect: false` the socket stays usable across connections and
reconnects by itself:

```js
const sock = makeWASocket({ auth: state, autoConnect: false })
await sock.connect()          // resolves once the connection is open
await sock.disconnect()       // closes it and stops reconnecting

// tune the policy (the default is exported as defaultReconnectPolicy)
const sock2 = makeWASocket({
  auth: state,
  autoConnect: false,
  reconnect: ({ statusCode, initiatedBy, attempt, isLoggedIn }) => attempt > 5 ? false : 2000
})
sock2.connect()
```

`defaultReconnectPolicy` reconnects at once on `restartRequired` (515, after
pairing), stops for logged out/forbidden/replaced/multi-device mismatch, for a
local `disconnect()`/`logout()`, and while not paired yet; otherwise it backs
off 1 s, 2 s, 4 s ... up to 30 s plus up to 250 ms of jitter. `reconnect: false`
disables reconnecting, and the option is ignored (with a warning) when
`autoConnect` is true.

`DisconnectReason` values: `connectionClosed` 428, `connectionLost` 408,
`connectionReplaced` 440, `timedOut` 408, `loggedOut` 401, `badSession` 500,
`restartRequired` 515, `multideviceMismatch` 411, `forbidden` 403,
`unavailableService` 503.

The connection is closed by:

- a keep-alive timeout: no frame for `keepAliveIntervalMs + 5000` ms emits
  `connectionLost`;
- a WebSocket close (the error includes the WS close code and reason);
- stream errors (`<stream:error>`), `<failure>` stanzas, or
  `downgrade_webclient`.

A close sets `connection: 'close'` with `lastDisconnect: { error, date }` and
then removes all `connection.update` listeners.

## Offline catch-up

After login the server announces `<offline_preview>`; the socket then requests
`<ib><offline_batch count="100"/></ib>` batches. Each batch is followed by
another request once the stanzas stop arriving (100 ms quiet time), until the
`<offline>` end marker. When the marker arrives, `connection.update` emits
`{ receivedPendingNotifications: true }` and buffered events are flushed.

## Waiting for a connection state

```js
await sock.waitForConnectionUpdate(update => update.connection === 'open')
```

`waitForConnectionUpdate(check, timeoutMs)` resolves when `check(update)` is
truthy, rejects on timeout or connection close.

## Presence

```js
await sock.sendPresenceUpdate('available')            // online
await sock.sendPresenceUpdate('unavailable')          // offline
await sock.sendPresenceUpdate('composing', jid)       // typing
await sock.sendPresenceUpdate('recording', jid)       // recording audio
await sock.sendPresenceUpdate('paused', jid)          // stopped typing
await sock.presenceSubscribe(jid)
```

`available`/`unavailable` require a push name and also emit
`connection.update { isOnline }`. Typing states go out as `<chatstate>`.

Incoming presence:

```js
sock.ev.on('presence.update', ({ id, presences }) => {})
```

`markOnlineOnConnect` (default true) controls whether the socket goes online on connect.

## Calls

Incoming call stanzas emit `call` events:

```js
sock.ev.on('call', ([call]) => {
  // { chatId, from, callerPn, id, date, offline, status, isVideo?, isGroup?, groupJid?, latencyMs? }
  if (call.status === 'offer') {
    await sock.rejectCall(call.id, call.from)
  }
})
```

- `rejectCall(callId, callFrom)` sends a reject stanza.
- Events for one call are emitted in arrival order (a per-call lock), and the
  `offer`'s `callerPn`, `groupJid`, `isGroup` and `isVideo` are carried onto its
  later `timeout`/`terminate` (and other) events. When a later event has no
  `callerPn`, the caller's LID is resolved to its PN through the LID mapping and
  the mapping is stored for next time.
- `setCallStanzaHandler(handler)` registers a handler that sees every `<call>`
  stanza before processing. Return `{ ack: 'handled' }` to take over the
  stanza's acknowledgement; return anything else to let LlamaBaileys ack it.
  Pass `undefined` to remove the handler.
- `createCallLink(type, event?, timeoutMs?)` creates a call link and returns its
  token; event messages use it for the join link.

## Account queries

```js
const lock = await sock.fetchAccountReachoutTimelock()
// { isActive, timeEnforcementEnds?, enforcementType }

const cap = await sock.fetchNewChatMessageCap()
```

`fetchAccountReachoutTimelock` also emits `connection.update { reachoutTimeLock }`;
the server may push the same payload on its own.

## Receipts and history on demand

```js
await sock.readMessages([msg.key])                    // read or read-self, based on privacy
await sock.sendReceipts([msg.key], 'read')
await sock.sendReceipt(jid, participant, [id], 'read', 'status')

const sent = await sock.fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)
const resend = await sock.requestPlaceholderResend(messageKey)
```

- `readMessages(keys)` aggregates keys per chat/sender and sends `read`
  receipts when your read-receipts privacy is `all`, `read-self` otherwise.
- `sendReceipt(jid, participant, messageIds, type, receiptClass?)` sends one
  receipt node; extra ids go into a `<list>`; `receiptClass` becomes the
  `class` attribute (used for group statuses).
- `fetchMessageHistory(count, oldestMsgKey, oldestMsgTimestamp)` sends a
  history-sync-on-demand peer data operation request; the messages arrive as
  `messaging-history.set`.
- `requestPlaceholderResend(messageKey, msgData?)` asks the phone to resend a
  placeholder message. It dedupes through `sock.placeholderResendCache` and
  returns `'RESOLVED'` if the message arrived in the meantime; the answer is
  processed from the peer data operation response.

## Ending the connection

```js
await sock.logout()     // unlink this companion device
await sock.end(error)   // close the socket
```

`logout()` sends `remove-companion-device` and ends with a `loggedOut` error.
