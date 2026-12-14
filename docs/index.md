# LlamaBaileys documentation

LlamaBaileys is an ESM-first JavaScript library for talking to the WhatsApp Web
API over the binary Noise/protobuf protocol - no browser, no Selenium. It is a
fork of [WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys) that
started from the lightweight `@itsliaaa/baileys` fork and now ships as the
`llamabaileys` package, tracking Baileys v7 while carrying the Baileys 7.2
message add-on pipeline, interactive messages, albums, group statuses, business
chat assignment and extended message-type support.

This documentation only describes features that exist in the code of this
repository. Every option, method, event and content type below was checked
against `lib/`.

## Table of contents

| Document | What it covers |
|---|---|
| [Getting started](getting-started.md) | Requirements, install, auth state, quick start, pairing code and QR |
| [Sending messages](sending-messages.md) | Text, mentions, quotes, media, albums, sticker packs, view once, ephemeral, rich responses, ad replies, payments, products and the other content types |
| [Interactive messages](interactive-messages.md) | Buttons, lists, native flow, carousels, hydrated templates and reading replies |
| [Modifying messages](modifying-messages.md) | Edit, delete, pin, keep-in-chat and association-based linked messages |
| [Statuses](statuses.md) | Personal status, group status, status mentions, reading mentions and receipts |
| [Groups](groups.md) | Create, participants, settings, invite links, ephemeral, member tags, communities and group history |
| [Channels](channels.md) | Newsletter/channel create, media, subscriber-only posts, edit/delete, participants, settings, reactions and views |
| [Business](business.md) | Catalog, collections, products, chat assignment and business profile |
| [Media](media.md) | Upload, download, ranged downloads, retries, thumbnails, audio duration and video metadata |
| [Events](events.md) | The complete event map with payload shapes |
| [Store](store.md) | `makeInMemoryStore`, binding, persistence and `maxMessagesPerChat` |
| [Connection](connection.md) | Version fetching, pairing, reconnect, offline catch-up, presence and call stanzas |
| [Auth](auth.md) | Auth stores, key types, message-secret records, security and migration notes |
| [Privacy](privacy.md) | Privacy settings, blocklist, profile management and labels |
| [Internals](internals.md) | Architecture: socket layers, add-on pipeline, message-secret store, LID/PN, retry manager, proto-wire, Signal |
| [Testing](testing.md) | `npm test`, what the suite covers and how to add tests |
| [Migration](migration.md) | Renamed package, ESM-first notes and auth state compatibility |
| [Security](security.md) | Auth file permissions, token handling, decrypt-fail hide and responsible use |

## Quick taste

```js
import makeWASocket, { useMultiFileAuthState } from 'llamabaileys'

const { state, saveCreds } = await useMultiFileAuthState('auth_info')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)

await sock.sendMessage('1234567890@s.whatsapp.net', { text: 'hello' })
```

## Project layout

```text
lib/
  Socket/      socket layers: socket, messages send/receive, groups, chats,
               newsletter, business, communities
  Utils/       messages, media, auth, add-ons, group status, retry, history,
               mutexes, proto-wire
  Signal/      Signal sessions and sender keys
  WABinary/    binary node encode/decode and JID helpers
  WAM/         WhatsApp metrics events
  WAUSync/     contact/device/LID lookup protocol
  Store/       the in-memory store
  Types/       public types and enums
  Defaults/    default connection config and media tables
WAProto/       bundled WhatsApp protobuf bindings
test/          node:test suite
```

## Compatibility at a glance

- Node.js **>= 20** (enforced by the `preinstall` script).
- Package name **`llamabaileys`**, `"type": "module"`.
- Public API matches the base fork; new options are additive.
- Not affiliated with, endorsed by or connected to WhatsApp or Meta.

See [Migration](migration.md) for moving from the old package name and
[Security](security.md) before deploying anything.
