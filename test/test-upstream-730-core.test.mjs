import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import test from 'node:test'
import { proto } from '../WAProto/index.js'
import { WAMessageStatus, makeEventBuffer } from '../lib/index.js'
import {
    MAX_APP_STATE_SYNC_KEY_VERSIONS,
    decodePatches,
    encodeSyncdPatch,
    getAppStateSyncKeyVersionIds,
    newLTHashState,
    processSyncAction,
    storeAppStateSyncKey
} from '../lib/Utils/chat-utils.js'
import { decodeBinaryNode, encodeBinaryNode } from '../lib/WABinary/index.js'

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {} }

const collectConsolidated = ev => {
    const seen = []
    ev.process(events => {
        seen.push(events)
    })
    return seen
}

// --- event buffer: flush, ordering and pending updates -----------------------

test('event buffer consolidates an upsert with its later update on flush', () => {
    const ev = makeEventBuffer(logger)
    const seen = collectConsolidated(ev)
    const key = { remoteJid: 'a@s.whatsapp.net', id: 'm1', fromMe: false }
    ev.buffer()
    ev.emit('messages.upsert', { messages: [{ key, message: { conversation: 'hi' } }], type: 'notify' })
    ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
    ev.flush()
    assert.equal(seen.length, 1)
    assert.equal(seen[0]['messages.upsert'].messages[0].status, WAMessageStatus.READ)
})

test('event buffer keeps upsert order', () => {
    const ev = makeEventBuffer(logger)
    const seen = collectConsolidated(ev)
    const key = id => ({ remoteJid: 'a@s.whatsapp.net', id, fromMe: false })
    ev.buffer()
    ev.emit('messages.upsert', { messages: [{ key: key('m1'), message: { conversation: '1' } }], type: 'notify' })
    ev.emit('messages.upsert', { messages: [{ key: key('m2'), message: { conversation: '2' } }], type: 'notify' })
    ev.flush()
    assert.deepEqual(
        seen[0]['messages.upsert'].messages.map(m => m.key.id),
        ['m1', 'm2']
    )
})

test('event buffer sends requestId messages at once and folds in buffered changes', () => {
    const ev = makeEventBuffer(logger)
    const seen = collectConsolidated(ev)
    const key = { remoteJid: 'a@s.whatsapp.net', id: 'm1', fromMe: false }
    ev.buffer()
    ev.emit('messages.upsert', { messages: [{ key, message: { conversation: 'placeholder' } }], type: 'notify' })
    ev.emit('messages.update', [{ key, update: { status: WAMessageStatus.READ } }])
    ev.emit('messages.upsert', {
        messages: [{ key, message: { conversation: 'recovered' } }],
        type: 'notify',
        requestId: 'req-1'
    })
    const immediate = seen.at(-1)['messages.upsert']
    assert.equal(immediate.requestId, 'req-1')
    assert.equal(immediate.messages[0].message.conversation, 'recovered')
    assert.equal(immediate.messages[0].status, WAMessageStatus.READ)
    ev.flush()
    assert.equal(
        seen.some(events => events['messages.upsert']?.messages.some(m => m.message?.conversation === 'placeholder')),
        false
    )
})

test('event buffer keeps conditional chat updates across flushes and applies them in order', () => {
    const ev = makeEventBuffer(logger)
    const seen = collectConsolidated(ev)
    const chatId = 'b@s.whatsapp.net'
    ev.buffer()
    ev.emit('chats.update', [{ id: chatId, pinned: true, conditional: data => (data.historySets.chats[chatId] ? true : undefined) }])
    ev.flush()
    assert.equal(seen.length, 0)

    ev.buffer()
    ev.emit('messaging-history.set', { chats: [{ id: chatId }], contacts: [], messages: [], isLatest: true })
    ev.flush()
    const chat = seen[0]['messaging-history.set'].chats.find(c => c.id === chatId)
    assert.equal(chat.pinned, true)
})

test('event buffer lets a newer chat update supersede a queued conditional one', () => {
    const ev = makeEventBuffer(logger)
    const seen = collectConsolidated(ev)
    const chatId = 'c@s.whatsapp.net'
    ev.buffer()
    ev.emit('chats.update', [{ id: chatId, pinned: true, conditional: data => (data.historySets.chats[chatId] ? true : undefined) }])
    ev.emit('chats.update', [{ id: chatId, pinned: false }])
    ev.flush()
    ev.buffer()
    ev.emit('messaging-history.set', { chats: [{ id: chatId }], contacts: [], messages: [], isLatest: true })
    ev.flush()
    const chat = seen.flatMap(events => events['messaging-history.set']?.chats ?? []).find(c => c.id === chatId)
    assert.equal(chat.pinned, false)
})

test('event buffer merges group updates with the latest values and actor', () => {
    const ev = makeEventBuffer(logger)
    const seen = collectConsolidated(ev)
    ev.buffer()
    ev.emit('groups.update', [{ id: 'g@g.us', subject: 'a', author: 'x', authorPn: '1' }])
    ev.emit('groups.update', [{ id: 'g@g.us', subject: 'b' }])
    ev.flush()
    const update = seen[0]['groups.update'][0]
    assert.equal(update.subject, 'b')
    assert.equal(update.author, undefined)
    assert.equal(update.authorPn, undefined)
})

// --- WABinary: encode / decode roundtrip -------------------------------------

test('binary encode/decode roundtrips tokens, prototype names, buffers and children', async () => {
    const node = {
        tag: 'message',
        attrs: { to: '12345@s.whatsapp.net', type: 'text', constructor: 'own value' },
        content: [
            { tag: 'body', attrs: {}, content: 'hello' },
            { tag: 'blob', attrs: {}, content: Buffer.from([1, 2, 3, 255]) }
        ]
    }
    const decoded = await decodeBinaryNode(encodeBinaryNode(node))
    assert.equal(decoded.tag, 'message')
    assert.equal(decoded.attrs.to, '12345@s.whatsapp.net')
    assert.equal(decoded.attrs.type, 'text')
    assert.equal(decoded.attrs.constructor, 'own value')
    assert.equal(decoded.content[0].content.toString(), 'hello')
    assert.deepEqual([...decoded.content[1].content], [1, 2, 3, 255])
})

test('binary JID encoding only uses AD_JID when it roundtrips', async () => {
    const roundtrip = async value => (await decodeBinaryNode(encodeBinaryNode({ tag: 'x', attrs: { jid: value } }))).attrs.jid
    assert.equal(await roundtrip('12345:12@s.whatsapp.net'), '12345:12@s.whatsapp.net')
    assert.equal(await roundtrip('12345:3@lid'), '12345:3@lid')
    // agent suffix and out-of-range devices fall back to a raw string
    assert.equal(await roundtrip('12345_5@s.whatsapp.net'), '12345_5@s.whatsapp.net')
    assert.equal(await roundtrip('12345:999@s.whatsapp.net'), '12345:999@s.whatsapp.net')
    assert.equal(await roundtrip('12345:12@newsletter'), '12345:12@newsletter')
})

test('binary encode handles empty and packed string content', async () => {
    const decoded = await decodeBinaryNode(
        encodeBinaryNode({
            tag: 'x',
            attrs: { empty: '', nibble: '123-45', hex: 'ABCDEF' },
            content: ''
        })
    )
    assert.equal(decoded.attrs.empty, '')
    assert.equal(decoded.attrs.nibble, '123-45')
    assert.equal(decoded.attrs.hex, 'ABCDEF')
    assert.equal(decoded.content.toString(), '')
})

// --- app state: key versions and patch handling -----------------------------

const makeMemoryKeyStore = () => {
    const values = new Map()
    return {
        values,
        async get(type, ids) {
            const out = {}
            for (const id of ids) {
                if (values.has(id)) out[id] = values.get(id)
            }
            return out
        },
        async set(data) {
            for (const [id, value] of Object.entries(data['app-state-sync-key'] ?? {})) {
                if (value) values.set(id, value)
                else values.delete(id)
            }
        }
    }
}

test('app state sync keys keep earlier versions under the same id', async () => {
    const keyStore = makeMemoryKeyStore()
    const keyId = Buffer.from('key-1').toString('base64')
    assert.deepEqual(getAppStateSyncKeyVersionIds(keyId), [keyId, `${keyId}.1`, `${keyId}.2`, `${keyId}.3`])
    assert.equal(MAX_APP_STATE_SYNC_KEY_VERSIONS, 4)

    const a = { keyData: randomBytes(32) }
    const b = { keyData: randomBytes(32) }
    assert.equal(await storeAppStateSyncKey(keyStore, keyId, a), false)
    assert.equal(await storeAppStateSyncKey(keyStore, keyId, a), false)
    assert.equal(await storeAppStateSyncKey(keyStore, keyId, b), true)
    assert.deepEqual(keyStore.values.get(keyId), b)
    assert.deepEqual(keyStore.values.get(`${keyId}.1`), a)

    // the oldest version is dropped once all slots are used
    const keys = [randomBytes(32), randomBytes(32), randomBytes(32)]
    for (const keyData of keys) await storeAppStateSyncKey(keyStore, keyId, { keyData })
    assert.deepEqual(keyStore.values.get(keyId), { keyData: keys[2] })
    assert.deepEqual(keyStore.values.get(`${keyId}.1`), { keyData: keys[1] })
    assert.deepEqual(keyStore.values.get(`${keyId}.2`), { keyData: keys[0] })
    assert.deepEqual(keyStore.values.get(`${keyId}.3`), b)
})

test('app state patch decodes when its key moved to a versioned id', async () => {
    const keyStore = makeMemoryKeyStore()
    const keyId = Buffer.from('key-2').toString('base64')
    const keyA = { keyData: randomBytes(32) }
    await storeAppStateSyncKey(keyStore, keyId, keyA)
    const getKey = async id => keyStore.values.get(id)

    const { patch, state } = await encodeSyncdPatch(
        {
            type: 'regular',
            index: ['mute', '123@s.whatsapp.net'],
            syncAction: { muteAction: { muted: true, muteEndTimestamp: 123 } },
            apiVersion: 2,
            operation: proto.SyncdMutation.SyncdOperation.SET
        },
        keyId,
        newLTHashState(),
        getKey
    )
    patch.version = { version: state.version }

    // a newer key arrives under the same id: the patch key is kept as `${id}.1`
    await storeAppStateSyncKey(keyStore, keyId, { keyData: randomBytes(32) })
    const decoded = await decodePatches('regular', [patch], newLTHashState(), getKey, {}, undefined, logger, true)
    const mutation = Object.values(decoded.mutationMap)[0]
    assert.equal(mutation.syncAction.value.muteAction.muted, true)
    assert.equal(mutation.operation, proto.SyncdMutation.SyncdOperation.SET)
})

test('app state patch is skipped when only the newer key remains', async () => {
    const keyStore = makeMemoryKeyStore()
    const keyId = Buffer.from('key-3').toString('base64')
    await storeAppStateSyncKey(keyStore, keyId, { keyData: randomBytes(32) })
    const getKey = async id => keyStore.values.get(id)
    const { patch, state } = await encodeSyncdPatch(
        {
            type: 'regular',
            index: ['mute', '123@s.whatsapp.net'],
            syncAction: { muteAction: { muted: true } },
            apiVersion: 2,
            operation: proto.SyncdMutation.SyncdOperation.SET
        },
        keyId,
        newLTHashState(),
        getKey
    )
    patch.version = { version: state.version }
    keyStore.values.delete(keyId)
    await storeAppStateSyncKey(keyStore, keyId, { keyData: randomBytes(32) })
    const decoded = await decodePatches('regular', [patch], newLTHashState(), getKey, {}, undefined, logger, true)
    assert.deepEqual(Object.keys(decoded.mutationMap), [])
})

test('process sync action applies label edit fields and ignores a REMOVE', () => {
    const emitted = []
    const ev = { emit: (event, data) => emitted.push([event, data]) }
    processSyncAction(
        {
            syncAction: {
                value: {
                    labelEditAction: {
                        name: 'list',
                        color: 3,
                        deleted: false,
                        predefinedId: 1,
                        type: 2,
                        isActive: true,
                        isImmutable: false,
                        orderIndex: 5
                    }
                }
            },
            index: ['label_edit', '1']
        },
        ev,
        undefined,
        undefined,
        logger
    )
    const [, label] = emitted.find(([event]) => event === 'labels.edit')
    assert.equal(label.name, 'list')
    assert.equal(label.type, 2)
    assert.equal(label.isActive, true)
    assert.equal(label.isImmutable, false)
    assert.equal(label.orderIndex, 5)

    emitted.length = 0
    processSyncAction(
        {
            syncAction: { value: { labelEditAction: { name: 'list', color: 3, deleted: true } } },
            index: ['label_edit', '1'],
            operation: proto.SyncdMutation.SyncdOperation.REMOVE
        },
        ev,
        undefined,
        undefined,
        logger
    )
    assert.equal(emitted.some(([event]) => event === 'labels.edit'), false)
})

test('process sync action reports a contact REMOVE', () => {
    const emitted = []
    const ev = { emit: (event, data) => emitted.push([event, data]) }
    processSyncAction(
        {
            syncAction: { value: { contactAction: { fullName: 'ignored' } } },
            index: ['contact', '123@s.whatsapp.net'],
            operation: proto.SyncdMutation.SyncdOperation.REMOVE
        },
        ev,
        undefined,
        undefined,
        logger
    )
    assert.deepEqual(emitted, [
        ['contacts.update', [{ id: '123@s.whatsapp.net', name: undefined, notify: undefined }]]
    ])
})
