import assert from 'node:assert/strict'
import { crc32 } from 'node:zlib'
import {
	getGroupMetadataUsernames,
	getMessageKeyUsernames,
	isUsernameKey,
	normalizeUsername,
	validateUsername
} from '../lib/Utils/username.js'
import {
	buildScheduledMessageMetaNode,
	decodeScheduledMessageRevealKey,
	decryptConditionalRevealMessage,
	encryptScheduledMessage,
	getUnschedulableReason,
	parseScheduledMessageMeta,
	pendingScheduledMessageCacheKey,
	sentScheduledMessageCacheKey
} from '../lib/Utils/scheduled-messages.js'
import { buildStoredZip, prepareStickerPackMessage } from '../lib/Utils/sticker-pack.js'

let failures = 0
const check = (name, fn) => {
	try {
		fn()
		console.log('PASS ' + name)
	} catch (error) {
		failures++
		console.log('FAIL ' + name + ': ' + error.message)
	}
}

// --- usernames -------------------------------------------------------------------------------
check('a plain username is valid', () => assert.equal(validateUsername('john.doe'), undefined))
check('too short', () => assert.equal(validateUsername('ab'), 'INVALID_LENGTH'))
check('invalid character', () => assert.equal(validateUsername('john doe'), 'INVALID_CHARACTER'))
check('no letters', () => assert.equal(validateUsername('12345'), 'INVALID_NO_LETTERS'))
check('leading period', () => assert.equal(validateUsername('.john'), 'INVALID_PERIODS'))
check('double period', () => assert.equal(validateUsername('john..doe'), 'INVALID_PERIODS'))
check('www prefix', () => assert.equal(validateUsername('www.john'), 'INVALID_WWW_PREFIX'))
check('domain suffix', () => assert.equal(validateUsername('john.com'), 'INVALID_DOMAIN_SUFFIX'))
check('reserved word', () => assert.equal(validateUsername('mywhatsapp'), 'INVALID_WORD'))
check('keys are 4 digits or 6 upper alnum', () => {
	assert.equal(isUsernameKey('1234'), true)
	assert.equal(isUsernameKey('ABC123'), true)
	assert.equal(isUsernameKey('123'), false)
	assert.equal(isUsernameKey('abcd12'), false)
})
check('normalize strips one @', () => {
	assert.equal(normalizeUsername('@john'), 'john')
	assert.equal(normalizeUsername('john'), 'john')
})
check('message key usernames prefer the LID', () => {
	assert.deepEqual(
		getMessageKeyUsernames({
			remoteJid: '1@s.whatsapp.net',
			remoteJidAlt: '2@lid',
			remoteJidUsername: 'bob',
			participant: '3@s.whatsapp.net',
			participantUsername: 'alice'
		}),
		[
			{ id: '2@lid', username: 'bob' },
			{ id: '3@s.whatsapp.net', username: 'alice' }
		]
	)
})
check('group metadata usernames cover owner, subject, description and participants', () => {
	const updates = getGroupMetadataUsernames({
		owner: '1@s.whatsapp.net',
		ownerUsername: 'owner',
		subjectOwner: '2@s.whatsapp.net',
		subjectOwnerUsername: 'subj',
		descOwner: '3@s.whatsapp.net',
		descOwnerUsername: 'desc',
		participants: [
			{ id: '4@s.whatsapp.net', lid: '5@lid', username: 'member' },
			{ id: '6@s.whatsapp.net' }
		]
	})
	assert.deepEqual(updates, [
		{ id: '1@s.whatsapp.net', username: 'owner' },
		{ id: '2@s.whatsapp.net', username: 'subj' },
		{ id: '3@s.whatsapp.net', username: 'desc' },
		{ id: '5@lid', username: 'member' },
		{ id: '6@s.whatsapp.net', username: undefined }
	])
})

// --- scheduled messages ----------------------------------------------------------------------
const revealKey = new Uint8Array(32).fill(7)
const stanzaWith = meta => ({ tag: 'message', attrs: {}, content: [meta] })

check('scheduled meta roundtrips through the stanza', () => {
	const meta = parseScheduledMessageMeta(
		stanzaWith(buildScheduledMessageMetaNode('rk-1', { scheduledTimestamp: 1_700_000_000, revealKey }))
	)
	assert.equal(meta.scheduledTimestamp, 1_700_000_000)
	assert.equal(meta.revealKeyId, 'rk-1')
	assert.deepEqual(meta.revealKey, revealKey)
})
check('unschedule meta carries only the key id', () => {
	const meta = parseScheduledMessageMeta(stanzaWith(buildScheduledMessageMetaNode('rk-2')))
	assert.deepEqual(meta, { scheduledTimestamp: 0, revealKeyId: 'rk-2' })
})
check('a key that is not 32 bytes is dropped', () => {
	const meta = parseScheduledMessageMeta(
		stanzaWith({ tag: 'meta', attrs: { type: 'scheduled_message', st: '5' }, content: [{ tag: 'key', attrs: { rkid: 'x' }, content: Buffer.alloc(8) }] })
	)
	assert.equal(meta.revealKey, undefined)
})
check('no scheduled meta returns undefined', () => {
	assert.equal(parseScheduledMessageMeta({ tag: 'message', attrs: {}, content: [] }), undefined)
})
check('reveal keys decode from base64url and must be 32 bytes', () => {
	assert.equal(decodeScheduledMessageRevealKey(Buffer.from(revealKey).toString('base64url')).length, 32)
	assert.equal(decodeScheduledMessageRevealKey('abc'), undefined)
	assert.equal(decodeScheduledMessageRevealKey(''), undefined)
})
check('encrypt then decrypt gives the inner message and secret', () => {
	const encrypted = encryptScheduledMessage({ conversation: 'hello' })
	assert.equal(encrypted.wrapped.conditionalRevealMessage.revealKeyId, encrypted.revealKeyId)
	const decrypted = decryptConditionalRevealMessage(
		encrypted.wrapped.conditionalRevealMessage,
		encrypted.revealKey,
		encrypted.messageSecret
	)
	assert.equal(decrypted.conversation, 'hello')
	assert.deepEqual([...decrypted.messageContextInfo.messageSecret], [...encrypted.messageSecret])
})
check('a wrong reveal key fails to decrypt', () => {
	const encrypted = encryptScheduledMessage({ conversation: 'hello' })
	assert.throws(() => decryptConditionalRevealMessage(encrypted.wrapped.conditionalRevealMessage, new Uint8Array(32)))
})
check('schedulable content', () => {
	assert.equal(getUnschedulableReason({ conversation: 'hi' }), undefined)
	assert.equal(getUnschedulableReason({ extendedTextMessage: { text: 'hi' } }), undefined)
	assert.equal(getUnschedulableReason({ imageMessage: {} }), undefined)
	assert.equal(getUnschedulableReason({ videoMessage: {} }), undefined)
})
check('unschedulable content', () => {
	assert.equal(getUnschedulableReason(undefined), 'the message is empty')
	assert.equal(getUnschedulableReason({ conversation: '   ' }), 'scheduled text cannot be empty')
	assert.equal(getUnschedulableReason({ viewOnceMessage: {} }), 'view once media cannot be scheduled')
	assert.equal(getUnschedulableReason({ imageMessage: { viewOnce: true } }), 'view once media cannot be scheduled')
	assert.equal(getUnschedulableReason({ imageMessage: {}, conversation: 'x' }), 'only text, one image or one video can be scheduled')
	assert.equal(getUnschedulableReason({ audioMessage: {} }), 'only text, one image or one video can be scheduled')
})
check('cache keys are namespaced', () => {
	assert.equal(pendingScheduledMessageCacheKey('a'), 'pending:a')
	assert.equal(sentScheduledMessageCacheKey('123@s.whatsapp.net', 'm1'), 'sent:123@s.whatsapp.net:m1')
})

// --- sticker packs ---------------------------------------------------------------------------
const readStoredZip = zip => {
	const entries = []
	let offset = 0
	while (offset + 4 <= zip.length && zip.readUInt32LE(offset) === 0x04034b50) {
		const crc = zip.readUInt32LE(offset + 14)
		const size = zip.readUInt32LE(offset + 18)
		const nameLength = zip.readUInt16LE(offset + 26)
		const extraLength = zip.readUInt16LE(offset + 28)
		const name = zip.toString('utf8', offset + 30, offset + 30 + nameLength)
		const dataStart = offset + 30 + nameLength + extraLength
		entries.push({ name, crc, data: zip.subarray(dataStart, dataStart + size) })
		offset = dataStart + size
	}
	return entries
}

check('a stored zip roundtrips with correct CRCs', () => {
	const zip = buildStoredZip([
		{ name: 'a.webp', data: Buffer.from('hello') },
		{ name: 'b.png', data: Buffer.from('world!') }
	])
	const entries = readStoredZip(zip)
	assert.equal(entries.length, 2)
	assert.equal(entries[0].name, 'a.webp')
	assert.equal(entries[0].data.toString(), 'hello')
	assert.equal(entries[0].crc, crc32(Buffer.from('hello')))
	assert.equal(entries[1].crc, crc32(Buffer.from('world!')))
	// end of central directory record
	assert.equal(zip.readUInt32LE(zip.length - 22), 0x06054b50)
	assert.equal(zip.readUInt16LE(zip.length - 22 + 8), 2)
})
check('duplicate zip entry names are rejected', () => {
	assert.throws(() => buildStoredZip([
		{ name: 'a.webp', data: Buffer.from('1') },
		{ name: 'a.webp', data: Buffer.from('2') }
	]), /duplicate ZIP entry/)
})

const fakeWebp = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')])
const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('png')])
const options = (jid, upload) => ({ jid, options: {}, upload })

const prepared = await prepareStickerPackMessage(
	{ name: 'Cats', publisher: 'Test', cover: fakePng, description: 'cat stickers', stickers: [{ data: fakeWebp, emojis: ['😺'] }] },
	options('123@s.whatsapp.net', async (path, opts) => ({ directPath: '/direct/' + opts.mediaType }))
)
check('a prepared pack has the message fields', () => {
	assert.equal(prepared.name, 'Cats')
	assert.equal(prepared.publisher, 'Test')
	assert.equal(prepared.packDescription, 'cat stickers')
	assert.equal(prepared.stickers.length, 1)
	assert.equal(prepared.stickers[0].mimetype, 'image/webp')
	assert.deepEqual(prepared.stickers[0].emojis, ['😺'])
	assert.equal(prepared.stickers[0].isAnimated, false)
	assert.match(prepared.trayIconFileName, /\.png$/)
	assert.equal(prepared.directPath, '/direct/sticker-pack')
	assert.ok(prepared.stickerPackSize > 0)
})
const withId = await prepareStickerPackMessage(
	{ name: 'Cats', publisher: 'Test', cover: fakePng, packId: 'my-pack_1', stickers: [{ data: fakeWebp }] },
	options('123@s.whatsapp.net', async () => ({ directPath: '/d' }))
)
check('a fixed packId is kept', () => {
	assert.equal(withId.stickerPackId, 'my-pack_1')
	assert.equal(withId.trayIconFileName, 'my-pack_1.png')
})
let rejected
try {
	await prepareStickerPackMessage(
		{ name: 'Cats', publisher: 'Test', cover: fakePng, stickers: [{ data: fakeWebp }] },
		options('1@newsletter', async () => ({ directPath: '/d' }))
	)
} catch (error) {
	rejected = error.message
}
check('channels are rejected before any upload', () => assert.match(rejected, /cannot be sent to channels/))
let duplicate
try {
	await prepareStickerPackMessage(
		{ name: 'Cats', publisher: 'Test', cover: fakePng, stickers: [{ data: fakeWebp }, { data: fakeWebp }] },
		options('123@s.whatsapp.net', async () => ({ directPath: '/d' }))
	)
} catch (error) {
	duplicate = error.message
}
check('two identical stickers are rejected', () => assert.match(duplicate, /same image/))

console.log(failures ? failures + ' FAILED' : 'all checks passed')
if (failures) {
	process.exitCode = 1
}
