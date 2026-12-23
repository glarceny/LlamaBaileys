# Groups

Group methods live in `lib/Socket/groups.js`; community methods in
`lib/Socket/communities.js`. All are available on the socket returned by
`makeWASocket`.

## Metadata

```js
const meta = await sock.groupMetadata(groupJid)
// { id, subject, notify, addressingMode, subjectOwner, subjectOwnerPn,
//   subjectOwnerUsername, subjectTime, size, creation, owner, ownerPn,
//   ownerUsername, owner_country_code, desc, descId, descOwner, descOwnerPn,
//   descOwnerUsername, descTime, linkedParent, restrict, announce,
//   isCommunity, isCommunityAnnounce, joinApprovalMode, memberAddMode,
//   memberShareGroupHistoryMode, participants, ephemeralDuration }

const all = await sock.groupFetchAllParticipating() // { [jid]: metadata }
```

Each participant is
`{ id, phoneNumber?, lid?, username?, admin }` - `admin` is `'admin'`,
`'superadmin'` or `null`.

## Create and leave

```js
const group = await sock.groupCreate('Subject', ['628123@s.whatsapp.net'])
// options: { memberShareGroupHistoryMode: 'all_member_share' | 'admin_share' }

await sock.groupLeave(groupJid)
```

## Participants

```js
await sock.groupParticipantsUpdate(groupJid, ['628123@s.whatsapp.net'], 'add')    // add | remove
await sock.groupParticipantsUpdate(groupJid, ['628123@s.whatsapp.net'], 'promote')
await sock.groupParticipantsUpdate(groupJid, ['628123@s.whatsapp.net'], 'demote')
```

It returns one entry per affected participant:
`{ status, jid, phoneNumber?, content }`. `status` is the server error code or
`'200'`, and `phoneNumber` is present when the server returned one for a LID
participant.

Join requests (when the group requires approval):

```js
const requests = await sock.groupRequestParticipantsList(groupJid) // [{ jid, ... }]
await sock.groupRequestParticipantsUpdate(groupJid, [jid], 'approve') // or 'reject'
```

## Settings

```js
await sock.groupUpdateSubject(groupJid, 'New subject')
await sock.groupUpdateDescription(groupJid, 'New description') // '' deletes it
await sock.groupSettingUpdate(groupJid, 'announcement') // announcement | not_announcement
await sock.groupSettingUpdate(groupJid, 'locked')       // locked | unlocked
await sock.groupMemberAddMode(groupJid, 'all_member_add') // or 'admin_add'
await sock.groupJoinApprovalMode(groupJid, 'on')          // or 'off'
```

`groupMemberShareHistoryMode(jid, mode)` controls who may share recent history
with new members (`'all_member_share'` or `'admin_share'`). It uses a MEX
mutation and throws (status 405) unless the server answers with state `ACTIVE`.

## Ephemeral messages

```js
await sock.groupToggleEphemeral(groupJid, 86400) // seconds
await sock.groupToggleEphemeral(groupJid, 0)     // off
```

`sendMessage` can do the same with
`{ disappearingMessagesInChat: 86400 }` (a boolean uses the 7 day default).

## Invite links

```js
const code = await sock.groupInviteCode(groupJid)
const newCode = await sock.groupRevokeInvite(groupJid)
const info = await sock.groupGetInviteInfo(code)
await sock.groupAcceptInvite(code) // returns the group JID

// personal (v4) invites
await sock.groupRevokeInviteV4(groupJid, invitedJid)
await sock.groupAcceptInviteV4(inviteMsg.key, inviteMsg.message.groupInviteMessage)
```

`groupAcceptInviteV4` also marks the invite message as expired through
`messages.update` and inserts a group-add stub message.

## Member tags

```js
await sock.updateMemberLabel(groupJid, 'Support agent')
```

The label is truncated to 30 characters and sent as a
`GROUP_MEMBER_LABEL_CHANGE` protocol message with
`<meta tag_reason="user_update" appdata="member_tag"/>`. Changes arrive as
`group.member-tag.update` events
(`{ groupId, label, participant, participantAlt, messageTimestamp }`).

## Group message history

Share recent messages with new members:

```js
await sock.sendGroupHistory(groupJid, receivers, messages, {
  limit: 50,
  timeLimitSeconds: 7 * 24 * 60 * 60,
  pinnedMessages: [...],
  commentMessages: [...],
  themeMessage,
  pollAddOptionMessages: [...],
  mediaUploadTimeoutMs
})
```

- `receivers` must include at least one current participant; LID groups take
  LIDs.
- `timeLimitSeconds` is capped at the 30 day WhatsApp Web limit
  (`GROUP_HISTORY_TIME_LIMIT_SECONDS`).
- The bundle is compressed and uploaded as a `group-history` media message and
  attached to a `MessageHistoryBundle`. Hard limits apply to records, inflated
  size and download size (413 on overflow).
- `sendGroupHistory` uses `awaitServerAck` internally, so it only sends the
  notice after the server acknowledged the bundle.

Import a received bundle:

```js
const imported = await sock.importGroupHistoryBundle(bundleMessage)
```

It validates that the bundle came from another group member, that it is
addressed to you and that it is at most 14 days old, then emits its messages
through `messaging-history.set`. Set `autoImportGroupHistory: true` in the
socket config to import bundles automatically.

### Poll add-option addons

`buildPollAddOptionMessage(key, optionName, messageSecret, originalSender, addonSender)`
builds the encrypted `pollAddOptionMessage` addon for an existing poll, and
`getPollAddOptionMetaNode(message)` returns the `<meta>` node
(`message_association_type: poll_add_option`, `polltype: add_option`) an
add-option stanza carries. Both are exported from the group-history utilities;
the meta node is derived from the stored message, so a resend is marked the
same way as the first send.

## Communities

Communities are groups with sub-groups. The socket exposes:

```js
const community = await sock.communityCreate('Name', 'Description')
await sock.communityCreateGroup('Sub group', [participants], community.id)
const meta = await sock.communityMetadata(community.id)
const all = await sock.communityFetchAllParticipating()

await sock.communityLinkGroup(groupJid, community.id)
await sock.communityUnlinkGroup(groupJid, community.id)
await sock.communityFetchLinkedGroups(community.id)
// { communityJid, isCommunity, linkedGroups: [{ id, subject, creation, owner, size }] }

await sock.communityUpdateSubject(community.id, 'New name')
await sock.communityUpdateDescription(community.id, 'New description')
await sock.communityToggleEphemeral(community.id, 86400)
await sock.communitySettingUpdate(community.id, 'announcement')
await sock.communityMemberAddMode(community.id, 'all_member_add')
await sock.communityJoinApprovalMode(community.id, 'on')

await sock.communityParticipantsUpdate(community.id, [jid], 'add')
await sock.communityRequestParticipantsList(community.id)
await sock.communityRequestParticipantsUpdate(community.id, [jid], 'approve')

const code = await sock.communityInviteCode(community.id)
await sock.communityRevokeInvite(community.id)
await sock.communityAcceptInvite(code)
await sock.communityRevokeInviteV4(community.id, jid)
await sock.communityAcceptInviteV4(key, inviteMessage)
const info = await sock.communityGetInviteInfo(code)
await sock.communityLeave(community.id)
```

`communityMetadata` and `communityFetchAllParticipating` fall back to the
`<group><parent/></group>` response shape when the server does not answer with
`<community>`.

## Group events

```js
sock.ev.on('groups.upsert', groups => {})
sock.ev.on('groups.update', groups => {})
sock.ev.on('group-participants.update', ({ id, author, authorPn, authorUsername, participants, action }) => {})
sock.ev.on('group.join-request', ({ id, author, participant, participantPn, action, method }) => {})
sock.ev.on('group.member-tag.update', update => {})
```

`action` is one of `add`, `remove`, `promote`, `demote` or `modify` (phone
number change). See [Events](events.md) for the full map.
