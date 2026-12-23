import assert from 'node:assert/strict'
import { createCipheriv, createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { proto } from '../WAProto/index.js'
import { headersForRedirect, toHeaderRecord } from '../lib/Utils/headers.js'
import { httpFetch, requestWithDispatcher } from '../lib/Utils/http-request.js'
import { applyCopyButtonFormat, mergeLimitedTimeOfferParams, patchInteractiveMessageForDevice, toCopyOfferMessage } from '../lib/Utils/interactive-messages.js'
import { mapYielding } from '../lib/Utils/map-yielding.js'
import { buildEventResponseMessage, buildPollVoteMessage, getAddonMetaAttrs } from '../lib/Utils/message-addon-send.js'
import { messageSecretCrypto } from '../lib/Utils/message-secret-crypto.js'
import { getAggregateResponsesInEventMessage, getAggregateVotesInPollMessage, generateWAMessageFromContent } from '../lib/Utils/messages.js'
import { downloadEncryptedContent, encryptedStream, getAudioMimetype, getMediaKeys, getHttpStream } from '../lib/Utils/messages-media.js'

const listen = async (handler) => {
    const server = http.createServer(handler)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    return {
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(resolve => server.close(resolve))
    }
}

const collect = async stream => {
    const chunks = []
    for await (const chunk of stream) {
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

// ---- headers ----

test('headers: records are lower-case and credentials stay with their origin', () => {
    assert.deepEqual(toHeaderRecord([['X-A', '1'], ['Authorization', 'secret']]), {
        'x-a': '1',
        authorization: 'secret'
    })

    const same = headersForRedirect({ authorization: 'a', cookie: 'c', 'x-keep': 'k' }, 'https://a.test/x', 'https://a.test/y')
    assert.equal(same.get('authorization'), 'a')
    assert.equal(same.get('cookie'), 'c')
    assert.equal(same.get('x-keep'), 'k')

    const cross = headersForRedirect(
        { authorization: 'a', cookie: 'c', 'proxy-authorization': 'p', 'x-keep': 'k' },
        'https://a.test/x',
        'https://b.test/y'
    )
    assert.equal(cross.get('authorization'), null)
    assert.equal(cross.get('cookie'), null)
    assert.equal(cross.get('proxy-authorization'), null)
    assert.equal(cross.get('x-keep'), 'k')
})

// ---- http-request ----

test('httpFetch: follows redirects through a Node agent and turns a 302 POST into a GET', async () => {
    const seen = []
    const server = await listen((req, res) => {
        seen.push({ url: req.url, method: req.method, type: req.headers['content-type'], body: '' })
        req.on('data', chunk => (seen.at(-1).body += chunk))
        req.on('end', () => {
            if (req.url === '/start') {
                res.writeHead(302, { location: '/next' })
                res.end()
            } else {
                res.writeHead(200, { 'content-type': 'text/plain' })
                res.end('done')
            }
        })
    })
    try {
        const response = await httpFetch(`${server.url}/start`, {
            method: 'POST',
            body: 'payload',
            headers: { 'content-type': 'text/plain', 'x-keep': '1' },
            agent: new http.Agent()
        })
        assert.equal(response.status, 200)
        assert.equal(await response.text(), 'done')
        assert.equal(seen[0].method, 'POST')
        assert.equal(seen[1].method, 'GET')
        assert.equal(seen[1].type, undefined)
        assert.equal(seen[1].body, '')
    } finally {
        await server.close()
    }
})

test('requestWithDispatcher sends through an undici-style dispatcher', async () => {
    const calls = []
    const dispatcher = {
        dispatch() {},
        async request(options) {
            calls.push(options)
            return { statusCode: 201, headers: { 'x-answer': 'yes' }, body: Readable.from([Buffer.from('hi')]) }
        }
    }
    const response = await requestWithDispatcher(new URL('https://media.test/v?x=1'), dispatcher, {
        method: 'POST',
        headers: { 'x-a': '1' },
        body: 'b',
        idleTimeoutMs: 1234
    })
    assert.equal(calls[0].origin, 'https://media.test')
    assert.equal(calls[0].path, '/v?x=1')
    assert.equal(calls[0].headersTimeout, 1234)
    assert.equal(response.status, 201)
    assert.equal((await collect(response.body)).toString(), 'hi')
})

// ---- map-yielding ----

test('mapYielding keeps the order and bounds the workers', async () => {
    let active = 0
    let peak = 0
    const result = await mapYielding([5, 1, 3, 2, 4], async item => {
        active++
        peak = Math.max(peak, active)
        await new Promise(resolve => setTimeout(resolve, item))
        active--
        return item * 2
    }, { concurrency: 2 })
    assert.deepEqual(result, [10, 2, 6, 4, 8])
    assert.ok(peak <= 2, `peak concurrency was ${peak}`)
    assert.deepEqual(await mapYielding([], async item => item), [])
})

// ---- media: ranges, agent, sidecar ----

test('ranged encrypted downloads send Range/Origin and decrypt from the requested byte', async () => {
    const plain = Buffer.from(Array.from({ length: 64 }, (_, i) => i))
    const mediaKey = randomBytes(32)
    const { cipherKey, iv } = await getMediaKeys(mediaKey, 'image')
    const cipher = createCipheriv('aes-256-cbc', cipherKey, iv)
    const encrypted = Buffer.concat([cipher.update(plain), cipher.final()])

    const requests = []
    const server = await listen((req, res) => {
        requests.push(req.headers)
        const [, from, to] = req.headers.range?.match(/bytes=(\d+)-(\d*)/) ?? []
        res.writeHead(206)
        res.end(encrypted.subarray(Number(from ?? 0), to ? Number(to) + 1 : undefined))
    })
    try {
        const agent = new http.Agent()
        let usedAgent = 0
        const addRequest = agent.addRequest.bind(agent)
        agent.addRequest = (...args) => {
            usedAgent++
            return addRequest(...args)
        }

        const fromMiddle = await collect(await downloadEncryptedContent(
            `${server.url}/media`,
            { cipherKey, iv },
            { startByte: 32, agent }
        ))
        assert.deepEqual(fromMiddle, plain.subarray(32))
        assert.equal(requests[0].range, 'bytes=16-')
        assert.equal(requests[0].origin, 'https://web.whatsapp.com')
        assert.equal(usedAgent, 1)

        const firstHalf = await collect(await downloadEncryptedContent(
            `${server.url}/media`,
            { cipherKey, iv },
            { endByte: 31 }
        ))
        assert.deepEqual(firstHalf, plain.subarray(0, 31))
        assert.equal(requests[1].range, 'bytes=0-32')
    } finally {
        await server.close()
    }
})

test('getHttpStream follows only allowed redirects', async () => {
    const server = await listen((req, res) => {
        if (req.url === '/a') {
            res.writeHead(302, { location: '/b' })
            res.end()
        } else {
            res.writeHead(200)
            res.end('content')
        }
    })
    try {
        const stream = await getHttpStream(`${server.url}/a`, { isAllowedRedirect: url => url.pathname !== '/nope' })
        assert.equal((await collect(stream)).toString(), 'content')

        const blocked = await listen((req, res) => {
            res.writeHead(302, { location: '/nope' })
            res.end()
        })
        try {
            await assert.rejects(
                getHttpStream(`${blocked.url}/a`, { isAllowedRedirect: url => url.pathname !== '/nope' }),
                /Media redirect is not allowed/
            )
        } finally {
            await blocked.close()
        }
    } finally {
        await server.close()
    }
})

test('encryptedStream writes a private original, reuses a given key and builds the audio sidecar', async () => {
    const mediaKey = randomBytes(32)
    const media = randomBytes(65536)
    const result = await encryptedStream(media, 'audio', { mediaKey, saveOriginalFileIfRequired: true })
    try {
        assert.equal(result.mediaKey, mediaKey)
        assert.equal(result.fileLength, media.length)
        assert.ok(result.streamingSidecar, 'audio has a streaming sidecar')
        assert.equal(result.streamingSidecar.length, 20)
        const original = await fs.stat(result.originalFilePath)
        assert.equal(original.mode & 0o777, 0o600)
    } finally {
        await fs.unlink(result.encFilePath)
        await fs.unlink(result.originalFilePath)
    }

    const image = await encryptedStream(randomBytes(64), 'image')
    try {
        assert.equal(image.streamingSidecar, undefined)
    } finally {
        await fs.unlink(image.encFilePath)
    }
})

test('getAudioMimetype reads the type from the file headers', async () => {
    const dir = await fs.mkdtemp('/tmp/audio-mime-')
    try {
        const wav = `${dir}/a.wav`
        await fs.writeFile(wav, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt ')]))
        assert.equal(await getAudioMimetype(wav), 'audio/wav')

        const mp4 = `${dir}/a.m4a`
        await fs.writeFile(mp4, Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from('ftypM4A ')]))
        assert.equal(await getAudioMimetype(mp4), 'audio/mp4')

        const junk = `${dir}/a.bin`
        await fs.writeFile(junk, Buffer.from('not audio at all'))
        assert.equal(await getAudioMimetype(junk), undefined)
    } finally {
        await fs.rm(dir, { recursive: true, force: true })
    }
})

// ---- addon send ----

test('buildPollVoteMessage hashes option names and encrypts for the given JID pair', () => {
    const key = { remoteJid: 'chat@s.whatsapp.net', fromMe: true, id: 'PARENT1' }
    const secret = randomBytes(32)
    const jids = { originalSender: '111@s.whatsapp.net', addonSender: '222@s.whatsapp.net' }
    const built = buildPollVoteMessage({ key, selectedOptions: ['A', 'B', 'A'] }, secret, jids)

    assert.deepEqual(built.pollUpdateMessage.pollCreationMessageKey, {
        remoteJid: 'chat@s.whatsapp.net',
        fromMe: true,
        id: 'PARENT1'
    })
    const vote = built.pollUpdateMessage.vote
    const opened = messageSecretCrypto.decryptAddon(vote.encPayload, vote.encIv, secret, 'PARENT1', [jids], 'Poll Vote')
    const decoded = proto.Message.PollVoteMessage.decode(opened.plaintext)
    assert.deepEqual(
        decoded.selectedOptions.map(hash => Buffer.from(hash).toString('base64')),
        ['A', 'B'].map(name => createHash('sha256').update(name).digest('base64'))
    )
    assert.deepEqual(getAddonMetaAttrs(built), { polltype: 'vote', content_type: 'add_on' })
    assert.throws(() => buildPollVoteMessage({ key, selectedOptions: 'A' }, secret, jids), /must be an array/)
    assert.throws(() => buildPollVoteMessage({ key, selectedOptions: [Buffer.alloc(4)] }, secret, jids), /32 byte hash/)
})

test('buildEventResponseMessage validates and encodes the response', () => {
    const key = { remoteJid: 'chat@s.whatsapp.net', fromMe: false, id: 'EVENT1', participant: '333@s.whatsapp.net' }
    const secret = randomBytes(32)
    const jids = { originalSender: '111@s.whatsapp.net', addonSender: '222@s.whatsapp.net' }
    const built = buildEventResponseMessage({ key, response: 'maybe', extraGuestCount: 2 }, secret, jids)
    const envelope = built.encEventResponseMessage
    assert.deepEqual(envelope.eventCreationMessageKey, {
        remoteJid: 'chat@s.whatsapp.net',
        fromMe: false,
        id: 'EVENT1',
        participant: '333@s.whatsapp.net'
    })
    const opened = messageSecretCrypto.decryptAddon(envelope.encPayload, envelope.encIv, secret, 'EVENT1', [jids], 'Event Response')
    const decoded = proto.Message.EventResponseMessage.decode(opened.plaintext)
    assert.equal(decoded.response, proto.Message.EventResponseMessage.EventResponseType.MAYBE)
    assert.equal(decoded.extraGuestCount, 2)
    assert.deepEqual(getAddonMetaAttrs(built), { event_type: 'response' })
    assert.throws(() => buildEventResponseMessage({ key, response: 'yes' }, secret, jids), /going, notGoing or maybe/)
    assert.throws(() => buildEventResponseMessage({ key, response: 'going', extraGuestCount: -1 }, secret, jids), /whole number/)
})

// ---- quoted context ----

test('quoted context normalises the participant and does not mutate the quoted message', () => {
    const quoted = {
        key: { remoteJid: 'quoted@s.whatsapp.net', fromMe: false, id: 'Q1', participant: '123:4@s.whatsapp.net' },
        message: { extendedTextMessage: { text: 'quoted', contextInfo: { stanzaId: 'nested' } } }
    }
    const msg = generateWAMessageFromContent(
        'chat@s.whatsapp.net',
        { conversation: 'reply' },
        { quoted, userJid: 'me@s.whatsapp.net' }
    )
    const contextInfo = msg.message.extendedTextMessage.contextInfo
    assert.equal(contextInfo.stanzaId, 'Q1')
    assert.equal(contextInfo.participant, '123@s.whatsapp.net')
    assert.equal(contextInfo.quotedMessage.extendedTextMessage.contextInfo, undefined)
    assert.deepEqual(quoted.message.extendedTextMessage.contextInfo, { stanzaId: 'nested' })
})

test('a channel post only quotes its own channel', () => {
    const quoted = {
        key: { remoteJid: 'other@newsletter', fromMe: false, id: 'Q2' },
        message: { conversation: 'quoted' }
    }
    const content = generateWAMessageFromContent(
        '123@newsletter',
        { conversation: 'post' },
        { quoted, userJid: 'me@s.whatsapp.net' }
    )
    assert.equal(content.message.conversation, 'post')
    assert.ok(!content.message.extendedTextMessage, 'no quote was attached to the channel post')
})

// ---- poll and event aggregation ----

test('poll aggregation matches base64 option hashes', () => {
    const message = { pollCreationMessage: { options: [{ optionName: 'A' }, { optionName: 'B' }] } }
    const hash = name => createHash('sha256').update(name).digest()
    const update = (id, options) => ({
        pollUpdateMessageKey: { remoteJid: 'g@g.us', fromMe: false, id, participant: `${id}@s.whatsapp.net` },
        vote: { selectedOptions: options }
    })
    const aggregate = getAggregateVotesInPollMessage({
        message,
        pollUpdates: [update('1', [hash('A')]), update('2', [hash('A'), hash('B')]), update('3', [hash('Z')])]
    }, 'me@s.whatsapp.net')

    assert.deepEqual(aggregate.find(o => o.name === 'A').voters.length, 2)
    assert.deepEqual(aggregate.find(o => o.name === 'B').voters.length, 1)
    assert.deepEqual(aggregate.find(o => o.name === 'Unknown').voters.length, 1)
})

test('event aggregation reads live and history responses', () => {
    const going = proto.Message.EventResponseMessage.EventResponseType.GOING
    const maybe = proto.Message.EventResponseMessage.EventResponseType.MAYBE
    const key = id => ({ remoteJid: 'g@g.us', fromMe: false, id, participant: `${id}@s.whatsapp.net` })
    const aggregate = getAggregateResponsesInEventMessage({
        eventResponses: [
            { eventResponseMessageKey: key('1'), response: { response: going } },
            { eventResponseMessageKey: key('2'), eventResponseMessage: { response: going } },
            { eventResponseMessageKey: key('3'), eventResponseMessage: { response: maybe } }
        ]
    }, 'me@s.whatsapp.net')

    assert.equal(aggregate.find(r => r.response === 'GOING').responders.length, 2)
    assert.equal(aggregate.find(r => r.response === 'MAYBE').responders.length, 1)
    assert.equal(aggregate.find(r => r.response === 'NOT_GOING').responders.length, 0)
})

// ---- interactive copy buttons ----

test('copy button formats: offer card, per-device patch and explicit modes', () => {
    const copyButton = { name: 'cta_copy', buttonParamsJson: JSON.stringify({ display_text: 'Copy', copy_code: 'ABC' }) }
    const interactive = { nativeFlowMessage: { buttons: [copyButton] } }

    const offer = toCopyOfferMessage(interactive)
    assert.deepEqual(offer.nativeFlowMessage.buttons, [])
    assert.deepEqual(JSON.parse(offer.nativeFlowMessage.messageParamsJson), {
        limited_time_offer: { text: 'Copy', url: '', copy_code: 'ABC' }
    })

    const primary = patchInteractiveMessageForDevice({ interactiveMessage: interactive }, '123:0@s.whatsapp.net')
    assert.ok(primary.interactiveMessage.nativeFlowMessage.messageParamsJson.includes('limited_time_offer'))

    const media = { ...interactive, header: { imageMessage: { url: 'x' } } }
    const wrapped = patchInteractiveMessageForDevice({ interactiveMessage: media }, '123:0@s.whatsapp.net')
    assert.ok(wrapped.documentWithCaptionMessage.message.interactiveMessage)

    const linked = patchInteractiveMessageForDevice({ interactiveMessage: offer }, '123:5@s.whatsapp.net')
    assert.equal(linked.interactiveMessage.nativeFlowMessage.messageParamsJson, undefined)
    assert.equal(linked.interactiveMessage.nativeFlowMessage.buttons[0].name, 'cta_copy')

    assert.ok(applyCopyButtonFormat(media, 'wrapped').documentWithCaptionMessage)
    const explicit = applyCopyButtonFormat(interactive, 'interactive')
    assert.equal(
        patchInteractiveMessageForDevice(explicit, '123:0@s.whatsapp.net').interactiveMessage.nativeFlowMessage.messageParamsJson,
        undefined
    )
})

test('limited time offer params merge with caller JSON', () => {
    const merged = mergeLimitedTimeOfferParams(
        { text: 'Offer', url: 'https://x.test', copyCode: 'C', expirationTime: new Date(1000) },
        JSON.stringify({ foo: 1 })
    )
    assert.deepEqual(JSON.parse(merged), {
        foo: 1,
        limited_time_offer: {
            text: 'Offer',
            url: 'https://x.test',
            copy_code: 'C',
            expiration_time: 1000
        }
    })
    assert.equal(mergeLimitedTimeOfferParams(undefined, '{"a":1}'), '{"a":1}')
})
