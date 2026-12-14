# Auth

The socket needs an auth state: `creds` (the account credentials) plus a
Signal key store. Every store returns `{ state: { creds, keys }, saveCreds }`.

## Stores

| Store | Import | Notes |
|---|---|---|
| Multi-file | `useMultiFileAuthState(folder)` | One JSON file per key. Atomic writes, per-file mutex, 32 writes in parallel. Folder `0700`, files `0600`. |
| Single file | `useSingleFileAuthState(fileName)` | One JSON object, debounced (3 s) atomic flush. Returns `flush` too. |
| SQLite | `useSqliteAuthState(dbPath, ownedDatabase?)` | WAL, prepared statements, one transaction per write. Returns `close`. |

`useSqliteAuthState` picks `bun:sqlite`, then `node:sqlite`, then
`better-sqlite3`; without any of them it throws telling you to use Bun, Node >=
22.13 or install `better-sqlite3`.

## Wrapping the key store

```js
import { makeCacheableSignalKeyStore, useMultiFileAuthState } from 'llamabaileys'

const { state, saveCreds } = await useMultiFileAuthState('auth_info')
const auth = {
  creds: state.creds,
  keys: makeCacheableSignalKeyStore(state.keys, logger)
}
const sock = makeWASocket({ auth })
```

`makeCacheableSignalKeyStore(store, logger, cache?)` caches keys for 5 minutes
by default. `makeWASocket` additionally wraps the store with transaction
support (`addTransactionCapability`), so `authState.keys.transaction(fn, key)`
works inside the socket.

`initAuthCreds()` creates a fresh credentials object (key pairs, registration
id, `advSecretKey`, `nextPreKeyId: 1`, `registered: false`, ...).

## Key types

The key store is type-generic. Types used by the library:

| Type | Content |
|---|---|
| `pre-key` | Signal pre-keys |
| `session` | Signal sessions per device |
| `identity-key` | Identity keys |
| `sender-key` / `sender-key-memory` | Group sender keys and who got them |
| `app-state-sync-key` / `app-state-sync-version` | App state sync |
| `tctoken` | Trusted-contact tokens (and the JID index under a special key) |
| `lid-mapping` | LID <-> PN mappings |
| `device-list` | Device lists per user |
| `message-secret` | Message secrets for add-on decryption |

Each store may save values as `null`/missing to delete a key.

## Message-secret records

`MessageSecretStore` (created per socket, exposed as `sock.messageSecretStore`)
persists the `messageContextInfo.messageSecret` of messages you send, receive
or sync under the `message-secret` type.

- Record key (`getMessageSecretKeyId`): `<chat>_<sender>_<message id>`, with
  chat and sender as plain user JIDs (no device) and every reserved character
  percent-escaped. For your own messages the sender is your PN.
- Record value: `{ secret, timestampS?, expiresAtS? }`.
- Expiry: status secrets live 24 hours after their timestamp; disappearing
  messages expire with their timer; other messages have no expiry.
- The last 1024 secrets are kept in memory; writes are chunked at 500 and
  retried with exponential backoff from 1 s up to 60 s.
- Writes run detached from the caller's transaction context, so they never
  join a send transaction.

```js
messageSecretStore.remember(key, message, timestampS)
messageSecretStore.rememberMessages(messages)
await messageSecretStore.get(key) // { messageSecret, timestampS } | undefined
messageSecretStore.forget([key])
messageSecretStore.close()
```

The secret is what lets edits, poll votes, encrypted reactions/comments, event
responses and bot replies decrypt without your app's `getMessage`. Keep the
store persistent.

## Security

- `useMultiFileAuthState` creates the auth folder with mode `0700` and every
  file with mode `0600`; files written by older versions are `chmod`-repaired to
  `0600` when read. The SQLite and single-file stores rely on the process
  umask and the database file permissions - set them yourself if your
  deployment shares the filesystem.
- Auth files contain Signal keys and credentials. Treat them like passwords:
  never commit them, and back them up encrypted.
- Corrupt auth files are quarantined instead of crashing (multi-file
  `*.corrupt`, single-file `*.corrupt`).
- The `creds.update` event is where the current credentials arrive; always
  persist it with `saveCreds`.

## Migration notes

- Auth state from the base fork keeps working; new `message-secret` entries
  are written alongside the existing keys.
- Existing multi-file folders are read as-is; permissions are repaired on read.
- The SQLite schema uses `CREATE TABLE IF NOT EXISTS`, so an existing database
  opened by an older version is upgraded in place.
- Single-file auth is debounced: call `flush()` (or `saveCreds()`) before
  shutting down.
- Credentials are serialised with `BufferJSON`, so Buffers and Longs survive
  the round trip.
