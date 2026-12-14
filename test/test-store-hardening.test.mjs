import { existsSync, writeFileSync, rmSync } from 'node:fs'
import { makeInMemoryStore } from '../lib/Store/make-in-memory-store.js'

const logger = { debug() {}, info() {}, trace() {}, warn() {}, error() {} }
const store = makeInMemoryStore({ logger, maxMessagesPerChat: 2 })

// 1. corrupt file must not crash and must be quarantined
const bad = '/tmp/opencode/bad-store.json'
writeFileSync(bad, '{rusak')
rmSync(bad + '.corrupt', { force: true })
let crashed = false
try {
	store.readFromFile(bad)
} catch {
	crashed = true
}
console.log('corrupt file: crashed =', crashed, '| quarantined =', existsSync(bad + '.corrupt'))

// 2. capacity cap per chat
const handlers = {}
const ev = new Proxy({}, {
	get: () => (event, fn) => { handlers[event] = fn }
})
store.bind(ev)
const mk = id => ({ key: { remoteJid: 'chat@s.whatsapp.net', id, fromMe: true }, message: { conversation: id }, messageTimestamp: 1 })
handlers['messages.upsert']({ messages: [mk('a'), mk('b'), mk('c'), mk('d')], type: 'append' })
const list = store.messages['chat@s.whatsapp.net']
console.log('cap: stored =', list.array.length, '| ids =', list.array.map(m => m.key.id).join(','))

// 3. loadMessages cursors: before works, after must return the messages that follow
const store2 = makeInMemoryStore({ logger })
const handlers2 = {}
const ev2 = new Proxy({}, { get: () => (event, fn) => { handlers2[event] = fn } })
store2.bind(ev2)
for (const id of ['M1', 'M2', 'M3', 'M4', 'M5']) {
	handlers2['messages.upsert']({ messages: [mk(id)], type: 'append' })
	await new Promise(r => setTimeout(r, 2))
}
const before = (await store2.loadMessages('chat@s.whatsapp.net', 10, { before: { id: 'M3' } })).map(m => m.key.id)
const after = (await store2.loadMessages('chat@s.whatsapp.net', 2, { after: { id: 'M3' } })).map(m => m.key.id)
const afterUnknown = (await store2.loadMessages('chat@s.whatsapp.net', 2, { after: { id: 'NOPE' } })).map(m => m.key.id)
console.log('loadMessages before M3 =', before.join(','), '| after M3 (count 2) =', after.join(','), '| after unknown =', afterUnknown.length)
if (after.join(',') !== 'M4,M5' || afterUnknown.length !== 0) {
	throw new Error('loadMessages after cursor is broken')
}
