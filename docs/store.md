# Store

`makeInMemoryStore` keeps chats, contacts, messages, presences, labels and
group metadata in memory, fed by socket events.

```js
import { makeInMemoryStore } from 'llamabaileys'

const store = makeInMemoryStore({ logger })
store.bind(sock.ev)
```

## Configuration

```js
const store = makeInMemoryStore({
  socket,                // optional, used to resolve contact/profile images
  logger,                // defaults to the library logger
  chatKey: waChatKey(true),     // sort key for chats (pinned first by default)
  labelAssociationKey,
  maxMessagesPerChat: 500      // optional cap per chat
})
```

`maxMessagesPerChat` evicts the oldest messages of a chat when the list grows
past the cap (also applied when loading from JSON).

## What it exposes

```js
store.chats          // KeyedDB of chats
store.contacts       // { [jid]: Contact }
store.messages       // { [jid]: ordered dictionary of messages }
store.groupMetadata  // { [jid]: GroupMetadata }
store.presences      // { [jid]: { [participant]: presence } }
store.labels         // ObjectRepository
store.labelAssociations // KeyedDB
store.state          // latest connection.update payload
```

## Reading

```js
await store.loadMessage(jid, id)
await store.mostRecentMessage(jid)
await store.fetchMessageReceipts({ remoteJid, id })
await store.fetchGroupMetadata(jid, sock)
await store.fetchImageUrl(jid, sock)
store.getLabels()
store.getChatLabels(jid)
store.getMessageLabels(messageId)
```

`loadMessages(jid, count, cursor)` reads from the in-memory list only (the
legacy on-demand fetch through the socket is gone); pass
`{ before: { id } }` or `{ after: { id } }` as cursor.

## Persistence

```js
store.writeToFile('store.json')
store.readFromFile('store.json')
```

`writeToFile` serialises `toJSON()` (`{ chats, contacts, messages, labels, labelAssociations }`) with `JSON.stringify`.
`readFromFile`:

- does nothing if the file does not exist,
- quarantines a corrupt file as `<path>.corrupt` and starts empty instead of
  crashing,
- logs and ignores a file whose contents cannot be loaded.

You can also call `toJSON()` / `fromJSON(json)` yourself.

## What it listens to

`bind(ev)` handles `connection.update`, `messaging-history.set` (skipped for
ON_DEMAND syncs), `contacts.upsert`/`contacts.update`, `chats.upsert`/`update`/
`delete`, `labels.edit`/`labels.association`, `presence.update`,
`messages.upsert` (for `append` and `notify`; emits a `chats.upsert` for a new
chat on live messages), `messages.update`, `messages.delete`,
`groups.update`, `group-participants.update`, `message-receipt.update` and
`messages.reaction`.

A persistent store is strongly recommended for long-running bots: the add-on
pipeline falls back to your `getMessage` when a message secret is not in the key
store.
