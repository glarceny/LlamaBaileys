import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DisconnectReason } from '../lib/Types/index.js'
import { mergeCallEvent } from '../lib/Utils/call-utils.js'
import { getBizNodeForMessage, isLegacyInteractiveMessage } from '../lib/Utils/interactive-messages.js'
import { defaultReconnectPolicy } from '../lib/Utils/reconnect.js'
import { canCarryStickerSound, readStickerSound, wrapSoundSticker } from '../lib/Utils/sticker-sound.js'

// ---- a tiny but valid Ogg Opus stream, so the duration parser has something real to read ----
let oggCrcTable
const oggCrc = page => {
    if (!oggCrcTable) {
        oggCrcTable = new Uint32Array(256)
        for (let i = 0; i < 256; i++) {
            let value = i << 24
            for (let bit = 0; bit < 8; bit++) {
                value = value & 0x80000000 ? (value << 1) ^ 0x04c11db7 : value << 1
            }
            oggCrcTable[i] = value >>> 0
        }
    }
    let crc = 0
    for (let i = 0; i < page.length; i++) {
        const byte = i >= 22 && i < 26 ? 0 : page[i]
        crc = ((crc << 8) ^ oggCrcTable[((crc >>> 24) ^ byte) & 0xff]) >>> 0
    }
    return crc
}
const oggPage = ({ serial, sequence, granule, headerType, packet }) => {
    const segments = []
    let remaining = packet.length
    while (remaining >= 255) {
        segments.push(255)
        remaining -= 255
    }
    segments.push(remaining)
    const page = Buffer.alloc(27 + segments.length + packet.length)
    page.write('OggS', 0, 'latin1')
    page[4] = 0
    page[5] = headerType
    page.writeBigInt64LE(BigInt(granule), 6)
    page.writeUInt32LE(serial, 14)
    page.writeUInt32LE(sequence, 18)
    page[26] = segments.length
    for (let i = 0; i < segments.length; i++) {
        page[27 + i] = segments[i]
    }
    packet.copy(page, 27 + segments.length)
    page.writeUInt32LE(oggCrc(page), 22)
    return page
}
const oggOpus = (seconds = 1) => {
    const serial = 1234
    const preSkip = 312
    const opusHead = Buffer.alloc(19)
    opusHead.write('OpusHead', 0, 'latin1')
    opusHead[8] = 1 // version
    opusHead[9] = 1 // channels
    opusHead.writeUInt16LE(preSkip, 10)
    opusHead.writeUInt32LE(48000, 12)
    const first = oggPage({ serial, sequence: 0, granule: 0, headerType: 0x02, packet: opusHead })
    const last = oggPage({
        serial,
        sequence: 1,
        granule: preSkip + 48000 * seconds,
        headerType: 0x04,
        packet: Buffer.from([0xf8, 0xff, 0xfe])
    })
    return Buffer.concat([first, last])
}

test('sticker sound: channels, statuses and bots cannot carry one', () => {
    assert.equal(canCarryStickerSound(undefined), true)
    assert.equal(canCarryStickerSound('628123@s.whatsapp.net'), true)
    assert.equal(canCarryStickerSound('123@newsletter'), false)
    assert.equal(canCarryStickerSound('status@broadcast'), false)
    assert.equal(canCarryStickerSound('13135550001@c.us'), false)
    assert.equal(canCarryStickerSound('123@bot'), false)
})

test('sticker sound: accepts Ogg Opus and reports its duration', async () => {
    const sound = oggOpus(1)
    const result = await readStickerSound(sound)
    assert.equal(result.mimetype, 'audio/ogg; codecs=opus')
    assert.equal(result.seconds, 1)
    assert.deepEqual(result.audio, sound)
})

test('sticker sound: rejects other formats, oversized and unreadable audio', async () => {
    await assert.rejects(readStickerSound(Buffer.from('not audio at all')), /Ogg Opus or MP4\/M4A/)
    const oversized = Buffer.concat([Buffer.from('OggS'), Buffer.from('OpusHead'), Buffer.alloc(1_000_001)])
    await assert.rejects(readStickerSound(oversized), /larger than 1 MB/)
    const unreadable = Buffer.concat([Buffer.from('OggS'), Buffer.from('OpusHead'), Buffer.alloc(64)])
    await assert.rejects(readStickerSound(unreadable), /readable and at most 30 seconds/)
})

test('sticker sound: wraps a sticker with a sound in audioStickerMessage', () => {
    const stickerMessage = { audioMessage: { seconds: 1, mimetype: 'audio/ogg; codecs=opus' } }
    const wrapped = wrapSoundSticker({ stickerMessage, messageContextInfo: { messageSecret: Buffer.alloc(32) } })
    assert.deepEqual(wrapped, {
        messageContextInfo: { messageSecret: Buffer.alloc(32) },
        audioStickerMessage: { message: { stickerMessage } }
    })
    const plain = { stickerMessage: { url: 'x' } }
    assert.equal(wrapSoundSticker(plain), plain)
})

test('call events: the offer fields carry over to later events', () => {
    const offer = { id: 'c1', callerPn: '628@s.whatsapp.net', groupJid: 'g@g.us', isGroup: true, isVideo: true }
    const terminate = mergeCallEvent({ id: 'c1', status: 'terminate' }, offer)
    assert.equal(terminate.callerPn, '628@s.whatsapp.net')
    assert.equal(terminate.groupJid, 'g@g.us')
    assert.equal(terminate.isGroup, true)
    assert.equal(terminate.isVideo, true)
    const withOwnPn = mergeCallEvent({ id: 'c1', callerPn: 'other@s.whatsapp.net' }, offer)
    assert.equal(withOwnPn.callerPn, 'other@s.whatsapp.net')
    const noOffer = { id: 'c2' }
    assert.equal(mergeCallEvent(noOffer, undefined), noOffer)
})

test('biz node: legacy lists and buttons use the hosted business form', () => {
    const list = getBizNodeForMessage({ listMessage: { title: 'x' } })
    assert.equal(list.tag, 'biz')
    assert.equal(list.attrs.actual_actors, '2')
    assert.equal(list.attrs.host_storage, '2')
    assert.match(list.attrs.privacy_mode_ts, /^\d+$/)
    assert.deepEqual(list.content[0], { tag: 'list', attrs: { type: 'product_list', v: '2' } })
    assert.equal(list.content[1].tag, 'quality_control')
    assert.equal(list.content[1].attrs.source_type, 'third_party')

    const buttons = getBizNodeForMessage({ buttonsMessage: { buttons: [] } })
    assert.equal(buttons.content[0].tag, 'interactive')
    assert.equal(buttons.content[0].content[0].attrs.name, 'mixed')
    assert.equal(buttons.content[1].tag, 'quality_control')

    const ephemeral = getBizNodeForMessage({ ephemeralMessage: { message: { listMessage: {} } } })
    assert.equal(ephemeral.content[0].tag, 'list')
})

test('biz node: native flow keeps its own node and text gets none', () => {
    const flow = getBizNodeForMessage({ interactiveMessage: { nativeFlowMessage: { buttons: [{ name: 'cta_url' }] } } })
    assert.deepEqual(flow, {
        tag: 'biz',
        attrs: {},
        content: [
            {
                tag: 'interactive',
                attrs: { type: 'native_flow', v: '1' },
                content: [{ tag: 'native_flow', attrs: { name: 'cta_url' } }]
            }
        ]
    })
    const unknown = getBizNodeForMessage({ interactiveMessage: { nativeFlowMessage: { buttons: [{ name: 'constructor' }] } } })
    assert.equal(unknown.content[0].content[0].attrs.name, 'mixed')
    assert.equal(getBizNodeForMessage({ conversation: 'hi' }), undefined)
})

test('biz node: only buttons and lists are legacy interactive messages', () => {
    assert.equal(isLegacyInteractiveMessage({ buttonsMessage: {} }), true)
    assert.equal(isLegacyInteractiveMessage({ viewOnceMessage: { message: { listMessage: {} } } }), true)
    assert.equal(isLegacyInteractiveMessage({ interactiveMessage: { nativeFlowMessage: {} } }), false)
    assert.equal(isLegacyInteractiveMessage({ conversation: 'hi' }), false)
})

test('reconnect policy: stops on fatal, local and unpaired closes', () => {
    const base = { error: undefined, initiatedBy: 'server', attempt: 1, isLoggedIn: true }
    assert.equal(defaultReconnectPolicy({ ...base, statusCode: DisconnectReason.restartRequired }), 0)
    for (const statusCode of [
        DisconnectReason.loggedOut,
        DisconnectReason.forbidden,
        DisconnectReason.connectionReplaced,
        DisconnectReason.multideviceMismatch
    ]) {
        assert.equal(defaultReconnectPolicy({ ...base, statusCode }), false)
    }
    assert.equal(defaultReconnectPolicy({ ...base, initiatedBy: 'local' }), false)
    assert.equal(defaultReconnectPolicy({ ...base, isLoggedIn: false }), false)
})

test('reconnect policy: backs off 1s, 2s, 4s ... capped at 30s with jitter', () => {
    const base = { error: undefined, initiatedBy: 'server', isLoggedIn: true, statusCode: DisconnectReason.connectionClosed }
    const between = (attempt, min, max) => {
        for (let i = 0; i < 50; i++) {
            const delay = defaultReconnectPolicy({ ...base, attempt })
            assert.ok(delay >= min && delay < max, `attempt ${attempt}: ${delay} not in [${min}, ${max})`)
        }
    }
    between(1, 1000, 1250)
    between(2, 2000, 2250)
    between(3, 4000, 4250)
    between(5, 16000, 16250)
    between(6, 30000, 30250)
    between(20, 30000, 30250)
})
