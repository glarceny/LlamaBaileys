# Statuses

A status is a message posted to `status@broadcast` (personal) or to a group
(group status). Statuses expire after 24 hours (`STATUS_EXPIRY_SECONDS`), and
the message-secret store drops their secrets at the same time.

## Personal status

```js
await sock.sendMessage('status@broadcast', { text: 'new drop' }, {
  statusJidList: ['628123@s.whatsapp.net', '123456@g.us']
})
```

Media works the same way:

```js
await sock.sendMessage('status@broadcast', { image: { url: './status.jpg' }, caption: 'hi' }, {
  statusJidList: [...]
})
```

`statusJidList` lists the recipients beyond the contacts the server already
knows.

## Group status

Post a status inside a group by setting `groupStatus` on the **content**:

```js
await sock.sendMessage(groupJid, { text: 'meeting moved', groupStatus: true })
```

This sets `contextInfo.isGroupStatus` on the content and wraps the message in
`groupStatusMessageV2` (`Message` field 103). Addons and protocol messages
(reactions, poll votes, edits, keeps, pins, ...) are never wrapped - WhatsApp
Web sends those to a group status as plain group messages with
`<meta is_group_status="true">`.

The same wrapping is available as a helper:

```js
import { wrapGroupStatusMessage, isGroupStatusStanza, isGroupStatusMessage } from 'llamabaileys'

const wrapped = wrapGroupStatusMessage({ conversation: 'hello' })
// { groupStatusMessageV2: { message: { extendedTextMessage: {...} } } }

isGroupStatusStanza(node)   // group <status> stanza or <meta is_group_status="true">
isGroupStatusMessage(msg)  // a group status post, or an addon flagged as one
```

`wrapGroupStatusMessage` converts a plain `conversation` into an
`extendedTextMessage`, looks through future-proof wrappers (view once,
ephemeral, ...) and does not mutate the caller's object.

## Status mentions

Mention up to five users or groups when posting a personal status:

```js
await sock.sendMessage('status@broadcast', { text: 'new drop' }, {
  statusMentions: ['628123@s.whatsapp.net', '123456@g.us'],
  statusJidList: [...]
})
```

Rules enforced in `sendMessage`:

- only allowed when the destination is `status@broadcast` (otherwise status
  400);
- every target must be a user or group JID (otherwise status 400);
- at most `MAX_STATUS_MENTIONS` = 5 targets.

The status stanza gets a `<meta><to jid="..."/></meta>` list, and after the
status is sent a notice is delivered to each target: `statusMentionMessage`
for users, `groupStatusMentionMessage` for groups, both wrapping
`protocolMessage { key, type: STATUS_MENTION_MESSAGE }`.

### Sending a status to many targets at once

`sendMessage` also accepts an array as the first argument:

```js
await sock.sendMessage(['628123@s.whatsapp.net', '123456@g.us'], { text: 'hey' })
```

It resolves group participants, posts the status to `status@broadcast` with
all of them in `statusJidList`, then sends a mention notice to each target,
waiting `delayMs` (default 1500 ms) between them.

## Reading a mention

```js
import { getStatusMention } from 'llamabaileys'

const notice = getStatusMention(msg.message)
if (notice) {
  console.log('mentioned in status', notice.statusId, 'group:', notice.isGroupMention)
}
```

`getStatusMention` returns
`{ statusId, statusKey, isGroupMention }` when the message is a status mention
notice (`protocolMessage.type === STATUS_MENTION_MESSAGE`), and `undefined`
otherwise.

The lower-level helpers are exported too:

```js
import { generateStatusMentionMessage, getStatusMentionMetaAttrs } from 'llamabaileys'

generateStatusMentionMessage(statusKey, target)
// user  -> { statusMentionMessage: { message: { protocolMessage } } }
// group -> { groupStatusMentionMessage: { message: { protocolMessage } } }

getStatusMentionMetaAttrs(target)
// user  -> { is_status_mention: 'true' }
// group -> { is_group_status_mention: 'true' }
```

`generateStatusMentionMessage` throws (status 400) when the status key has no
id.

## Delivery and receipts

- Incoming statuses are acknowledged and a delivery receipt is sent back to
  the sender; group status receipts carry `class="status"`, like WhatsApp Web
  (`isGroupStatusStanza` decides it).
- Delivery/read receipts for **your** statuses arrive as
  `message-receipt.update` entries:

```js
sock.ev.on('message-receipt.update', updates => {
  for (const { key, receipt } of updates) {
    // key: { remoteJid: 'status@broadcast', id, fromMe, participant }
    // receipt: { userJid, receiptTimestamp } or { userJid, readTimestamp }
  }
})
```

- For 1:1 chats the equivalent ack is a `messages.update` with
  `update.status` (`WebMessageInfo.Status`).
- Read receipts for statuses by default use `read` when your read-receipt
  privacy is `all`, otherwise `read-self` (handled by `readMessages`).

## See also

- [Sending messages](sending-messages.md) for the general content types
- [Privacy](privacy.md) for `updateStatusPrivacy`
- [Modifying messages](modifying-messages.md) for status add-ons
