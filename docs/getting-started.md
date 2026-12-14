# Getting started

## Requirements

- **Node.js >= 20**. The package declares `"engines": { "node": ">=20" }` and runs
  `engine-requirements.js` on `preinstall`, which exits with an error on older
  Node versions.
- One optional image library for thumbnails and sticker conversion:
  `sharp`, `@napi-rs/image` or `jimp` (all listed as optional peer dependencies).
- `better-sqlite3` as an optional peer for `useSqliteAuthState` when the runtime
  has neither Bun's `bun:sqlite` nor Node's `node:sqlite` (Node < 22.13).
- `ws` as an optional peer for the WebSocket client on Node versions without a
  global `WebSocket`.
- `ffmpeg` on the `PATH` for video thumbnails, audio waveforms (voice notes) and
  audio duration when the container is not recognised.
- `qr` is declared as an optional peer dependency in `package.json`.

The package is ESM-first (`"type": "module"`). On Node versions that support
`require(esm)` you can also `require()` it; otherwise use `import`.

## Install

From GitHub:

```bash
npm install github:glarceny/LlamaBaileys
```

Or in `package.json`:

```json
{
  "dependencies": {
    "llamabaileys": "github:glarceny/LlamaBaileys"
  }
}
```

Import it:

```js
// ESM
import { makeWASocket } from 'llamabaileys'

// CommonJS on Node versions with require(esm)
const { makeWASocket } = require('llamabaileys')
```

Deep imports keep working through the `exports` map:
`import { generateWAMessage } from 'llamabaileys/lib/Utils/messages.js'`.

## Auth state

The socket needs a `creds` object and a key store (`auth`). Three stores ship
with the library.

### Multi-file (development, simple deployments)

```js
import { useMultiFileAuthState } from 'llamabaileys'

const { state, saveCreds } = await useMultiFileAuthState('auth_info')
```

Each key is a JSON file in the folder. Files are written atomically
(tmp file + rename), created with mode `0600`, and existing files are repaired to
`0600` on read. A corrupt `creds.json` is quarantined as `creds.json.corrupt`;
corrupt key files are ignored. Writes are batched 32 at a time with a per-file
mutex.

### Single file

```js
import { useSingleFileAuthState } from 'llamabaileys'

const { state, saveCreds, flush } = await useSingleFileAuthState('auth_info.json')
```

All keys live in one JSON object. Writes are debounced for 3 seconds and flushed
atomically; `saveCreds()` and `flush()` force a write. Two stores opened on the
same file share one mutex.

### SQLite (recommended for production)

```js
import { useSqliteAuthState } from 'llamabaileys'

const { state, saveCreds, close } = await useSqliteAuthState('baileys.sqlite')

const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

The driver is picked automatically: `bun:sqlite` under Bun, then `node:sqlite`
(Node >= 22.13), then `better-sqlite3`. The schema uses WAL journaling, a
5 second busy timeout and two tables (`creds`, `signal_keys`). You may pass an
already open database as the second argument: `useSqliteAuthState(path, db)`;
in that case `close()` does not close it.

The key store accepts any key type. LlamaBaileys writes `message-secret`
entries next to Signal keys, so keep the store persistent between restarts if
you want edits and other add-ons to keep decrypting (see [Auth](auth.md)).

## Quick start

```js
import makeWASocket, {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} from 'llamabaileys'

const { state, saveCreds } = await useMultiFileAuthState('auth_info')
const { version } = await fetchLatestBaileysVersion()

const sock = makeWASocket({
  version,
  auth: state,
  printQRInTerminal: true
})

sock.ev.on('creds.update', saveCreds)

sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
  if (connection === 'close') {
    const code = lastDisconnect?.error?.output?.statusCode
    console.log('connection closed', code, code === DisconnectReason.loggedOut ? '(logged out)' : '(will reconnect)')
  } else if (connection === 'open') {
    console.log('connected')
  }
})

sock.ev.on('messages.upsert', ({ messages, type }) => {
  if (type !== 'notify') return
  for (const msg of messages) {
    console.log('incoming:', msg.key.id, msg.message)
  }
})
```

`makeWASocket(config)` merges your config over `DEFAULT_CONNECTION_CONFIG`
(see `lib/Defaults/index.js`). Useful options include `auth`, `version`,
`browser`, `logger`, `printQRInTerminal`, `qrTimeout`, `connectTimeoutMs`,
`keepAliveIntervalMs`, `defaultQueryTimeoutMs`, `markOnlineOnConnect`,
`syncFullHistory`, `shouldSyncHistoryMessage`, `getMessage`,
`cachedGroupMetadata`, `patchMessageBeforeSending`, `maxMsgRetryCount`,
`retryRequestDelayMs`, `enableRecentMessageCache`, `recentMessageCache`,
`autoImportGroupHistory` and `transactionOpts`.

## QR code

`printQRInTerminal: true` prints the QR as ASCII in the terminal. The QR payload
is also emitted as `connection.update` events:

```js
sock.ev.on('connection.update', ({ qr }) => {
  if (qr) console.log('scan this:', qr)
})
```

`qrTimeout` controls how long each QR ref lives (60 s for the first, 20 s for
the following ones by default).

## Pairing code

Instead of scanning a QR, ask WhatsApp for an 8-character pairing code and enter
it on the phone (Linked devices -> Link with phone number):

```js
const sock = makeWASocket({ auth: state })

sock.ev.on('creds.update', saveCreds)

// call once, after the socket was created
const code = await sock.requestPairingCode('6281234567890')
console.log('pairing code:', code)
```

`requestPairingCode(phoneNumber, customPairingCode?)` sends the
`companion_hello` RPC and waits for its reply, so a refused request rejects
instead of returning a code that can never link. A custom code must be exactly
8 characters. The phone number is turned into a `@s.whatsapp.net` JID.

## Next steps

- [Sending messages](sending-messages.md)
- [Events](events.md)
- [Connection lifecycle](connection.md)
