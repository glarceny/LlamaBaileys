# Modifying messages

Edits, deletes, pins and keeps are sent with `sendMessage` and target an
existing message key.

## Edit

```js
const sent = await sock.sendMessage(jid, { text: 'hello' })

await sock.sendMessage(jid, { text: 'hello, edited', edit: sent.key })
```

The content is wrapped in a `protocolMessage` of type `MESSAGE_EDIT` carrying
the edited message and `timestampMs`. The stanza gets `edit="1"`. For channels
the edit is sent through the channel mutation path instead: the stanza addresses
the original post ID with `edit="3"` and carries the edited payload.

On the receiving side an edit is applied only if it arrives within **20
minutes** of the parent message (`MESSAGE_EDIT_WINDOW_SECONDS = 20 * 60`), and
only when the editor is the parent's author. Decrypted edits are surfaced as:

```js
sock.ev.on('messages.update', updates => {
  for (const { key, update } of updates) {
    if (update.message?.editedMessage) {
      console.log(key.id, 'edited to', update.message.editedMessage.message)
    }
  }
})
```

## Delete (revoke)

```js
await sock.sendMessage(jid, { delete: sent.key })
```

This sends a `protocolMessage` of type `REVOKE` and sets `edit="7"`. When you
delete another participant's message in a group as an admin, the attribute is
`edit="8"` instead. A channel delete uses the channel mutation path: it
addresses the original post ID, carries no payload and sets `edit="8"`. The
stored message secret of the revoked message is forgotten.

## Pin / unpin

```js
await sock.sendMessage(jid, { pin: received.key, type: 1, time: 86400 })
await sock.sendMessage(jid, { pin: received.key, type: 2 })
```

`type` is the proto `PinInChatMessage.Type`: `1` pins for everyone
(`PIN_FOR_ALL`), `2` unpins (`UNPIN_FOR_ALL`). `time` (seconds) is the pin
duration and defaults to 86400 for pins; the stanza carries `edit="2"`.

## Keep in chat

```js
await sock.sendMessage(jid, { keep: received.key, type: 1 })
await sock.sendMessage(jid, { unkeep: received.key })
```

Builds a `keepInChatMessage` with the given `KeepType` (1 keeps, 2 undoes the
keep) and a timestamp. `unkeep` always sends `UNDO_KEEP_FOR_ALL`; without
`type`, `keep` sends `KEEP_FOR_ALL`. The key must have an `id` and a
`remoteJid`, and only the wire fields (`remoteJid`, `fromMe`, `id`,
`participant`) are copied. It uses `edit="7"`, the same stanza class as a
delete.

## Poll and event summaries

`getAggregateVotesInPollMessage({ message, pollUpdates }, meId)` and
`getAggregateResponsesInEventMessage({ eventResponses }, meId)` group the
updates a poll or event received. Poll option hashes are compared as base64,
the encoding WhatsApp uses:

```js
import { getAggregateVotesInPollMessage } from 'llamabaileys'

const summary = getAggregateVotesInPollMessage({ message: pollMsg, pollUpdates: pollMsg.pollUpdates })
// [{ name: 'A', voters: ['628...@s.whatsapp.net'] }, { name: 'B', voters: [] }, ...]
```

Event responses are read from `response` (live `messages.update`) or
`eventResponseMessage` (history sync), so both sources count.

## Association-based linked messages

A message can be linked to a parent with the `association` option:

```js
await sock.sendMessage(jid, {
  image: { url: './hd.jpg' },
  association: { type: 'HD', parent: sent.key }
})
```

`parent` may be a message key or an object with a `key` property. The older
`albumParentKey` option is equivalent to an explicit `MEDIA_ALBUM`
association:

```js
await sock.sendMessage(jid, { image: { url: './child.jpg' }, albumParentKey: albumParent.key })
```

### Accepted association names

From `messageAssociationTypes` (`lib/Types/MessageAssociation.js`):

`UNKNOWN`, `MEDIA_ALBUM`, `BOT_PLUGIN`, `EVENT_COVER_IMAGE`, `STATUS_POLL`,
`HD_VIDEO_DUAL_UPLOAD`, `STATUS_EXTERNAL_RESHARE`, `MEDIA_POLL`,
`STATUS_ADD_YOURS`, `STATUS_NOTIFICATION`, `HD_IMAGE_DUAL_UPLOAD`,
`STICKER_ANNOTATION`, `MOTION_PHOTO`, `STATUS_LINK_ACTION`, `VIEW_ALL_REPLIES`,
`STATUS_ADD_YOURS_AI_IMAGINE`, `STATUS_QUESTION`, `STATUS_ADD_YOURS_DIWALI`,
`STATUS_REACTION`, `HEVC_VIDEO_DUAL_UPLOAD`, `POLL_ADD_OPTION`,
`AV1_VIDEO_DUAL_UPLOAD`, `STREAMED_HD_VIDEO_DUAL_UPLOAD`,
`ORIGINAL_VIDEO_DUAL_UPLOAD`, `ORIGINAL_IMAGE_DUAL_UPLOAD`,
`STREAMED_HEVC_VIDEO_DUAL_UPLOAD`.

`HD` is a shortcut that resolves to `HD_IMAGE_DUAL_UPLOAD` or
`HD_VIDEO_DUAL_UPLOAD` depending on the media you send.

### HD media

```js
const original = await sock.sendMessage(jid, { image: { url: './photo.jpg' } })
await sock.sendMessage(jid, {
  image: { url: './photo-hd.jpg' },
  association: { type: 'HD', parent: original.key }
})
```

The HD copy is only sent after the parent was acknowledged by the server. An
HD image stanza carries
`<meta message_association_type="hd_image_dual_upload">` (channels also get
the association meta for HD video). `HD` requires a regular image or video: it
is rejected for edits, view-once, broadcasts/statuses and PTV/GIF videos.

### Image poll

```js
const poll = await sock.sendMessage(jid, { poll: { name: 'Best?', values: ['A', 'B'], selectableCount: 1 } })
await sock.sendMessage(jid, {
  image: { url: './option-a.jpg' },
  caption: 'A',
  association: { type: 'MEDIA_POLL', parent: poll.key }
})
```

The image is wrapped in `pollCreationOptionImageMessage`; use the poll option
name as the caption.

### Album associations

Albums sent with the `album` content key already associate each child with the
album parent (`MEDIA_ALBUM`). You can also associate a single message
explicitly:

```js
await sock.sendMessage(jid, {
  video: { url: './extra.mp4' },
  association: { type: 'MEDIA_ALBUM', parent: albumKey }
})
```

Album children are sent immediately (they do not wait for the parent ack).

### What the library does with the child

`associateMessage` writes
`messageContextInfo.messageAssociation = { associationType, parentMessageKey }`
on the child. HD images outside channels are wrapped in
`associatedChildMessage` so clients that do not understand the association
skip the child instead of showing it; `normalizeMessageContent` unwraps it on
receive. Poll option images are wrapped in `pollCreationOptionImageMessage`.

### Validation errors

Invalid combinations throw an `HttpError` with status 400, for example using
both `association` and `albumParentKey`, an unknown association type, an HD
association on a video when you sent an image, or an HD image that is actually
a PTV/GIF/view-once/edit.

## Sticker annotation

`STICKER_ANNOTATION` (association type 11) is the proto's "sticker annotation or
reaction to a message". WhatsApp Web only *receives* it, but you can send one
with the generic association option:

```js
await sock.sendMessage(jid, { sticker: { url: './sticker.webp' } }, {
  association: { type: 'STICKER_ANNOTATION', parent: received }
})
```

This is an association, not an emoji reaction: the client decides how (or
whether) to render it, so test it on the target phone. A real
`ReactionMessage` only carries emoji text.

## The edit window

WhatsApp only applies an edit within about **20 minutes** of the parent message
(`MESSAGE_EDIT_WINDOW_SECONDS`). Edits that arrive later are not applied and the
recipient can see a placeholder bubble instead.

LlamaBaileys enforces the same limit when it receives an edit, and it warns at
send time when the parent is already too old:

```
{ parentId, ageSeconds, windowSeconds } editing a message older than the WhatsApp edit window
```

Choose what happens with `lateEditFallback` on the socket:

| Value | Behaviour |
|---|---|
| `'warn'` (default) | log a warning and send the edit anyway |
| `'send'` | send the new content as a normal message instead of an edit the client cannot apply |
| `'reject'` | throw a 400 error (`rejectLateEdits: true` is the old alias) |

`'send'` is the safe choice for long streams: the recipient gets the final text as
a new bubble instead of a placeholder.

For long streams that keep editing one message, rotate the placeholder: after
about 15 minutes send the last edit to the old message (best effort), then send a
new message and continue streaming there. This keeps every edit inside the
window.
