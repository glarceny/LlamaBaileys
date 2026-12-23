# Events

Events are emitted on `sock.ev` (an event buffer built by `makeEventBuffer`).
This is the complete list of event names emitted by the library, with their
payload shapes taken from the emit sites.

During history sync important events are buffered and flushed together; the
buffer also emits a generic `event` event carrying
`{ [eventName]: payload }`, which the buffer re-emits as the individual event.

## Connection and credentials

| Event | Payload |
|---|---|
| `connection.update` | `{ connection?: 'connecting' \| 'open' \| 'close', qr?, isNewLogin?, receivedPendingNotifications?, isOnline?, reachoutTimeLock?, lastDisconnect? }` |
| `creds.update` | A partial credentials object; persist it with your `saveCreds` |

`lastDisconnect` is `{ error, date }`. `reachoutTimeLock` is
`{ isActive, timeEnforcementEnds, enforcementType }`. `qr` is the raw QR string
(the ASCII rendering is printed when `printQRInTerminal` is set).

## Messages

| Event | Payload |
|---|---|
| `messages.upsert` | `{ messages: WAMessage[], type: 'notify' \| 'append' }` |
| `messages.update` | `Array<{ key: WAMessageKey, update }>` |
| `messages.reaction` | `Array<{ key, reaction: proto.Message.ReactionMessage }>` |
| `messages.delete` | `{ keys: WAMessageKey[] }` (consumers such as the store also understand `{ all: true, jid }`) |
| `messages.media-update` | `Array<{ key, media?: { directPath, url }, error? }>` |
| `message-receipt.update` | `Array<{ key, receipt: { userJid, receiptTimestamp? \| readTimestamp? } }>` |
| `message-capping.update` | The `xwa2_notify_new_chat_messages_capping_info_update` payload |

`messages.update[].update` may contain `status` and `messageTimestamp` (acks),
`message` (edits, revokes, media refresh), `pollUpdates`, `eventResponses`,
`starred`, `messageStubType` + `key` (revoked), and so on.

`messages.upsert` with `type: 'notify'` is a live message; `'append'` is one
received from history, offline delivery, or emitted by the library itself for a
message you sent (`emitOwnEvents`, default true).

## Chats and contacts

| Event | Payload |
|---|---|
| `chats.upsert` | `Chat[]` (`{ id, name?, conversationTimestamp?, unreadCount?, ... }`) |
| `chats.update` | `Partial<Chat>[]` with `id`, plus `conditional` for history-sync updates |
| `chats.delete` | `string[]` of chat JIDs |
| `chats.lock` | `{ id, locked: boolean }` |
| `contacts.upsert` | `Contact[]` |
| `contacts.update` | `Partial<Contact>[]` (`{ id, notify?, verifiedName?, imgUrl?: 'changed' \| 'removed' }`) |

## Groups

| Event | Payload |
|---|---|
| `groups.upsert` | `GroupMetadata[]` (new groups, with `author`, `authorPn`, `authorUsername`) |
| `groups.update` | `Partial<GroupMetadata>[]` |
| `group-participants.update` | `{ id, author, authorPn, authorUsername, participants: [{ id, phoneNumber, lid, username, admin }], action }` |
| `group.join-request` | `{ id, author, authorPn, authorUsername, participant, participantPn, action, method }` |
| `group.member-tag.update` | `{ groupId, label, participant, participantAlt, messageTimestamp }` |

`action` for participants is `add`, `remove`, `promote`, `demote` or `modify`.
For join requests it is `created` or `revoked`/`rejected`, with `method` the
request method.

## Channels (newsletters)

| Event | Payload |
|---|---|
| `newsletter.reaction` | `{ id, server_id, reaction: { code, count } }` |
| `newsletter.view` | `{ id, server_id, count }` |
| `newsletter-participants.update` | `{ id, author, user, action, new_role }` |
| `newsletter-settings.update` | `{ id, update: { name?, description? } }` |

## History

| Event | Payload |
|---|---|
| `messaging-history.set` | `{ chats, contacts, messages, lidPnMappings, pastParticipants, syncType, progress, isLatest?, chunkOrder?, peerDataRequestSessionId? }` |
| `messaging-history.status` | `{ syncType, status: 'complete' \| 'paused', explicit: boolean }` |

`messaging-history.status` reports explicit completion (INITIAL_BOOTSTRAP,
RECENT at 100%) and a `paused` state after 120 s without a RECENT chunk.

## Presence and settings

| Event | Payload |
|---|---|
| `presence.update` | `{ id, presences: { [participantJid]: { lastKnownPresence, lastSeen?, groupOnlineCount? } } }` - `lastKnownPresence` is `'available'`, `'unavailable'`, `'composing'` or `'recording'` |
| `settings.update` | `{ setting: 'locale' \| 'timeFormat', value }` |

## Privacy, labels and mappings

| Event | Payload |
|---|---|
| `blocklist.update` | `{ blocklist: string[], type: 'add' \| 'remove' }` |
| `labels.edit` | `{ id, name, color, deleted, predefinedId? }` |
| `labels.association` | `{ type: 'add' \| 'remove', association }` |
| `lid-mapping.update` | `{ lid, pn }` |

## Calls

| Event | Payload |
|---|---|
| `call` | `[Call]` where `Call = { chatId, from, callerPn, id, date, offline, status, latencyMs?, isVideo?, isGroup?, groupJid? }` |

`status` is the call status from the stanza (`offer`, `ringing`, `accept`,
`reject`, `terminate`, `relaylatency`, `timeout`, ...). `isVideo`, `isGroup`
and `groupJid` are filled on the `offer` stanza and merged into later events for
the same call id.

## Business

| Event | Payload |
|---|---|
| `agent.update` | `{ id, name, deviceId, deleted, isMe, removed? }` |
| `chat-assignment.update` | `{ jid, agentId }` |

## Catch-all

| Event | Payload |
|---|---|
| `event` | `{ [eventName]: payload }` - the raw consolidated buffer event |

## Buffered event handling

While the socket buffers events (history sync, app-state resync), the event
buffer consolidates them before flushing:

- `messages.upsert` events that carry a `requestId` (a placeholder resend from
  the phone) bypass the buffer and are emitted at once. Updates, reactions and
  receipts that reached the buffered placeholder are folded into the recovered
  message, and the superseded placeholder is dropped.
- Chat updates whose `conditional` is not resolvable yet are queued per chat,
  in arrival order, and survive a flush. They are replayed on top of the chat
  when history sync finally delivers it; a newer update for the same chat
  supersedes the queued values.
- Message updates, reactions and receipts absorbed into a buffered message are
  remembered, so a recovered copy of that message keeps them.
- `groups.update` entries for one group are merged with the latest values; the
  actor fields (`author`, `authorPn`, `authorUsername`) are cleared unless the
  latest update sets them.

## Typical listener

```js
sock.ev.on('messages.upsert', ({ messages, type }) => {})
sock.ev.on('messages.update', updates => {})
sock.ev.on('connection.update', update => {})
sock.ev.on('creds.update', saveCreds)
```
