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
