import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { expandAppStateKeys } from 'baileys-core'
import { proto } from '../WAProto/index.js'
import { addTransactionCapability, makeCacheableSignalKeyStore } from '../lib/Utils/auth-utils.js'
import { decodeSyncdMutations, makeLtHashGenerator, newLTHashState } from '../lib/Utils/chat-utils.js'
import { aesEncrypt, hmacSign } from '../lib/Utils/crypto.js'
import { decodeMessageNode, decryptMessageNode, getStatusSessionScope, UNSUPPORTED_STATUS_SESSION_ERROR_TEXT } from '../lib/Utils/decode-wa-message.js'
import { migrateAuthState } from '../lib/Utils/migrate-auth-state.js'
import { useMultiFileAuthState } from '../lib/Utils/use-multi-file-auth-state.js'
import { useSingleFileAuthState } from '../lib/Utils/use-single-file-auth-state.js'
import { useSqliteAuthState } from '../lib/Utils/use-sqlite-auth-state.js'

const logger = {
    debug: () => {},
    info: () => {},
    trace: () => {},
    warn: () => {},
    error: () => {}
}

const collect = async iterable => {
    const out = []
    for await (const item of iterable) out.push(item)
    return out
}

const makeFakeAuth = ({ creds = {}, records = {}, listable = true, idsListable = true } = {}) => {
    const data = new Map()
    for (const [type, entries] of Object.entries(records)) {
        data.set(type, new Map(Object.entries(entries)))
    }
    const sets = []
    return {
        creds,
        sets,
        data,
        keys: {
            async get(type, ids) {
                const bucket = data.get(type) ?? new Map()
                const out = {}
                for (const id of ids) if (bucket.has(id)) out[id] = bucket.get(id)
                return out
            },
            async set(payload) {
                sets.push(payload)
                for (const [type, entries] of Object.entries(payload)) {
                    if (!data.has(type)) data.set(type, new Map())
                    const bucket = data.get(type)
                    for (const [id, value] of Object.entries(entries)) {
                        if (value === null || value === undefined) bucket.delete(id)
                        else bucket.set(id, value)
                    }
                }
            },
            ...(listable
                ? {
                      async *list(type) {
                          for (const [id, value] of data.get(type) ?? []) yield [id, value]
                      }
                  }
                : {}),
            ...(idsListable
                ? {
                      async *listIds(type) {
                          for (const id of (data.get(type) ?? new Map()).keys()) yield id
                      }
                  }
                : {})
        }
    }
}

test('migrateAuthState copies creds and records, skipping ids already in the destination', async () => {
    const from = makeFakeAuth({
        creds: { me: { id: '123@s.whatsapp.net' }, registrationId: 7 },
        records: {
            session: { a: Buffer.from('a'), b: Buffer.from('b') },
            'pre-key': { 1: Buffer.from('p1') }
        }
    })
    const to = makeFakeAuth({ creds: { registrationId: 0 }, records: { session: { a: Buffer.from('old') } } })

    const result = await migrateAuthState({ from, to, logger })

    assert.equal(result.creds.copied, true)
    assert.equal(to.creds.me.id, '123@s.whatsapp.net')
    assert.equal(to.creds.registrationId, 7)
    assert.equal(result.counts.session, 1)
    assert.equal(result.counts['pre-key'], 1)
    assert.equal(result.verified, true)
    assert.deepEqual(result.warnings, [])
    // 'a' was skipped, 'b' was copied
    assert.equal(to.data.get('session').get('a').toString(), 'old')
    assert.equal(to.data.get('session').get('b').toString(), 'b')
    assert.equal(to.data.get('pre-key').get('1').toString(), 'p1')
})

test('migrateAuthState flushes in batches of batchSize', async () => {
    const from = makeFakeAuth({ records: { session: { a: 1, b: 2, c: 3, d: 4, e: 5 } } })
    const to = makeFakeAuth({ idsListable: false })

    const result = await migrateAuthState({ from, to, batchSize: 2, verify: false })

    assert.equal(result.counts.session, 5)
    assert.equal(result.verified, false)
    const sessionSets = to.sets.filter(payload => payload.session)
    assert.deepEqual(sessionSets.map(payload => Object.keys(payload.session).length), [2, 2, 1])
})

test('migrateAuthState rejects a source without list()', async () => {
    const from = makeFakeAuth({ listable: false })
    const to = makeFakeAuth()
    await assert.rejects(() => migrateAuthState({ from, to }), /does not implement `list\(type\)`/)
})

test('migrateAuthState records a warning when the destination cannot enumerate ids', async () => {
    const from = makeFakeAuth({ records: { session: { a: 1 } } })
    const to = makeFakeAuth({ idsListable: false })
    const result = await migrateAuthState({ from, to, verify: false })
    assert.equal(result.counts.session, 1)
    assert.equal(result.verified, false)
})

test('listIds and list pass through both key-store wrappers', async () => {
    const store = {
        async get() {
            return {}
        },
        async set() {},
        async *list(type) {
            yield ['a', 1]
            yield ['b', 2]
        },
        async *listIds() {
            yield 'a'
            yield 'b'
        }
    }
    const cacheable = makeCacheableSignalKeyStore(store, logger)
    assert.deepEqual(await collect(cacheable.listIds('session')), ['a', 'b'])
    assert.deepEqual(await collect(cacheable.list('session')), [
        ['a', 1],
        ['b', 2]
    ])

    const transactional = addTransactionCapability(cacheable, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })
    assert.deepEqual(await collect(transactional.listIds('session')), ['a', 'b'])
    await transactional.transaction(async () => {
        assert.deepEqual(await collect(transactional.listIds('session')), ['a', 'b'])
    }, 'list-inside-transaction')
})

test('listIds is absent when the backing store does not implement it', () => {
    const store = { async get() {}, async set() {} }
    assert.equal('listIds' in makeCacheableSignalKeyStore(store, logger), false)
    assert.equal('listIds' in addTransactionCapability(store, logger, { maxCommitRetries: 1, delayBetweenTriesMs: 1 }), false)
})

test('transactWith commits record-scoped mutations atomically', async () => {
    const writes = []
    const store = {
        async get() {
            return {}
        },
        async set(data) {
            writes.push(data)
        }
    }
    const keys = addTransactionCapability(store, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })
    const value = await keys.transactWith({ records: [{ type: 'session', id: 'a' }, { type: 'pre-key', id: '1' }] }, async () => {
        await keys.set({ session: { a: Buffer.from('x') }, 'pre-key': { 1: Buffer.from('p') } })
        const read = await keys.get('session', ['a'])
        return read.a
    })
    assert.equal(value.toString(), 'x')
    assert.equal(writes.length, 1)
    assert.equal(writes[0].session.a.toString(), 'x')
    assert.equal(writes[0]['pre-key'][1].toString(), 'p')
})

test('transactWith re-enters a record already locked by the outer scope without deadlocking', async () => {
    const store = {
        async get() {
            return {}
        },
        async set() {}
    }
    const keys = addTransactionCapability(store, logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })
    const result = await keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
        return keys.transactWith({ records: [{ type: 'session', id: 'a' }] }, async () => {
            await keys.set({ session: { a: Buffer.from('nested') } })
            return 'done'
        })
    })
    assert.equal(result, 'done')
})

test('two stores share one AsyncLocalStorage but not each other\'s transaction context', async () => {
    const makeStore = () => ({
        async get() {
            return {}
        },
        async set() {}
    })
    const a = addTransactionCapability(makeStore(), logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })
    const b = addTransactionCapability(makeStore(), logger, { maxCommitRetries: 2, delayBetweenTriesMs: 1 })
    let bSawTransaction
    await a.transaction(async () => {
        bSawTransaction = b.isInTransaction()
        await b.transaction(async () => {}, 'b-key')
    }, 'a-key')
    assert.equal(bSawTransaction, false)
})

const generateMac = (operation, data, keyId, key) => {
    const opByte = operation === proto.SyncdMutation.SyncdOperation.SET ? 0x01 : 0x02
    const keyIdBuffer = Buffer.from(keyId)
    const keyData = new Uint8Array(1 + keyIdBuffer.length)
    keyData[0] = opByte
    keyData.set(keyIdBuffer, 1)
    const last = new Uint8Array(8)
    last[7] = keyData.length
    const total = new Uint8Array(keyData.length + data.length + last.length)
    total.set(keyData, 0)
    total.set(data, keyData.length)
    total.set(last, keyData.length + data.length)
    return hmacSign(total, key, 'sha512').subarray(0, 32)
}

const makeMutation = (keyData, keyId, plaintext, indexBytes) => {
    const keys = expandAppStateKeys(keyData)
    const encContent = aesEncrypt(plaintext, keys.valueEncryptionKey)
    const valueMac = generateMac(proto.SyncdMutation.SyncdOperation.SET, encContent, keyId, keys.valueMacKey)
    const indexMac = hmacSign(indexBytes, keys.indexKey)
    return {
        indexMac,
        valueMac,
        mutation: {
            operation: proto.SyncdMutation.SyncdOperation.SET,
            record: {
                index: { blob: indexMac },
                value: { blob: Buffer.concat([encContent, valueMac]) },
                keyId: { id: keyId }
            }
        }
    }
}

test('a record that decrypts but does not decode is skipped and still mixed into the LTHash', async () => {
    const keyData = randomBytes(32)
    const keyId = Buffer.from('test-key-id')
    const indexBytes = Buffer.from(JSON.stringify(['mute', '123@s.whatsapp.net']))
    // 0x00 is an invalid protobuf tag, so SyncActionData.decode throws.
    const { indexMac, valueMac, mutation } = makeMutation(keyData, keyId, Buffer.from([0x00]), indexBytes)
    const seen = []
    const state = newLTHashState()
    const result = await decodeSyncdMutations([mutation], state, async () => ({ keyData }), m => seen.push(m), true)
    assert.deepEqual(seen, [])
    assert.ok(result.indexValueMap[Buffer.from(indexMac).toString('base64')])
    const generator = makeLtHashGenerator(newLTHashState())
    generator.mix({ indexMac, valueMac, operation: proto.SyncdMutation.SyncdOperation.SET })
    assert.deepEqual(Buffer.from(result.hash), Buffer.from(generator.finish().hash))
})

test('an undecodable record does not abort the following valid record', async () => {
    const keyData = randomBytes(32)
    const keyId = Buffer.from('test-key-id')
    const bad = makeMutation(keyData, keyId, Buffer.from([0x00]), Buffer.from(JSON.stringify(['mute', '1'])))
    const indexBytes = Buffer.from(JSON.stringify(['pin', '2']))
    const syncAction = proto.SyncActionData.encode({ index: indexBytes }).finish()
    const good = makeMutation(keyData, keyId, syncAction, indexBytes)
    const seen = []
    await decodeSyncdMutations([bad.mutation, good.mutation], newLTHashState(), async () => ({ keyData }), m => seen.push(m), true)
    assert.equal(seen.length, 1)
    assert.deepEqual(Buffer.from(seen[0].syncAction.index), indexBytes)
})

const makeStanza = (tag, attrs, content = []) => ({ tag, attrs, content })

test('statusKind classifies personal, group and channel statuses without changing the chat', () => {
    const meId = '999@s.whatsapp.net'
    const personal = decodeMessageNode(makeStanza('message', { id: '1', from: 'status@broadcast', participant: '123@s.whatsapp.net', t: '1' }), meId, '')
    assert.equal(personal.fullMessage.statusKind, 'personal')
    assert.equal(personal.fullMessage.key.remoteJid, 'status@broadcast')

    const group = decodeMessageNode(makeStanza('status', { id: '2', from: '456@g.us', participant: '123@s.whatsapp.net', t: '1' }), meId, '')
    assert.equal(group.fullMessage.statusKind, 'group')
    assert.equal(group.fullMessage.key.remoteJid, '456@g.us')

    const channel = decodeMessageNode(makeStanza('status', { id: '3', from: '789@newsletter', t: '1' }), meId, '')
    assert.equal(channel.fullMessage.statusKind, 'channel')

    const plain = decodeMessageNode(makeStanza('message', { id: '4', from: '123@s.whatsapp.net', t: '1' }), meId, '')
    assert.equal(plain.fullMessage.statusKind, undefined)
})

test('getStatusSessionScope honors the mode and requires explicit metadata for group statuses', () => {
    const meta = [{ tag: 'meta', attrs: { session_scope: 'status' }, content: [] }]
    const personal = makeStanza('message', { from: 'status@broadcast' }, meta)
    assert.equal(getStatusSessionScope(personal, 1), 'status')
    assert.equal(getStatusSessionScope(personal, 0), undefined)
    assert.equal(getStatusSessionScope(makeStanza('message', { from: 'status@broadcast' }), 3), 'status')
    assert.equal(getStatusSessionScope(personal, 3), 'status')

    const group = makeStanza('status', { from: '456@g.us' }, meta)
    assert.equal(getStatusSessionScope(group, 1), 'status')
    assert.equal(getStatusSessionScope(makeStanza('status', { from: '456@g.us' }), 3), undefined)
    assert.equal(getStatusSessionScope(makeStanza('message', { from: '123@s.whatsapp.net' }, meta), 3), undefined)
})

test('status-scoped decrypt is refused when the repository does not support status sessions', async () => {
    const stanza = makeStanza(
        'message',
        { id: '5', from: 'status@broadcast', participant: '123@s.whatsapp.net', t: '1' },
        [
            { tag: 'meta', attrs: { session_scope: 'status' }, content: [] },
            { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from('ciphertext') }
        ]
    )
    let decryptCalled = false
    const repository = {
        supportsStatusSessions: false,
        lidMapping: { getLIDForPN: async () => undefined },
        decryptMessage: async () => {
            decryptCalled = true
            return Buffer.alloc(0)
        }
    }
    const { fullMessage, decrypt } = decryptMessageNode(stanza, '999@s.whatsapp.net', '', repository, logger)
    await decrypt()
    assert.equal(decryptCalled, false)
    assert.equal(fullMessage.messageStubParameters[0], UNSUPPORTED_STATUS_SESSION_ERROR_TEXT)
})

test('status-scoped decrypt passes the scope through when the repository supports it', async () => {
    const stanza = makeStanza(
        'message',
        { id: '6', from: 'status@broadcast', participant: '123@s.whatsapp.net', t: '1' },
        [
            { tag: 'meta', attrs: { session_scope: 'status' }, content: [] },
            { tag: 'enc', attrs: { type: 'msg' }, content: Buffer.from('ciphertext') }
        ]
    )
    const calls = []
    const message = proto.Message.encode({ conversation: 'hi' }).finish()
    const repository = {
        supportsStatusSessions: true,
        lidMapping: { getLIDForPN: async () => undefined },
        decryptMessage: async args => {
            calls.push(args)
            return Buffer.concat([Buffer.from(message), Buffer.from([0, 0, 0, 4])])
        }
    }
    const { fullMessage, decrypt } = decryptMessageNode(stanza, '999@s.whatsapp.net', '', repository, logger)
    await decrypt()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].sessionScope, 'status')
    assert.equal(fullMessage.message.conversation, 'hi')
})

test('multi-file auth state enumerates its keys for migration', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'llama-auth-'))
    try {
        const { state } = await useMultiFileAuthState(folder)
        await state.keys.set({
            session: { 'a.0': Buffer.from('session') },
            'sender-key': { 'g@g.us::u.0': Buffer.from('sender') },
            'sender-key-memory': { 'g@g.us': Buffer.from('memory') }
        })
        assert.deepEqual(await collect(state.keys.listIds('session')), ['a.0'])
        assert.deepEqual(await collect(state.keys.listIds('sender-key')), ['g@g.us::u.0'])
        assert.deepEqual(await collect(state.keys.listIds('sender-key-memory')), ['g@g.us'])
        const listed = await collect(state.keys.list('session'))
        assert.equal(listed[0][1].toString(), 'session')
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test('single-file auth state enumerates its keys by longest type prefix', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'llama-auth-'))
    const file = join(folder, 'auth.json')
    try {
        const single = await useSingleFileAuthState(file)
        await single.state.keys.set({
            session: { 'a.0': Buffer.from('session') },
            'sender-key': { 'g@g.us::u.0': Buffer.from('sender') },
            'sender-key-memory': { 'g@g.us': Buffer.from('memory') }
        })
        assert.deepEqual(await collect(single.state.keys.listIds('session')), ['a.0'])
        assert.deepEqual(await collect(single.state.keys.listIds('sender-key')), ['g@g.us::u.0'])
        assert.deepEqual(await collect(single.state.keys.listIds('sender-key-memory')), ['g@g.us'])
        assert.equal((await collect(single.state.keys.list('session')))[0][1].toString(), 'session')
        await single.flush()
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})

test('sqlite auth state enumerates its keys for migration', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'llama-auth-'))
    const dbPath = join(folder, 'auth.db')
    try {
        const sqlite = await useSqliteAuthState(dbPath)
        await sqlite.state.keys.set({ session: { 'a.0': Buffer.from('session') }, 'pre-key': { 1: Buffer.from('pre') } })
        assert.deepEqual(await collect(sqlite.state.keys.listIds('session')), ['a.0'])
        assert.deepEqual((await collect(sqlite.state.keys.list('pre-key'))).map(([id]) => id), ['1'])
        await sqlite.state.keys.set({ session: { 'a.0': null } })
        assert.deepEqual(await collect(sqlite.state.keys.listIds('session')), [])
        sqlite.close?.()
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
})
