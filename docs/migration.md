# Migration

## The package was renamed

The project started from the `@itsliaaa/baileys` fork and is now published as
**`llamabaileys`**. Change every import:

```diff
-import makeWASocket from '@itsliaaa/baileys'
+import makeWASocket from 'llamabaileys'

-const { useMultiFileAuthState } = require('@itsliaaa/baileys')
+const { useMultiFileAuthState } = require('llamabaileys')
```

If you cannot change a dependency yet, alias the old name in `package.json`:

```json
{
  "dependencies": {
    "@itsliaaa/baileys": "npm:llamabaileys@github:glarceny/LlamaBaileys"
  }
}
```

The internal runtime dependency `@itsliaaa/starforge` is unrelated - it is the
helper package the `Addon/` layer re-exports and does not need an alias.

## ESM-first

The package is `"type": "module"`:

- `import` always works.
- `require()` works only on Node versions with `require(esm)` support
  (Node >= 20.19 / 22.12). On older versions use dynamic `import()`.
- Deep imports keep working through the `exports` map:
  `llamabaileys/lib/Utils/messages.js`, `llamabaileys/WAProto/index.js`.
- `main` is `lib/index.js`; there is no CommonJS build.

## Auth state compatibility

- Existing auth folders/files from the base fork keep working unchanged.
- The auth stores accept any key type, so the new `message-secret` entries are
  written next to your existing Signal keys. Keep the store persistent between
  restarts so add-ons keep decrypting.
- Multi-file auth files are repaired to mode `0600` when read.
- The SQLite store upgrades an existing database in place
  (`CREATE TABLE IF NOT EXISTS`).

## Behaviour changes to know about

| Change | What to do |
|---|---|
| `recentMessageCache` now defaults to 256 messages with **no TTL** (was 1024 messages for 5 minutes) | Pass `recentMessageCache: { maxMessages, ttlMs }` if you need a different budget |
| A keyed mutex called without a key is deprecated (`BAILEYS_UNKEYED_MUTEX` warning) | Pass a key: `sock.messageMutex.mutex(jid, task)` or use `.exclusive(task)` |
| Message secrets are persisted under the `message-secret` key type | Do not wipe your auth store between restarts |
| The store's `loadMessages` no longer fetches from the socket | Persist messages yourself if you need old ones |
| Group statuses are wrapped in `groupStatusMessageV2` | Use `wrapGroupStatusMessage` / `normalizeMessageContent` |

## New options (all additive)

`statusMentions`, `statusJidList`, `newsletterSubscriberOnly`, `association`,
`albumParentKey`, `recentMessageCache`, `maxMessagesPerChat`,
`autoImportGroupHistory`, `memberShareGroupHistoryMode` and the rest documented
in this guide. Existing option names and event shapes were kept.

## Installing from Git

Prefer the HTTPS URL on hosts without GitHub SSH keys:

```bash
npm install git+https://github.com/glarceny/LlamaBaileys.git
```

See [Auth](auth.md), [Getting started](getting-started.md) and
[Security](security.md) next.
