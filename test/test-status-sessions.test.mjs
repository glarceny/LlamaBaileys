import assert from 'node:assert/strict'
import test from 'node:test'
import { makeLibSignalRepository } from '../lib/Signal/libsignal.js'
import { addTransactionCapability, initAuthCreds } from '../lib/Utils/auth-utils.js'
import { Curve, generateSignalPubKey } from '../lib/Utils/crypto.js'

const logger = {
    debug: () => {},
    info: () => {},
    trace: () => {},
    warn: () => {},
    error: () => {}
}

const makeAuth = () => {
    const data = new Map()
    const store = {
        async get(type, ids) {
            const bucket = data.get(type) ?? new Map()
            const out = {}
            for (const id of ids) if (bucket.has(id)) out[id] = bucket.get(id)
            return out
        },
        async set(payload) {
            for (const [type, entries] of Object.entries(payload)) {
                if (!data.has(type)) data.set(type, new Map())
                const bucket = data.get(type)
                for (const [id, value] of Object.entries(entries)) {
                    if (value === null || value === undefined) bucket.delete(id)
                    else bucket.set(id, value)
                }
            }
        }
    }
    return {
        data,
        auth: {
            creds: initAuthCreds(),
            keys: addTransactionCapability(store, logger, { maxCommitRetries: 3, delayBetweenTriesMs: 1 })
        }
    }
}

test('status sessions live beside the chat session and can fall back to its handshake', async () => {
    const bob = makeAuth()
    const alice = makeAuth()
    const bobRepository = makeLibSignalRepository(bob.auth, logger)
    const aliceRepository = makeLibSignalRepository(alice.auth, logger)
    const bobJid = '111@s.whatsapp.net'
    const aliceJid = '222@s.whatsapp.net'

    assert.equal(bobRepository.supportsStatusSessions, true)

    const preKey = Curve.generateKeyPair()
    await bob.auth.keys.set({ 'pre-key': { 1: preKey } })
    await aliceRepository.injectE2ESession({
        jid: bobJid,
        session: {
            registrationId: bob.auth.creds.registrationId,
            identityKey: generateSignalPubKey(bob.auth.creds.signedIdentityKey.public),
            signedPreKey: {
                keyId: bob.auth.creds.signedPreKey.keyId,
                publicKey: generateSignalPubKey(bob.auth.creds.signedPreKey.keyPair.public),
                signature: bob.auth.creds.signedPreKey.signature
            },
            preKey: { keyId: 1, publicKey: generateSignalPubKey(preKey.public) }
        }
    })

    // The first handshake creates the chat session and consumes pre-key 1.
    const first = await aliceRepository.encryptMessage({ jid: bobJid, data: Buffer.from('hello') })
    assert.equal(first.type, 'pkmsg')
    const chat = await bobRepository.decryptMessage({ jid: aliceJid, type: first.type, ciphertext: first.ciphertext })
    assert.equal(chat.toString(), 'hello')

    // The sender still has no chat reply, so the next message is another pkmsg built on
    // the same base key. The status row is empty and the pre-key is gone: the status
    // decrypt must fall back to the matching chat session instead of failing.
    const second = await aliceRepository.encryptMessage({ jid: bobJid, data: Buffer.from('status handshake') })
    assert.equal(second.type, 'pkmsg')
    const viaFallback = await bobRepository.decryptMessage({
        jid: aliceJid,
        type: second.type,
        ciphertext: second.ciphertext,
        sessionScope: 'status'
    })
    assert.equal(viaFallback.toString(), 'status handshake')

    // Copy the chat session to the status row; a scoped decrypt must use the copy.
    const addr = bobRepository.jidToSignalProtocolAddress(aliceJid)
    const { [addr]: session } = await bob.auth.keys.get('session', [addr])
    await bob.auth.keys.set({ session: { [`${addr}_status`]: session } })
    const third = await aliceRepository.encryptMessage({ jid: bobJid, data: Buffer.from('scoped') })
    const scoped = await bobRepository.decryptMessage({
        jid: aliceJid,
        type: third.type,
        ciphertext: third.ciphertext,
        sessionScope: 'status'
    })
    assert.equal(scoped.toString(), 'scoped')
    assert.equal((await bobRepository.validateSession(aliceJid, 'status')).exists, true)

    // A status-scoped delete keeps the chat row; the default scope removes both.
    await bobRepository.deleteSession([aliceJid], 'status')
    assert.deepEqual(await bobRepository.validateSession(aliceJid, 'status'), { exists: false, reason: 'no session' })
    assert.equal((await bobRepository.validateSession(aliceJid)).exists, true)
    await bobRepository.deleteSession([aliceJid])
    assert.deepEqual(await bobRepository.validateSession(aliceJid), { exists: false, reason: 'no session' })
})
