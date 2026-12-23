# Auth

The socket needs an auth state: `creds` (the account credentials) plus a
Signal key store. Every store returns `{ state: { creds, keys }, saveCreds }`.

## Stores

| Store | Import | Notes |
|---|---|---|
| Multi-file | `useMultiFileAuthState(folder)` | One JSON file per key. Atomic writes, per-file mutex, 32 writes in parallel. Folder `0700`, files `0600`. |
| Single file | `useSingleFileAuthState(fileName)` | One JSON object, debounced (3 s) atomic flush. Returns `flush` too. |
| SQLite | `useSqliteAuthState(dbPath, ownedDatabase?, options?)` | WAL, prepared statements, one `BEGIN IMMEDIATE` transaction per write. Returns `close`. |

`useSqliteAuthState` picks `bun:sqlite` on Bun, otherwise `better-sqlite3` if
it can be loaded, then `node:sqlite`; without any of them it throws telling you
to use Bun, Node >= 22.13 or install `better-sqlite3`. Pass
`{ driver: 'better-sqlite3' | 'node:sqlite' | 'bun:sqlite' }` as the third
argument to choose one, or hand in a pre-opened handle (better-sqlite3,
`node:sqlite` or `bun:sqlite`) as the second argument; the driver is detected
from the handle. The driver loaders are exported as `sqliteDriverLoaders`.

### App-state sync key versions

WhatsApp can share two different app-state sync keys under the same key id.
`storeAppStateSyncKey` keeps the key received last under the plain id and up
to three earlier keys under `${id}.1` ... `${id}.3`
(`MAX_APP_STATE_SYNC_KEY_VERSIONS`), so records encrypted with an older key
still decode. The app-state decoder picks, per record, the stored version
whose value MAC matches.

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

## Record-scoped transactions

The transaction wrapper keeps the legacy API and adds a record-scoped one:

```js
// legacy: one lock key, whole work() shares one mutation buffer
await sock.authState.keys.transaction(async () => {
  await sock.authState.keys.set({ session: { '628123.0': updated } })
}, '628123@s.whatsapp.net')

// record-scoped: lock exactly the records the work touches
await sock.authState.keys.transactWith(
  { records: [{ type: 'session', id: '628123.0' }, { type: 'identity-key', id: '628123.0' }] },
  async () => {
    const { '628123.0': session } = await sock.authState.keys.get('session', ['628123.0'])
    await sock.authState.keys.set({ session: { '628123.0': rotate(session) } })
  }
)
```

- Locks are per `(type, id)`. Nested scopes reuse a lock the outer scope already
  holds; a new record queues behind the current holder. Multi-record scopes
  acquire in sorted order, so overlapping scopes cannot deadlock.
- Reads and writes inside the scope are buffered and committed once when the
  outermost `work()` resolves. Writes from detached async callbacks after that
  are ignored (logged as a warning).
- `list(type)` and `listIds(type)` are passed through from the backing store
  (also through `makeCacheableSignalKeyStore`); they are never served from the
  transaction cache.

A process has exactly one `AsyncLocalStorage` for all key stores, with each
store's context kept under its own owner token. This avoids the per-socket
async-hook cost that leaked memory under long-running multi-socket processes.
`disposeTransactionStorage()` only disables the shared storage when the last
store is gone, so closing one socket cannot break another.

## Migrating auth state

`migrateAuthState` copies credentials and every Signal record type between auth
states. The source must implement `list(type)`; the destination should
implement `listIds(type)` to skip records that already exist. Records are
written in batches (default 100), and a verification pass compares the id sets
afterwards.

```js
import { migrateAuthState, useMultiFileAuthState, useSqliteAuthState } from 'llamabaileys'

const from = await useMultiFileAuthState('auth_info_old')
const to = await useSqliteAuthState('auth_info.db')

const result = await migrateAuthState({ from: from.state, to: to.state })
await to.saveCreds() // creds are only copied in memory

console.log(result.counts, result.verified, result.warnings)
```

The multi-file, sqlite and single-file stores all expose `list`/`listIds` in
this version (single-file ids are matched by the longest known key type). A
custom store only needs a `list(type)` async iterable of `[id, value]`.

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
- `migrateAuthState` no longer reports a destination write error as a source
  enumeration warning: an in-loop flush failure is rethrown, so a broken
  destination aborts the migration instead of being hidden.
- Single-file auth is debounced: call `flush()` (or `saveCreds()`) before
  shutting down.
- Credentials are serialised with `BufferJSON`, so Buffers and Longs survive
  the round trip.

## Session migration

`migrateSession(fromJid, toJid)` moves a phone-number (PN) session to its LID. It migrates both the chat session row and the `_status` row, so status decryption keeps working after the migration.
