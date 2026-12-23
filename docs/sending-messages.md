# Sending messages

Everything goes through one method:

```js
const sent = await sock.sendMessage(jid, content, options)
```

`jid` is a chat JID (`123@s.whatsapp.net`, `123@g.us`,
`123@newsletter`, `status@broadcast`, or a `@lid` user). It returns a
`WebMessageInfo` (`sent.key`, `sent.message`, `sent.messageTimestamp`).
`relayMessage(jid, message, options)` sends an already-built proto message and
is what `sendMessage` uses internally; its options are `messageId`,
`participant`, `additionalAttributes`, `additionalNodes`, `useUserDevicesCache`,
`useCachedGroupMetadata`, `addBizAttributes`, `statusJidList`,
`groupDirectReceivers`, `awaitServerAck` and `newsletterSubscriberOnly`.
`sendMessage` always generates its own message id.

## Options accepted by sendMessage

| Option | Meaning |
|---|---|
| `quoted` | The message to reply to (`{ key, message }` from an earlier upsert) |
| `timestamp` | Send timestamp (Date or seconds) |
| `ephemeralExpiration` | Seconds for disappearing messages (defaults to 7 days when the option is truthy) |
| `statusJidList` | Extra recipients for a `status@broadcast` post |
| `statusMentions` | Array of user/group JIDs mentioned in a status (max 5) |
| `newsletterSubscriberOnly` | Marks a channel post as subscriber-only |
| `additionalAttributes` / `additionalNodes` | Raw stanza attributes / child nodes |
| `useCachedGroupMetadata` | Use `cachedGroupMetadata` for group sends |
| `delayMs` | Delay between album children / mention notices (default 1500) |
| `mediaUploadTimeoutMs` | Upload timeout for media |
| `association` / `albumParentKey` | Link the message to a parent (see [Modifying messages](modifying-messages.md)) |
| `scheduledTimestamp` | Schedule the message for later (Date or unix seconds) |
| `backgroundColor`, `font` | Bubble style; `backgroundColor` is a number or hex string and also colors voice notes |
| `broadcast` | Treat the send as a broadcast (used by association validation) |

## Text

```js
await sock.sendMessage(jid, { text: 'hello' })
```

Long text with a link is turned into an `extendedTextMessage` with a link
preview generated from the first URL (`getUrlInfo`). Put `linkPreview` in the
content to override it, or a `favicon` to attach a custom favicon.
`backgroundColor` and `font` (options) style the bubble.

### Mentions

```js
await sock.sendMessage(jid, {
  text: 'hi @6281234567890 @everyone',
  mentions: ['6281234567890@s.whatsapp.net'],
  mentionAll: true
})
```

`mentions` fills `contextInfo.mentionedJid`; `mentionAll` sets
`contextInfo.nonJidMentions = 1`. Both are applied to the first content type in
the message.

### Reply / quote

```js
await sock.sendMessage(jid, { text: 'see above' }, { quoted: received })
```

The quote is attached as `contextInfo` (`stanzaId`, `participant`,
`quotedMessage`). `contextInfo.remoteJid` is only set when the quote comes from
another chat - a device suffix or the LID/PN alias of the same 1:1 chat is not
another chat. A plain-text reply is sent as `extendedTextMessage` so it has
somewhere to carry the quote, `participant` is normalised, and the quoted
payload is copied before its own `contextInfo` is stripped, so the message you
quoted is not mutated. A channel post can only quote the same channel:

```js
await sock.sendMessage('123@newsletter', { text: 'post' }, { quoted: channelPost })
```

## Media

```js
// image
await sock.sendMessage(jid, { image: { url: './photo.jpg' }, caption: 'hi' })

// video
await sock.sendMessage(jid, { video: { url: './clip.mp4' }, caption: 'clip' })

// audio (voice note with waveform)
await sock.sendMessage(jid, { audio: { url: './voice.ogg' }, ptt: true })

// document
await sock.sendMessage(jid, { document: { url: './file.pdf' }, fileName: 'file.pdf', mimetype: 'application/pdf' })

// sticker
await sock.sendMessage(jid, { sticker: { url: './sticker.webp' } })

// gif (video with gifPlayback)
await sock.sendMessage(jid, { video: { url: './anim.mp4' }, gifPlayback: true })

// video note (round PTV)
await sock.sendMessage(jid, { video: { url: './note.mp4' }, ptv: true })
```

Media can be a `Buffer`, `{ url }` (an `http(s)` URL, a `data:` URL or a local
file path), or `{ stream }` - whatever `getStream` accepts. The library uploads
it, computes the thumbnail (with `sharp`, `@napi-rs/image` or `jimp`), the audio
duration from container headers and the voice-note waveform via ffmpeg, and
reads MP4
duration and display size from the file when you do not provide `seconds`,
`width` or `height`. See [Media](media.md).

`isAiSticker: true` on a sticker marks the uploaded media type as
`genai_sticker`.

### Sticker with sound

```js
await sock.sendMessage(jid, {
  sticker: { url: './sticker.webp' },
  sound: { url: './sound.ogg' } // Ogg Opus or MP4/M4A
})
```

The sound must be Ogg Opus or MP4/M4A, at most 1 MB and 30 seconds; it is
uploaded as an `audioMessage` attached to the sticker and the result is wrapped
in `audioStickerMessage` (older clients skip it). Sending a sound sticker to a
channel, a status or a bot chat is rejected with a 400 `HttpError`, as WA Web
does.

### Replying with a sticker

`quoted` works with any content type, stickers included:

```js
// reply with a plain sticker
await sock.sendMessage(jid, { sticker: { url: './sticker.webp' } }, { quoted: received })

// reply with a sticker that also carries sound
await sock.sendMessage(
  jid,
  { sticker: { url: './sticker.webp' }, sound: { url: './sound.ogg' } },
  { quoted: received }
)
```

The quote is attached to the `stickerMessage` itself. For a sound sticker the
sticker is wrapped in `audioStickerMessage`, so the quote is written on the
inner `stickerMessage` (the wrapper has no context info field) - this keeps the
reply visible on clients that render sound stickers.

### Album

```js
await sock.sendMessage(jid, {
  album: [
    { image: { url: './a.jpg' }, caption: 'one' },
    { video: { url: './b.mp4' } }
  ]
})
```

An album needs at least two image/video entries. Each child is sent as its own
message associated with the album parent (`AssociationType.MEDIA_ALBUM`) with a
`delayMs` (default 1500 ms) between them.

### Sticker pack

```js
await sock.sendMessage(jid, {
  stickers: [
    { data: { url: './s1.webp' }, emojis: ['✨'] },
    { data: { url: './s2.webp' }, isLottie: false }
  ],
  cover: { url: './cover.jpg' },
  name: 'My pack',
  publisher: 'me',
  description: 'a pack'
})
```

Limits enforced by `prepareStickerPackMessage`: 1 to 60 stickers, each at most
1 MB after conversion to WebP, a cover is required, and an image library
(`sharp` or `@napi-rs/image`) must be installed. Stickers are converted to
512x512 WebP and zipped.

The Baileys 7.3 `stickerPack` option builds the same message from
`StickerPackOptions` with the upstream encoder (`lib/Utils/sticker-pack.js`),
which also renders a preview and keeps the pack under WhatsApp's ZIP limits:

```js
await sock.sendMessage(jid, {
  stickerPack: {
    name: 'Cats',
    publisher: 'me',
    cover: { url: './cover.png' },
    description: 'cat stickers',
    stickers: [{ data: { url: './cat.webp' }, emojis: ['😺'] }]
  }
})
```

`stickerPack` requires `name`, `publisher` and a cover; `packId` may only use
letters, digits, `.`, `_` and `-`. The low-level pieces are exported too:
`buildStoredZip(entries)`, `MAX_STICKERS_PER_PACK`, `MAX_STICKER_PACK_EMOJIS`
and `MAX_STICKER_PACK_ENTRY_BYTES`.

## Scheduling a message

```js
const sent = await sock.sendMessage(jid, { text: 'later' }, {
  scheduledTimestamp: Math.floor(Date.now() / 1000) + 3600 // or a Date
})
await sock.unscheduleMessage(jid, sent.key)
```

Only text, one image or one video (not view once) can be scheduled, for a time
in the future, in individual chats and groups. Edits, deletes, associations and
statuses cannot be scheduled. The message is wrapped in a
`conditionalRevealMessage` and accepted only after the server acks it;
`getUnschedulableReason(message)` and `SCHEDULED_MESSAGE_RETENTION_SECONDS` are
exported from `lib/Utils/scheduled-messages.js`. The server's reveal and post
notifications are handled by the socket, which emits the revealed message as
`messages.upsert` and updates it as `messages.update`.

## Wrappers and modifiers

These keys can be combined with any content:

```js
// view once
await sock.sendMessage(jid, { image: { url: './once.jpg' }, viewOnce: true })
// view once (v2 / v2 extension variants)
await sock.sendMessage(jid, { video: { url: './once.mp4' }, viewOnceV2: true })

// ephemeral wrapper on the message itself
await sock.sendMessage(jid, { text: 'boom', ephemeral: true })

// spoiler (hidden until tapped)
await sock.sendMessage(jid, { text: 'spoiler', spoiler: true })

// group status post
await sock.sendMessage(groupJid, { text: 'meeting moved', groupStatus: true })

// lottie sticker
await sock.sendMessage(jid, { sticker: { url: './anim.webp' }, isLottie: true })

// AI icon (private chats only)
await sock.sendMessage(jid, { text: 'from the bot', ai: true })

// raw: return the content object as-is
await sock.sendMessage(jid, { raw: true, conversation: 'already a proto field' })
```

- `viewOnce`, `viewOnceV2`, `viewOnceV2Extension` wrap the message and mark the
  inner media `viewOnce`.
- `ephemeral` wraps it in an `ephemeralMessage`.
- `spoiler` sets `contextInfo.isSpoiler` and wraps in `spoilerMessage`.
- `groupStatus` sets `contextInfo.isGroupStatus` and wraps in
  `groupStatusMessageV2` (see [Statuses](statuses.md)).
- `ai: true` adds `bot biz_bot="1"` and the bot support payload; it throws for
  anything but a private chat.
- `raw: true` short-circuits generation entirely: the rest of the content
  object is returned as the message.

## Code blocks, tables, links and rich responses

```js
// code block
await sock.sendMessage(jid, { code: 'const x = 1', language: 'javascript' })

// table (first row is the header unless noHeading is true)
await sock.sendMessage(jid, { table: [['a', 'b'], ['1', '2']], title: 'Numbers' })

// links with inline citation entities
await sock.sendMessage(jid, { links: [{ text: 'see', url: 'https://example.com', title: 'Example' }] })

// fully custom rich response
await sock.sendMessage(jid, {
  richResponse: [
    { text: 'intro' },
    { code: [{ highlightType: 1, codeContent: 'x' }], language: 'javascript' },
    { table: [['h'], ['v']], title: 'T' }
  ]
})
```

These are built by `prepareRichResponseMessage` into a
`richResponseMessage` wrapped in a `botForwardedMessage`, with a generated
`unifiedResponse` payload. Optional fields include `headerText`, `contentText`,
`footerText`, `disclaimerText`, `inlineImage`, `inlineVideo`, `latex`, `items`,
`posts`, `products` and `suggested`. Code is tokenized by `tokenizeCode` for
syntax highlighting (comments, strings, keywords, methods, numbers).

## External ad reply

```js
await sock.sendMessage(jid, {
  text: 'check this',
  externalAdReply: {
    title: 'Title',
    body: 'Body',
    thumbnail: thumbnailBuffer, // must be a Buffer
    url: 'https://example.com',
    largeThumbnail: true
  }
})
```

The reply is attached to the first content's `contextInfo.externalAdReply`.
`thumbnail` must be a `Buffer`; `url` falls back to the project donation URL
when missing.

## Secure meta label

```js
await sock.sendMessage(jid, { text: 'verified', secureMetaServiceLabel: true })
```

A truthy `secureMetaServiceLabel` makes the stanza carry a `<biz>` node with
quality-control metadata (the same node interactive messages get).

## Payment messages

```js
// payment invite
await sock.sendMessage(jid, { paymentInviteServiceType: 1 })

// request money, with a text or sticker note
await sock.sendMessage(jid, { text: 'dinner', requestPaymentFrom: '6281234567890@s.whatsapp.net' })

// invoice with an image or document attachment
await sock.sendMessage(jid, { image: { url: './receipt.png' }, invoiceNote: 'table 4' })
```

- `paymentInviteServiceType` builds a `paymentInviteMessage`.
- `requestPaymentFrom` builds a `requestPaymentMessage`; the note must be a text
  or sticker message.
- `invoiceNote` builds an `invoiceMessage` and requires an image or document.

## Product messages

```js
await sock.sendMessage(jid, {
  businessOwnerJid: '1234567890@s.whatsapp.net',
  product: {
    title: 'Shirt',
    description: 'cotton',
    currencyCode: 'USD',
    priceAmount1000: 20000,
    retailerId: 'sku-1',
    productImage: { url: './shirt.jpg' }
  }
})
```

`businessOwnerJid` is required. Currency, price and title fall back to defaults
(`IDR`, 1000, the library name) when omitted.

## More content types

```js
// contacts (one contact -> contactMessage, many -> contactsArrayMessage)
await sock.sendMessage(jid, { contacts: { displayName: 'A', contacts: [{ vcard: 'BEGIN:VCARD...' }] } })
// location
await sock.sendMessage(jid, { location: { degreesLatitude: -6.2, degreesLongitude: 106.8 } })

// reaction
await sock.sendMessage(jid, { react: { text: '👍', key: received.key } })

// forward
await sock.sendMessage(jid, { forward: received, force: true })

// group invite
await sock.sendMessage(jid, { groupInvite: { jid: groupJid, inviteCode: code, inviteExpiration: 0, subject: 'G', text: 'join' } })

// pin / keep in chat
await sock.sendMessage(jid, { pin: received.key, type: 1, time: 86400 })
await sock.sendMessage(jid, { keep: received.key, type: 1 })
await sock.sendMessage(jid, { unkeep: received.key })

// disappearing messages toggle in a group
await sock.sendMessage(groupJid, { disappearingMessagesInChat: 86400 })

// poll, poll result snapshot, poll vote
await sock.sendMessage(jid, { poll: { name: 'Lunch?', values: ['A', 'B'], selectableCount: 1 } })
await sock.sendMessage(jid, { pollResult: { name: 'Lunch?', votes: [{ name: 'A', voteCount: 1 }] } })
await sock.sendMessage(jid, { pollUpdate: { key: pollMsg.key, vote: encryptedVote } })

// event (reminderOffsetSec is a whole number of seconds, 0 or more)
await sock.sendMessage(jid, { event: { name: 'Meet', startDate: new Date(), description: 'x', reminderOffsetSec: 600 } })

// share / request phone number / request location
await sock.sendMessage(jid, { sharePhoneNumber: true })
await sock.sendMessage(jid, { requestPhoneNumber: true })
await sock.sendMessage(jid, { requestLocation: true })

// limit sharing
await sock.sendMessage(jid, { limitSharing: true })

// order message (thumbnail must be a Buffer)
await sock.sendMessage(jid, { orderText: '2 coffees', thumbnail: thumbnailBuffer })
```

Interactive contents (buttons, lists, templates, carousels, native flow) have
their own page: [Interactive messages](interactive-messages.md).

### Building a poll vote

`buildPollVoteMessage` encrypts a vote for a poll when you already have its
`messageSecret` and the sender JIDs, and `buildEventResponseMessage` does the
same for an event answer (`going`, `notGoing`, `maybe`):

```js
import { buildPollVoteMessage } from 'llamabaileys'

const { pollUpdateMessage } = buildPollVoteMessage(
  { key: pollMsg.key, selectedOptions: ['A'] }, // option names or 32-byte hashes
  pollMsg.messageContextInfo.messageSecret,
  { originalSender: pollMsg.key.participant || pollMsg.key.remoteJid, addonSender: sock.user.id }
)
await sock.sendMessage(jid, { pollUpdate: { key: pollMsg.key, vote: pollUpdateMessage.vote } })
```

`getAddonMetaAttrs(message)` returns the `<meta>` attributes a vote or event
answer needs (`{ polltype: 'vote', content_type: 'add_on' }` or
`{ event_type: 'response' }`); the socket adds them automatically.

## Status broadcasts

```js
// post a status to everybody who should see it
await sock.sendMessage('status@broadcast', { text: 'new drop' }, { statusJidList: [...] })

// post a status that mentions up to five users/groups
await sock.sendMessage('status@broadcast', { text: 'new drop' }, {
  statusMentions: ['628123@s.whatsapp.net', '123456@g.us'],
  statusJidList: [...]
})

// array jid: send a status and its mention notices to all of these
await sock.sendMessage(['628123@s.whatsapp.net', '123456@g.us'], { text: 'hey' })
```

`statusMentions` is only valid for `status@broadcast`, accepts user/group JIDs
and at most `MAX_STATUS_MENTIONS` (5) targets. The array form resolves group
participants, sends the status, and then sends a `statusMentionMessage` /
`groupStatusMentionMessage` notice to each target with `delayMs` between them.
See [Statuses](statuses.md).

## See also

- [Interactive messages](interactive-messages.md)
- [Modifying messages](modifying-messages.md)
- [Media](media.md)
- [Events](events.md)
