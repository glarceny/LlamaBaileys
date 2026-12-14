import {
	MAX_STATUS_MENTIONS,
	generateStatusMentionMessage,
	getStatusMention,
	getStatusMentionMetaAttrs,
	hasGroupStatusWrapper,
	isGroupStatusAddon,
	isGroupStatusStanza,
	wrapGroupStatusMessage
} from '../lib/Utils/group-status.js'

const check = (name, cond) => console.log((cond ? 'PASS ' : 'FAIL ') + name)

// wrap a plain text post
const wrapped = wrapGroupStatusMessage({ conversation: 'hello', messageContextInfo: { messageSecret: Buffer.alloc(32) } })
check('text wrapped in groupStatusMessageV2', !!wrapped.groupStatusMessageV2?.message)
check('conversation converted to extendedTextMessage', wrapped.groupStatusMessageV2.message.extendedTextMessage?.text === 'hello')
check('isGroupStatus context set', wrapped.groupStatusMessageV2.message.extendedTextMessage.contextInfo?.isGroupStatus === true)
check('messageContextInfo kept outside', !!wrapped.messageContextInfo && !wrapped.groupStatusMessageV2.message.messageContextInfo)
check('hasGroupStatusWrapper', hasGroupStatusWrapper(wrapped))

// addons must not be wrapped
const addon = { protocolMessage: { type: 14 } }
check('protocolMessage is addon', isGroupStatusAddon(addon))
check('addon not wrapped', wrapGroupStatusMessage(addon) === addon)
check('ephemeral protocolMessage is addon', isGroupStatusAddon({ ephemeralMessage: { message: addon } }))

// view-once text is wrapped through the future-proof wrapper
const viewOnce = wrapGroupStatusMessage({ viewOnceMessage: { message: { imageMessage: { url: 'x' } } } })
check('view once wrapped inside', viewOnce.groupStatusMessageV2?.message?.viewOnceMessage?.message?.imageMessage?.contextInfo?.isGroupStatus === true)

// stanza detection
check('group <status> stanza', isGroupStatusStanza({ tag: 'status', attrs: { from: '123@g.us' }, content: [] }))
check('group message with meta flag', isGroupStatusStanza({ tag: 'message', attrs: { from: '123@g.us' }, content: [{ tag: 'meta', attrs: { is_group_status: 'true' } }] }))
check('1:1 status stanza is not group status', !isGroupStatusStanza({ tag: 'status', attrs: { from: 'status@broadcast' }, content: [] }))

// status mentions
const statusKey = { remoteJid: 'status@broadcast', fromMe: true, id: 'STATUS1' }
const userNotice = generateStatusMentionMessage(statusKey, '628123@s.whatsapp.net')
const groupNotice = generateStatusMentionMessage(statusKey, '123@g.us')
check('user mention uses statusMentionMessage', !!userNotice.statusMentionMessage)
check('group mention uses groupStatusMentionMessage', !!groupNotice.groupStatusMentionMessage)
check('getStatusMention reads user notice', getStatusMention(userNotice)?.statusId === 'STATUS1')
check('getStatusMention flags group notice', getStatusMention(groupNotice)?.isGroupMention === true)
check('non-notice returns undefined', getStatusMention({ conversation: 'x' }) === undefined)
check('meta attrs user', getStatusMentionMetaAttrs('628123@s.whatsapp.net').is_status_mention === 'true')
check('meta attrs group', getStatusMentionMetaAttrs('123@g.us').is_group_status_mention === 'true')
check('max mentions is 5', MAX_STATUS_MENTIONS === 5)

let threw = false
try {
	generateStatusMentionMessage({ remoteJid: 'status@broadcast' }, '628123@s.whatsapp.net')
} catch {
	threw = true
}
check('mention without status id throws', threw)
