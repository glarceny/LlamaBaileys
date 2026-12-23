# Privacy

Privacy methods live in `lib/Socket/chats.js`; blocklist and label events are
documented in [Events](events.md).

## Read your privacy settings

```js
const settings = await sock.fetchPrivacySettings()
// { last: 'contacts', online: 'all', profile: 'contacts', status: 'contacts',
//   readreceipts: 'all', groupadd: 'contacts', ... }
```

`fetchPrivacySettings(force?)` caches the answer; pass `true` to re-query.
Values are the server's category values (for example `all`, `contacts`,
`none`). The library reads `readreceipts` itself to decide between `read` and
`read-self` receipts.

## Change a setting

```js
await sock.updateLastSeenPrivacy('contacts')
await sock.updateOnlinePrivacy('all')
await sock.updateProfilePicturePrivacy('contacts')
await sock.updateStatusPrivacy('contacts')
await sock.updateReadReceiptsPrivacy('all')
await sock.updateGroupsAddPrivacy('contacts')
await sock.updateMessagesPrivacy('contacts')
await sock.updateCallPrivacy('contacts')

await sock.updateDefaultDisappearingMode(86400)
await sock.updateDisableLinkPreviewsPrivacy(true)
```

Each `update*Privacy` sends a `<privacy><category name="..." value="..."/></privacy>`
set query (categories: `last`, `online`, `profile`, `status`, `readreceipts`,
`groupadd`, `messages`, `calladd`). The values are passed through to the
server.

## Blocklist

```js
const blocked = await sock.fetchBlocklist() // JID[]
await sock.updateBlockStatus(jid, 'block')
await sock.updateBlockStatus(jid, 'unblock')
```

`updateBlockStatus` resolves the LID/PN counterpart before sending: a block
needs both the LID and the PN, an unblock sends the LID. It throws (400) when
the mapping cannot be resolved.

Blocklist changes arrive as:

```js
sock.ev.on('blocklist.update', ({ blocklist, type }) => {})
// type: 'add' | 'remove'
```

## Profile

```js
await sock.updateProfileName('My bot')
await sock.updateProfileStatus('available')
await sock.updateProfilePicture(myJid, imageBuffer)      // dimensions optional
await sock.removeProfilePicture(myJid)

const url = await sock.profilePictureUrl(jid, 'image', 5000)
```

`profilePictureUrl(jid, type = 'image', timeoutMs = 5000, shouldIncludeTcToken = true)`
returns the URL or undefined. It only attaches a trusted-contact token for
user JIDs that are not yourself. If you pass no `jid` to
`updateProfilePicture`/`removeProfilePicture`, they throw.

## Usernames

Your account can have a username (shown as `@name`) and an optional username key
(PIN) that people must know to find you by it.

```js
import { isUsernameKey, validateUsername } from 'llamabaileys'

validateUsername('my.handle')  // undefined, valid
validateUsername('bad..name')  // 'INVALID_PERIODS'
isUsernameKey('1234')          // true, 4 digits or 6 uppercase letters/digits

const me = await sock.getUsername()             // { username, state, key }
await sock.checkUsernameAvailability('my.handle') // { available, suggestions }
await sock.setUsername('my.handle')
await sock.setUsernameKey('1234')
await sock.fetchUsernames('123@s.whatsapp.net') // [{ id, username }]
const found = await sock.resolveUsername('my.handle', { key: '1234' })
// { lid, username } | { keyRequired: true } | null
await sock.removeUsernameKey()
await sock.removeUsername()
```

Usernames learned from messages, receipts, group metadata and the blocklist are
emitted as `contacts.update` (and `contacts.upsert` when resolved). The helper
`getGroupMetadataUsernames(metadata)` returns the username updates a group
metadata object carries, if you want to feed them to `sock.learnUsernames()`
yourself. Errors from WhatsApp carry a `UsernameErrorCode` value on
`error.output.statusCode` (for example `NOT_AVAILABLE` = 40601).

## Contacts

```js
await sock.addOrEditContact(jid, { firstName: 'A', lastName: 'B', saveOnPrimaryAddressbook: true })
await sock.removeContact(jid)
```

These are app-state contact actions; changes show up as
`contacts.upsert`/`contacts.update`.

## Labels and stars

```js
await sock.addLabel(jid, { id: '1', name: 'VIP', color: 1 })
await sock.addChatLabel(jid, '1')
await sock.removeChatLabel(jid, '1')
await sock.addMessageLabel(jid, messageId, '1')
await sock.removeMessageLabel(jid, messageId, '1')

await sock.star(jid, [message], true) // star or unstar
```

Label changes arrive as `labels.edit` and `labels.association`.

## Quick replies

```js
await sock.addOrEditQuickReply({ shortcut: '/hi', message: 'hello', keywords: ['hi'], timestamp: Date.now() })
await sock.removeQuickReply(timestamp)
```

## Low-level chat modification

`chatModify(mod, jid)` writes app-state patches. Supported `mod` keys include
`mute`, `archive`, `markRead`, `deleteForMe`, `delete`, `clear`, `pin`,
`contact`, `addLabel`, `addChatLabel`, `removeChatLabel`, `addMessageLabel`,
`removeMessageLabel`, `quickReply`, `star`, `disableLinkPreviews`,
`pushNameSetting`, `chatAssignment` and `groupHistoryToggle`. `archive`,
`markRead` and `clear` accept `lastMessages` to bound the change. Some keys
need the last messages sorted newest-first.

An unsupported key throws `not supported`.
