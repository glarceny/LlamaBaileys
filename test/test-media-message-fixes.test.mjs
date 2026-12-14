import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import { Writable } from 'node:stream'
import { test } from 'node:test'
import { proto } from '../WAProto/index.js'
import { downloadEncryptedContent, encryptedStream, getMediaKeys } from '../lib/Utils/messages-media.js'
import {
    extractMessageContent,
    generateWAMessageFromContent,
    getAggregateVotesInPollMessage,
    getContentType,
    getEncMediaType,
    normalizeMessageContent,
    prepareWAMessageMedia
} from '../lib/Utils/messages.js'

const logger = { debug() {}, info() {}, warn() {}, error() {}, trace() {} }
const DIRECT_PATH = '/v/t62.7118-24/media'

// ---- ranged downloads: startByte without endByte, and a first chunk shorter than the IV block ----
test('ranged media downloads return exactly the requested bytes', async () => {
    const plain = randomBytes(100)
    const { mediaKey, encFilePath } = await encryptedStream(plain, 'image', { logger })
    const file = await fs.readFile(encFilePath)
    await fs.unlink(encFilePath)
    const keys = await getMediaKeys(mediaKey, 'image')

    const downloadRange = async (range, pieceSize) => {
        const originalFetch = globalThis.fetch
        globalThis.fetch = async (_, init) => {
            const [, from, to] = new Headers(init?.headers).get('range')?.match(/bytes=(\d+)-(\d*)/) ?? []
            const body = file.subarray(Number(from ?? 0), to ? Number(to) + 1 : undefined)
            return new Response(new ReadableStream({
                start(controller) {
                    for (let i = 0; i < body.length; i += pieceSize) {
                        controller.enqueue(new Uint8Array(body.subarray(i, i + pieceSize)))
                    }
                    controller.close()
                }
            }))
        }
        try {
            const chunks = []
            for await (const chunk of await downloadEncryptedContent(`https://mmg.whatsapp.net${DIRECT_PATH}`, keys, range)) {
                chunks.push(chunk)
            }
            return Buffer.concat(chunks)
        } finally {
            globalThis.fetch = originalFetch
        }
    }

    const cases = [
        [{ startByte: 5 }, 1000],
        [{ startByte: 40 }, 1000],
        [{ startByte: 40 }, 7],
        [{ startByte: 40, endByte: 70 }, 1000],
        [{ startByte: 40, endByte: 70 }, 7],
        [{ endByte: 30 }, 7]
    ]
    for (const [range, pieceSize] of cases) {
        const { startByte, endByte } = range
        assert.deepEqual(await downloadRange(range, pieceSize), plain.subarray(startByte, endByte),
            `range ${JSON.stringify(range)} in pieces of ${pieceSize}`)
    }
    console.log('range downloads: 6 range/piece combinations match the plaintext')
})

// ---- sound stickers: audioStickerMessage unwraps to the stickerMessage that carries the audio ----
test('sound stickers unwrap to a downloadable stickerMessage with its audio', () => {
    const soundSticker = proto.Message.decode(proto.Message.encode({
        messageContextInfo: { messageSecret: new Uint8Array(32) },
        audioStickerMessage: {
            message: {
                stickerMessage: {
                    url: 'https://mmg.whatsapp.net/sticker',
                    mimetype: 'image/webp',
                    directPath: '/v/sticker',
                    mediaKey: new Uint8Array(32),
                    audioMessage: {
                        url: 'https://mmg.whatsapp.net/audio',
                        mimetype: 'audio/ogg; codecs=opus',
                        directPath: '/v/audio',
                        mediaKey: new Uint8Array(32),
                        seconds: 5
                    }
                }
            }
        }
    }).finish())

    const content = normalizeMessageContent(soundSticker)
    assert.equal(getContentType(content), 'stickerMessage')
    assert.equal(content.stickerMessage.mimetype, 'image/webp')
    assert.equal(content.stickerMessage.audioMessage.mimetype, 'audio/ogg; codecs=opus')
    assert.equal(content.stickerMessage.audioMessage.seconds, 5)

    // the download path goes through extractMessageContent
    const extracted = extractMessageContent(soundSticker)
    assert.equal(getContentType(extracted), 'stickerMessage')
    assert.equal(extracted.stickerMessage.directPath, '/v/sticker')
    console.log('sound sticker: unwrapped to stickerMessage with audio/ogg; codecs=opus, 5s')
})

// ---- pollCreationMessageV6: options are counted like the older poll versions ----
test('poll V6 votes are counted against the poll options', () => {
    const hash = name => createHash('sha256').update(name).digest()
    const message = {
        pollCreationMessageV6: {
            name: 'Color?',
            options: [{ optionName: 'Red' }, { optionName: 'Blue' }]
        }
    }
    const pollUpdates = [
        {
            pollUpdateMessageKey: { remoteJid: 'chat@s.whatsapp.net', id: '1', fromMe: false, participant: '111@s.whatsapp.net' },
            vote: { selectedOptions: [hash('Red')] }
        },
        {
            pollUpdateMessageKey: { remoteJid: 'chat@s.whatsapp.net', id: '2', fromMe: false, participant: '222@s.whatsapp.net' },
            vote: { selectedOptions: [hash('Blue'), hash('Red')] }
        }
    ]
    const aggregate = getAggregateVotesInPollMessage({ message, pollUpdates }, 'me@s.whatsapp.net')
    assert.deepEqual(aggregate, [
        { name: 'Red', voters: ['111@s.whatsapp.net', '222@s.whatsapp.net'] },
        { name: 'Blue', voters: ['222@s.whatsapp.net'] }
    ])
    console.log('poll V6: Red -> 2 voters, Blue -> 1 voter (no Unknown bucket)')
})

// ---- quoted replies: a device suffix or LID/PN alias is the same 1:1 chat ----
test('quoted replies only set contextInfo.remoteJid for another chat', () => {
    const me = '100000000001:3@s.whatsapp.net'
    const contactPn = '100000000002@s.whatsapp.net'
    const contactLid = '200000000002@lid'
    const group = '120363000000000000@g.us'
    const quote = key => ({ key: { id: 'QUOTED_ID', ...key }, message: { imageMessage: { caption: 'photo' } } })
    const reply = (jid, quoted) =>
        generateWAMessageFromContent(jid, { extendedTextMessage: { text: 'reply' } }, { userJid: me, quoted })
            .message.extendedTextMessage.contextInfo

    // protobuf turns an unset field into null, so same-chat means no truthy remoteJid
    assert.ok(!reply(contactPn, quote({ remoteJid: '100000000002:0@s.whatsapp.net', fromMe: false })).remoteJid)
    assert.ok(!reply(contactPn, quote({ remoteJid: contactLid, remoteJidAlt: contactPn, fromMe: false })).remoteJid)
    assert.ok(!reply(contactLid, quote({ remoteJid: contactPn, remoteJidAlt: contactLid, fromMe: false })).remoteJid)
    assert.equal(reply(contactPn, quote({ remoteJid: group, participant: contactPn, fromMe: false })).remoteJid, group)
    assert.equal(reply(contactPn, quote({ remoteJid: 'status@broadcast', participant: contactPn, fromMe: false })).remoteJid, 'status@broadcast')
    assert.equal(reply(contactPn, quote({ remoteJid: '100000000009@s.whatsapp.net', fromMe: false })).remoteJid, '100000000009@s.whatsapp.net')
    console.log('quoted keys: device suffix and LID/PN aliases stay same-chat; group, status and other chats keep remoteJid')
})

// ---- channel media: only images/videos ask for a server thumbnail, and it is kept on the message ----
test('channel image uploads request and keep the server thumbnail', async () => {
    const { createRequire } = await import('node:module')
    const https = createRequire(import.meta.url)('https')
    const originalRequest = https.request
    const requested = []
    https.request = (options, onResponse) => {
        requested.push(options.path)
        const req = new Writable({ write(_chunk, _enc, callback) { callback() } })
        process.nextTick(() => {
            const res = new EventEmitter()
            res.statusCode = 200
            res.headers = {}
            onResponse(res)
            process.nextTick(() => {
                res.emit('data', JSON.stringify({
                    direct_path: '/v/channel',
                    thumbnail_info: { thumbnail_direct_path: '/v/thumb', thumbnail_sha256: Buffer.alloc(32, 7).toString('base64') }
                }))
                res.emit('end')
            })
        })
        return req
    }
    try {
        const { getWAUploadToServer } = await import('../lib/Utils/messages-media.js')
        const upload = getWAUploadToServer(
            { customUploadHosts: [], fetchAgent: undefined, logger, options: {} },
            async () => ({ auth: 'auth', ttl: 60, hosts: [{ hostname: 'upload.example.com', maxContentLengthBytes: 1024 }], fetchDate: new Date() })
        )
        const tmp = new URL('./tmp-upload.bin', import.meta.url)
        await fs.writeFile(tmp, 'x')
        try {
            const image = await upload(tmp.pathname, { mediaType: 'image', fileEncSha256B64: 'abc', newsletter: true })
            const audio = await upload(tmp.pathname, { mediaType: 'audio', fileEncSha256B64: 'abc', newsletter: true })
            assert.match(requested[0], /server_thumb_gen=1/)
            assert.doesNotMatch(requested[1], /server_thumb_gen=1/)
            assert.equal(image.thumbnailDirectPath, '/v/thumb')

            const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
            const prepared = await prepareWAMessageMedia({ image: png }, {
                logger,
                jid: '123@newsletter',
                mediaTypeOverride: 'image',
                upload: async () => ({
                    mediaUrl: 'https://mmg.whatsapp.net/v/channel',
                    directPath: '/v/channel',
                    thumbnailDirectPath: '/v/thumb',
                    thumbnailSha256: Buffer.alloc(32, 7).toString('base64')
                })
            })
            assert.equal(prepared.imageMessage.thumbnailDirectPath, '/v/thumb')
            assert.deepEqual(Buffer.from(prepared.imageMessage.thumbnailSha256), Buffer.alloc(32, 7))
            console.log('channel media: server_thumb_gen only for image/video; thumbnail kept as 32 bytes')
        } finally {
            await fs.unlink(tmp)
        }
    } finally {
        https.request = originalRequest
    }
})

// ---- albums: the parent stanza is collection media, so groups accept it ----
test('album parent messages are collection media', () => {
    assert.equal(getEncMediaType({ albumMessage: {} }), 'collection')
    console.log('album parent: enc mediatype is collection')
})
