import assert from 'node:assert/strict'
import test from 'node:test'
import { MessageRetryManager } from '../lib/Utils/message-retry-manager.js'
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js'
import { parseAndInjectE2ESessions } from '../lib/Utils/signal.js'
import { extractCommunityMetadata } from '../lib/Socket/communities.js'
import { USyncQuery } from '../lib/WAUSync/USyncQuery.js'
import { USyncBotProfileProtocol } from '../lib/WAUSync/Protocols/UsyncBotProfileProtocol.js'

const logger = {
    debug: () => {},
    info: () => {},
    trace: () => {},
    warn: () => {},
    error: () => {}
}

test('retry budget: tryIncrement stops at maxMsgRetryCount and keeps the count', () => {
    const retry = new MessageRetryManager(logger, 2)
    assert.deepEqual(retry.tryIncrement('MSG'), { proceed: true, count: 1 })
    assert.deepEqual(retry.tryIncrement('MSG'), { proceed: true, count: 2 })
    assert.deepEqual(retry.tryIncrement('MSG'), { proceed: false, count: 2 })
    // a failed retry keeps the exhausted counter, so the next delivery does not start over
    retry.markRetryFailed('MSG')
    assert.equal(retry.getRetryCount('MSG'), 2)
    assert.deepEqual(retry.tryIncrement('MSG'), { proceed: false, count: 2 })
})

test('retry budget: restoreRetryCount raises but never lowers the in-memory count', () => {
    const retry = new MessageRetryManager(logger, 5)
    retry.restoreRetryCount('MSG', 3)
    assert.equal(retry.getRetryCount('MSG'), 3)
    retry.restoreRetryCount('MSG', 1)
    assert.equal(retry.getRetryCount('MSG'), 3)
})

test('retry budget: each message id has its own budget', () => {
    const retry = new MessageRetryManager(logger, 2)
    retry.tryIncrement('A')
    retry.tryIncrement('A')
    assert.deepEqual(retry.tryIncrement('A'), { proceed: false, count: 2 })
    // the exhausted first id of a batched receipt does not block the others
    assert.deepEqual(retry.tryIncrement('B'), { proceed: true, count: 1 })
})

test('retry budget: a count restored after a reconnect is charged once', () => {
    const retry = new MessageRetryManager(logger, 3)
    // the app passes the same msgRetryCounterCache to the new socket
    retry.restoreRetryCount('MSG', 2)
    assert.deepEqual(retry.tryIncrement('MSG'), { proceed: true, count: 3 })
    assert.deepEqual(retry.tryIncrement('MSG'), { proceed: false, count: 3 })
})

const text = (tag, content) => ({ tag, attrs: {}, content })

test('USync bot profile: an empty <bot/> parses to null', () => {
    const parser = new USyncBotProfileProtocol()
    assert.equal(parser.parser({ tag: 'bot', attrs: {} }), null)
})

test('USync bot profile: <profile> is read from the protocol node, empty bots are dropped', () => {
    const profileUser = {
        tag: 'user',
        attrs: { jid: '867051314767696@bot' },
        content: [
            {
                tag: 'bot',
                attrs: {},
                content: [
                    {
                        tag: 'profile',
                        attrs: { persona_id: 'persona-1' },
                        content: [
                            text('default', 'true'),
                            text('name', 'Meta AI'),
                            text('description', 'Ask me anything')
                        ]
                    }
                ]
            }
        ]
    }
    const emptyBotUser = { tag: 'user', attrs: { jid: '1807055946647697@bot' }, content: [{ tag: 'bot', attrs: {} }] }
    const reply = {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            {
                tag: 'usync',
                attrs: {},
                content: [{ tag: 'list', attrs: {}, content: [profileUser, emptyBotUser] }]
            }
        ]
    }
    const result = new USyncQuery().withBotProfileProtocol().parseUSyncQueryResult(reply)
    assert.equal(result.list.length, 2)
    assert.equal(result.list[0].bot.name, 'Meta AI')
    assert.equal(result.list[1].bot, undefined)
})

const userNode = (jid, extra = []) => ({
    tag: 'user',
    attrs: { jid },
    content: [
        { tag: 'identity', attrs: {}, content: Buffer.alloc(32) },
        {
            tag: 'skey',
            attrs: {},
            content: [
                { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 1]) },
                { tag: 'value', attrs: {}, content: Buffer.alloc(32) },
                { tag: 'signature', attrs: {}, content: Buffer.alloc(64) }
            ]
        },
        {
            tag: 'key',
            attrs: {},
            content: [
                { tag: 'id', attrs: {}, content: Buffer.from([0, 0, 2]) },
                { tag: 'value', attrs: {}, content: Buffer.alloc(32) }
            ]
        },
        { tag: 'registration', attrs: {}, content: Buffer.from([0, 0, 0, 1]) },
        ...extra
    ]
})

test('parseAndInjectE2ESessions injects every good bundle before throwing the first user error', async () => {
    const injected = []
    const repository = {
        injectE2ESession: async ({ jid }) => {
            injected.push(jid)
        }
    }
    const result = {
        tag: 'iq',
        attrs: { type: 'result' },
        content: [
            {
                tag: 'list',
                attrs: {},
                content: [
                    userNode('good-1@s.whatsapp.net'),
                    userNode('bad@s.whatsapp.net', [{ tag: 'error', attrs: { code: '406', text: 'not-acceptable' } }]),
                    userNode('good-2@s.whatsapp.net')
                ]
            }
        ]
    }
    await assert.rejects(() => parseAndInjectE2ESessions(result, repository), /not-acceptable/)
    assert.deepEqual(injected, ['good-1@s.whatsapp.net', 'good-2@s.whatsapp.net'])
})

const groupWithParent = {
    tag: 'group',
    attrs: { id: '120363000000000001', subject: 'My Community', creation: '1700000000' },
    content: [
        { tag: 'parent', attrs: {} },
        { tag: 'participant', attrs: { jid: '15550000001@s.whatsapp.net', type: 'superadmin' } },
        {
            tag: 'description',
            attrs: { id: 'desc-1' },
            content: [{ tag: 'body', attrs: {}, content: Buffer.from('About') }]
        }
    ]
}

test('extractCommunityMetadata falls back to the <group><parent/> parser', () => {
    const meta = extractCommunityMetadata({ tag: 'result', attrs: {}, content: [groupWithParent] })
    assert.equal(meta.id, '120363000000000001@g.us')
    assert.equal(meta.subject, 'My Community')
    assert.equal(meta.isCommunity, true)
    assert.equal(meta.desc, 'About')
})

test('extractCommunityMetadata surfaces an <error> reply as an HttpError with its code', () => {
    assert.throws(
        () => extractCommunityMetadata({ tag: 'iq', attrs: { type: 'error' }, content: [{ tag: 'error', attrs: { code: '404', text: 'item-not-found' } }] }),
        err => err.statusCode === 404 && /item-not-found/.test(err.message)
    )
})

const makeKeys = stored => {
    const writes = []
    return {
        writes,
        get: async (type, ids) => {
            assert.equal(type, 'lid-mapping')
            return Object.fromEntries(ids.filter(id => stored[id]).map(id => [id, stored[id]]))
        },
        set: async data => {
            writes.push(data)
        },
        transaction: async fn => fn()
    }
}

test('LID mappings: storeLIDPNMappings keeps its void return and skips known pairs', async () => {
    const keys = makeKeys({ 111: '900' })
    const store = new LIDMappingStore(keys, logger, async () => [])
    const result = await store.storeLIDPNMappings([{ lid: '900@lid', pn: '111@s.whatsapp.net' }])
    assert.equal(result, undefined)
    assert.equal(keys.writes.length, 0)
})

test('LID mappings: getLIDsForPNs without USync reads local mappings only', async () => {
    let usyncCalls = 0
    const store = new LIDMappingStore(makeKeys({ 111: '900' }), logger, async () => {
        usyncCalls++
        return []
    })
    const result = await store.getLIDsForPNs(['111@s.whatsapp.net', '112@s.whatsapp.net'], { useUSync: false })
    assert.deepEqual(result, [{ pn: '111@s.whatsapp.net', lid: '900@lid' }])
    assert.equal(usyncCalls, 0)
})
