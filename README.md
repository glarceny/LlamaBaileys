# 🦙 LlamaBaileys

<p align="center">
   A lightweight, dependency-minimal <b>Baileys v7</b> fork for WhatsApp Web, carrying the Baileys 7.2 message add-on pipeline, interactive messages, albums and extended message type support.
   <br><br>
   <a href="https://github.com/glarceny/LlamaBaileys">
      <img src="https://img.shields.io/badge/GitHub-LlamaBaileys-black?style=for-the-badge&logo=github"/>
   </a>
   <a href="LICENSE">
      <img src="https://img.shields.io/badge/license-MIT-blue?style=for-the-badge"/>
   </a>
   <a href="https://nodejs.org">
      <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=for-the-badge&logo=node.js&logoColor=white"/>
   </a>
   <img src="https://img.shields.io/badge/ESM-first-yellow?style=for-the-badge&logo=javascript&logoColor=black"/>
</p>

> [!IMPORTANT]
> LlamaBaileys is a fork of [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys), the original Baileys project. Full credit and respect belong to its maintainers and contributors.
> Forking is completely acceptable. Removing attribution, contributor credits, or modification history is not.
> Read [NOTICE.md](NOTICE.md) and [LICENSE](LICENSE).

---

## Contents

- [Overview](#overview)
- [Highlights](#highlights)
- [Requirements](#requirements)
- [Install](#install)
- [Quick start](#quick-start)
- [Auth state](#auth-state)
- [Sending messages](#sending-messages)
- [Receiving events](#receiving-events)
- [Message add-ons and edits](#message-add-ons-and-edits)
- [Statuses and group statuses](#statuses-and-group-statuses)
- [Interactive responses](#interactive-responses)
- [Data store](#data-store)
- [Project layout](#project-layout)
- [Compatibility](#compatibility)
- [Credits](#credits)
- [License](#license)

---

## Documentation

The complete guide lives in [`docs/`](docs/index.md):

- [Documentation index](docs/index.md)
- [Getting started](docs/getting-started.md) - requirements, install, auth state, quick start, pairing code and QR
- [Sending messages](docs/sending-messages.md) - text, mentions, quotes, media, albums, sticker packs, view once, rich responses, ad replies, payments, products
- [Interactive messages](docs/interactive-messages.md) - buttons, lists, native flow, carousels, templates and reading replies
- [Modifying messages](docs/modifying-messages.md) - edit, delete, pin, keep-in-chat and association-based linked messages
- [Statuses](docs/statuses.md) - personal and group statuses, status mentions and receipts
- [Groups](docs/groups.md) - participants, settings, invite links, ephemeral, member tags, communities and group history
- [Channels](docs/channels.md) - newsletter create, media, subscriber-only posts, edit/delete, participants, settings, reactions and views
- [Business](docs/business.md) - catalog, collections, products, chat assignment and business profile
- [Media](docs/media.md) - upload, download, ranged downloads, retries, thumbnails, audio duration and video metadata
- [Events](docs/events.md) - the complete event map with payload shapes
- [Store](docs/store.md) - `makeInMemoryStore`, binding, persistence and `maxMessagesPerChat`
- [Connection](docs/connection.md) - version fetching, pairing, reconnect, offline catch-up, presence and call stanzas
- [Auth](docs/auth.md) - auth stores, key types, message-secret records, security and migration notes
- [Privacy](docs/privacy.md) - privacy settings, blocklist, profile management, labels and quick replies
- [Internals](docs/internals.md) - socket layers, add-on pipeline, message-secret store, LID/PN, retry manager, proto-wire and Signal
- [Testing](docs/testing.md) - `npm test`, what the suite covers and how to add tests
- [Migration](docs/migration.md) - the package rename, ESM-first notes and auth state compatibility
- [Security](docs/security.md) - auth file permissions, token handling, `decrypt-fail` and responsible use

---

## Overview

LlamaBaileys is an ESM-first TypeScript/JavaScript library for talking to the WhatsApp Web API over the binary Noise/protobuf protocol - no browser, no Selenium. It started from the lightweight `@itsliaaa/baileys` fork and keeps its production-oriented fixes while tracking the upstream Baileys architecture.

The general Baileys usage guide lives at [baileys.wiki](https://baileys.wiki). This document covers LlamaBaileys itself and the pieces that differ from vanilla Baileys.

## Highlights

| Area | What LlamaBaileys ships |
|---|---|
| **Message add-ons** | Full Baileys 7.2 add-on pipeline: edits, poll votes, encrypted reactions/comments, event responses, poll option additions and bot replies, with LID/PN identity candidates and the 20 minute edit-window guard |
| **Message secrets** | `messageSecret` of sent/received messages persisted in the auth key store (`message-secret` key type) so add-ons decrypt without relying on `getMessage` |
| **Decrypt failures** | `decrypt-fail="hide"` is set for every add-on WA Web hides, so recipients never see placeholder bubbles for edits that failed to decrypt |
| **Statuses** | Group status helpers, status mentions (`statusMentions`), mention notices and `getStatusMention` |
| **Interactive messages** | Buttons, lists, native flow, carousels, hydrated templates - plus `getInteractiveResponse` to read the user's choice |
| **Media** | Images, video, audio, stickers (including sound stickers), documents, albums, sticker packs, newsletter media upload fixes |
| **Concurrency** | `KeyedMutex` with per-key locking and `exclusive()` draining |
| **Retry cache** | Configurable `recentMessageCache`, default 256 messages with no time limit |
| **Dependencies** | 2 runtime dependencies (plus optional peers), no obfuscation |

## Requirements

- **Node.js >= 20** (the `preinstall` script enforces it)
- One image library for thumbnails: `@napi-rs/image`, `jimp` or `sharp`
- `better-sqlite3` for `useSqliteAuthState` on Node < 22.13
- `qr` for `printQRInTerminal`
- `ws` on Node < 22
- `ffmpeg` / `ffprobe` for video thumbnails, audio waveforms and media metadata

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

// CommonJS (recent Node versions)
const { makeWASocket } = require('llamabaileys')
```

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

## Auth state

`useMultiFileAuthState` is meant for demos and development. For production prefer the SQLite store:

```js
import { useSqliteAuthState } from 'llamabaileys'

const { state, saveCreds } = await useSqliteAuthState('baileys.sqlite')

const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
```

The key store accepts any key type. LlamaBaileys uses `message-secret` entries next to Signal keys, so keep the store persistent (do not wipe it between restarts) if you want edits and other add-ons to keep decrypting.

## Sending messages

```js
// text
const sent = await sock.sendMessage(jid, { text: 'hello' })

// edit
await sock.sendMessage(jid, { text: 'hello, edited', edit: sent.key })

// delete
await sock.sendMessage(jid, { delete: sent.key })

// image
await sock.sendMessage(jid, { image: { url: './photo.jpg' }, caption: 'hi' })

// album
await sock.sendMessage(jid, {
  album: [{ image: { url: './a.jpg' } }, { image: { url: './b.jpg' } }]
})
```

The full list of content types (buttons, lists, native flow, templates, payments, view once, ephemeral, spoilers, code blocks, tables, and more) is implemented in `lib/Utils/messages.js` and `lib/Utils/rich-message-utils.js`.

## Receiving events

| Event | Payload |
|---|---|
| `connection.update` | connection state, QR, last disconnect |
| `creds.update` | credentials patch - persist it |
| `messages.upsert` | new messages (`notify` / `append`) |
| `messages.update` | edits, acks, poll updates, event responses |
| `messages.reaction` | reactions (plain and encrypted) |
| `message-receipt.update` | delivery / read / played receipts |
| `groups.update`, `group-participants.update` | group metadata changes |
| `contacts.update`, `contacts.upsert` | contact changes |
| `chats.update`, `chats.upsert`, `chats.delete` | chat projections |

## Message add-ons and edits

Edits, poll votes, reactions, comments and event responses are **add-on messages**: they point at a parent message and are encrypted with that parent's `messageSecret`. LlamaBaileys:

- stores the secret of every message it sends, receives or syncs under the `message-secret` key type;
- resolves the parent by key and by its LID/PN alternate;
- tries every LID/PN identity pair when deriving the decryption key;
- rejects edits authored more than **20 minutes** after the parent;
- marks failed add-ons with `decrypt-fail="hide"`, so a recipient that cannot decrypt them sees nothing instead of a placeholder bubble.

Decrypted add-ons are surfaced through the events apps already handle - for an edit:

```js
sock.ev.on('messages.update', updates => {
  for (const { key, update } of updates) {
    if (update.message?.editedMessage) {
      const edited = update.message.editedMessage.message
      console.log('message', key.id, 'was edited to', edited)
    }
  }
})
```

If your app relies on retries for long-running streams, size the cache yourself:

```js
const sock = makeWASocket({
  recentMessageCache: { maxMessages: 512, ttlMs: 300_000 }
})
```

## Statuses and group statuses

Post a status mentioning up to five users or groups:

```js
await sock.sendMessage(
  'status@broadcast',
  { text: 'new drop' },
  { statusMentions: ['628123@s.whatsapp.net', '123456@g.us'], statusJidList: [...] }
)
```

Post a status inside a group:

```js
await sock.sendMessage(groupJid, { text: 'meeting moved' }, { groupStatus: true })
```

Read a mention notice you received:

```js
const notice = getStatusMention(msg.message)
if (notice) {
  console.log('mentioned in status', notice.statusId, 'group:', notice.isGroupMention)
}
```

The helpers (`wrapGroupStatusMessage`, `isGroupStatusStanza`, `generateStatusMentionMessage`, `getStatusMentionMetaAttrs`, ...) are exported from `llamabaileys`.

## Interactive responses

When a user taps a button, list row, template button or native flow button, read the choice with one helper:

```js
import { getInteractiveResponse } from 'llamabaileys'

sock.ev.on('messages.upsert', ({ messages }) => {
  for (const msg of messages) {
    const response = getInteractiveResponse(msg)
    if (!response) continue
    // response.type: 'buttons' | 'list' | 'template' | 'native_flow'
    console.log(response.type, response.id, response.text)
  }
})
```

## Data store

`makeInMemoryStore` is available for small bots:

```js
import { makeInMemoryStore } from 'llamabaileys'

const store = makeInMemoryStore({})
store.bind(sock.ev)

store.loadMessage = (remoteJid, id) => store.messages[remoteJid]?.get(id)
```

A persistent store is strongly recommended for anything long-running: `getMessage` is the fallback the add-on pipeline uses when a secret is not in the key store.

## Project layout

```text
lib/
  Socket/      socket, messages send/receive, groups, chats, newsletter
  Utils/       messages, media, auth, add-ons, group status, retry, history
  Signal/      Signal sessions and sender keys
  WABinary/    binary node encode/decode and JID helpers
  Types/       public types
WAProto/       bundled WhatsApp protobuf bindings
```

Modules added by LlamaBaileys on top of the base fork:

| File | Purpose |
|---|---|
| `lib/Utils/message-addon.js` | decrypt every message-secret add-on kind |
| `lib/Utils/message-secret-crypto.js` | HKDF-SHA256 + AES-256-GCM (`node:crypto`) |
| `lib/Utils/message-secret-store.js` | persist parent secrets in the auth key store |
| `lib/Utils/group-status.js` | group status wrapping, stanza detection, mentions |
| `lib/Utils/interactive-response.js` | `getInteractiveResponse` |

## Compatibility

- The package is named **`llamabaileys`**. If your bot imports the old `@itsliaaa/baileys` name, update the import string (or alias it in `package.json`).
- The public API matches the base fork: `makeWASocket`, `sendMessage`, events and helpers keep their existing shapes. New options (`statusMentions`, `recentMessageCache`, `association`, `newsletterSubscriberOnly`, `maxMessagesPerChat`, ...) are additive.
- Auth state from the base fork keeps working; new `message-secret` entries are written alongside it. Session files are written with mode `0600` (and repaired on read if they were created by an older version).
- **ESM-first**: the package is `"type": "module"`. `require()` works only on Node versions that support `require(esm)` (Node >= 20.19 / 22.12); on older versions use dynamic `import()`.
- **Installing from Git**: prefer the HTTPS URL (`npm install git+https://github.com/glarceny/LlamaBaileys.git`) on hosts without GitHub SSH keys.
- Deep imports such as `llamabaileys/lib/Utils/messages.js` keep working through the package `exports` map.

## Credits

Without the people below this project would not exist:

- **[WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys)** - the original library, maintained by [purpshell](https://github.com/purpshell), [jlucaso1](https://github.com/jlucaso1) and [adiwajshing](https://github.com/adiwajshing)
- **[WPP Connect](https://github.com/wppconnect-team)** - Protocol Buffer definitions via [`wa-proto`](https://github.com/wppconnect-team/wa-proto)
- The base fork this project started from, and all Baileys contributors whose fixes are carried through the git history

Maintained by [glarceny](https://github.com/glarceny).

## License

MIT - see [LICENSE](LICENSE). The copyright notices of the original authors are kept there.

This project is not affiliated with, endorsed by or connected to WhatsApp or Meta. Use it at your own discretion and respect WhatsApp's Terms of Service.
