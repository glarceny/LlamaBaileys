# Channels (newsletters)

A channel is a JID ending in `@newsletter`. Channels are addressed like any
other chat: `sock.sendMessage('123@newsletter', ...)`.

## Create

```js
const channel = await sock.newsletterCreate('My channel', 'optional description')
// { id, name, description, invite, subscribers, verification, picture,
//   mute_state, creation_time, owner: undefined }
```

`newsletterCreate` throws when the server reply has no id, and tolerates a
channel created without a picture, description or name.

## Metadata and following

```js
const meta = await sock.newsletterMetadata('jid', channelJid)    // or 'invite', code
await sock.newsletterFollow(channelJid)
await sock.newsletterUnfollow(channelJid)
await sock.newsletterMute(channelJid)
await sock.newsletterUnmute(channelJid)
const subscribed = await sock.newsletterSubscribed()
const subscribers = await sock.newsletterSubscribers(channelJid)
```

`newsletterMetadata(type, key)` accepts `type` `'jid'` or `'invite'` and fetches
creation time, full image and viewer metadata. It returns `null` for an
unparsable answer.

## Media

```js
await sock.sendMessage(channelJid, { image: { url: './banner.jpg' }, caption: 'hi' })
```

Channel media uses the newsletter upload paths (`NEWSLETTER_MEDIA_PATH_MAP`)
and raw (unencrypted) upload data. Only images and videos request a
server-generated thumbnail, and video/gif/PTV uploads request server
transcoding. Channel media types in that map: `image`, `video`, `audio`,
`document`, `sticker`, `gif`, `ptt`, `ptv`, `music-artwork`, `sticker-pack`,
`thumbnail-link`, `waffle-image` and `waffle-video`.

## Subscriber-only posts

```js
await sock.sendMessage(channelJid, { text: 'members only' }, {
  newsletterSubscriberOnly: true
})
```

The stanza gets a `<meta is_wamo_sub="true">`, like WhatsApp Web. It is ignored
for edits.

## Edit and delete

```js
const sent = await sock.sendMessage(channelJid, { text: 'hello' })
await sock.sendMessage(channelJid, { text: 'hello, fixed', edit: sent.key })
await sock.sendMessage(channelJid, { delete: sent.key })
```

Channel edits and deletes are sent through the channel mutation path: the
stanza addresses the original post ID, an edit carries the edited payload with
`edit="3"`, and a delete carries no payload with `edit="8"` (revoke). The key
must belong to the destination channel and carry an `id`; otherwise
`sendMessage` throws a 400 `HttpError`. Media in an edited post keeps its
server-generated thumbnail fields.

## Reactions

```js
await sock.newsletterReactMessage(channelJid, serverId, '👍')
await sock.newsletterReactMessage(channelJid, serverId, '') // remove
```

`serverId` is the message's server id (the `server_id` attribute, also stored on
received channel messages).

## Fetching messages

```js
const messages = await sock.newsletterFetchMessages('jid', channelJid, 50)
const older = await sock.newsletterFetchMessages('jid', channelJid, 50, undefined, beforeId)
const newer = await sock.newsletterFetchMessages('jid', channelJid, 50, afterId)
```

`type` is `'jid'` or `'key'`; `after` and `before` are optional server ids. The
returned messages are `WebMessageInfo` objects decoded from the channel's
plaintext nodes.

## Settings and admin

```js
await sock.newsletterUpdateName(channelJid, 'New name')
await sock.newsletterUpdateDescription(channelJid, 'New description')
await sock.newsletterUpdatePicture(channelJid, imageBuffer)
await sock.newsletterRemovePicture(channelJid)
await sock.newsletterUpdate(channelJid, { name: 'x' }) // raw settings update

const admins = await sock.newsletterAdminCount(channelJid)
await sock.newsletterChangeOwner(channelJid, newOwnerJid)
await sock.newsletterDemote(channelJid, userJid)
await sock.newsletterDelete(channelJid)
const live = await sock.subscribeNewsletterUpdates(channelJid) // { duration } or null
```

`newsletterUpdate` sends the given fields and always nulls `settings` in the
mutation, so use the dedicated helpers for name/description/picture.

## Channel events

```js
sock.ev.on('newsletter.reaction', ({ id, server_id, reaction: { code, count } }) => {})
sock.ev.on('newsletter.view', ({ id, server_id, count }) => {})
sock.ev.on('newsletter-participants.update', ({ id, author, user, action, new_role }) => {})
sock.ev.on('newsletter-settings.update', ({ id, update }) => {})
```

These are emitted from channel notifications. See [Events](events.md).
