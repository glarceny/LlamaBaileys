import { randomBytes } from 'node:crypto'
import { proto } from '../WAProto/index.js'
import { messageSecretCrypto } from '../lib/Utils/message-secret-crypto.js'
import { decryptMessageAddon } from '../lib/Utils/message-addon.js'

// 1. crypto roundtrip
const secret = randomBytes(32)
const iv = randomBytes(12)
const stanzaId = 'ABCDEF123'
const originalSender = '111@s.whatsapp.net'
const addonSender = '222@s.whatsapp.net'
const plaintext = Buffer.from('hello addon')
const sealed = messageSecretCrypto.encryptAddon(
	plaintext, secret, iv, stanzaId,
	{ originalSender, addonSender }, 'Message Edit'
)
const opened = messageSecretCrypto.decryptAddon(
	sealed, iv, secret, stanzaId,
	[{ originalSender: '999@s.whatsapp.net', addonSender }, { originalSender, addonSender }], 'Message Edit'
)
console.log('roundtrip:', Buffer.from(opened.plaintext).toString(), '| candidate index:', opened.index)

// 2. edit addon end-to-end
const me = { id: '222@s.whatsapp.net', lid: '222@lid' }
const parentKey = { remoteJid: 'chat@s.whatsapp.net', id: 'PARENT1', fromMe: true }
const inner = {
	protocolMessage: {
		type: 14,
		key: parentKey,
		editedMessage: { conversation: 'edited text' },
		timestampMs: 2_000
	}
}
const sealedEdit = messageSecretCrypto.encryptAddon(
	proto.Message.encode(inner).finish(), secret, iv, parentKey.id,
	{ originalSender: me.id, addonSender: me.id }, 'Message Edit'
)
const res = await decryptMessageAddon(
	{
		key: { remoteJid: 'chat@s.whatsapp.net', id: 'ADDON1', fromMe: true },
		message: { secretEncryptedMessage: { targetMessageKey: parentKey, encPayload: sealedEdit, encIv: iv, secretEncType: 2 } },
		messageTimestamp: 1_500
	},
	{
		me,
		getParent: async () => undefined,
		getStoredParent: async k => (k.id === parentKey.id ? { messageSecret: secret, timestampS: 1_000 } : undefined),
		lidMapping: { getLIDForPN: async () => undefined, getPNForLID: async () => undefined },
		logger: console
	}
)
console.log('addon ok:', res.ok, '| kind:', res.kind, '| edited:', res.ok ? res.message.protocolMessage.editedMessage : res.reason)

// 3. edit more than 20 minutes after the parent must be rejected
const late = await decryptMessageAddon(
	{
		key: { remoteJid: 'chat@s.whatsapp.net', id: 'ADDON2', fromMe: true },
		message: { secretEncryptedMessage: { targetMessageKey: parentKey, encPayload: sealedEdit, encIv: iv, secretEncType: 2 } },
		messageTimestamp: 1_000 + 21 * 60
	},
	{
		me,
		getParent: async () => undefined,
		getStoredParent: async k => (k.id === parentKey.id ? { messageSecret: secret, timestampS: 1_000 } : undefined),
		lidMapping: { getLIDForPN: async () => undefined, getPNForLID: async () => undefined },
		logger: console
	}
)
console.log('late edit ok:', late.ok, '| reason:', late.reason)

// 4. message-secret store: persist and read back
import { MessageSecretStore } from '../lib/Utils/message-secret-store.js'
const backing = { data: {} }
const keys = {
	async get(type, ids) {
		const out = {}
		for (const id of ids) {
			const v = backing.data[`${type}.${id}`]
			if (v !== undefined) out[id] = v
		}
		return out
	},
	async set(obj) {
		for (const type in obj) for (const id in obj[type]) {
			const v = obj[type][id]
			if (v === null || v === undefined) delete backing.data[`${type}.${id}`]
			else backing.data[`${type}.${id}`] = v
		}
	}
}
const store = new MessageSecretStore(keys, () => me.id, console, { getLIDForPN: async () => undefined, getPNForLID: async () => undefined })
store.remember(parentKey, { messageContextInfo: { messageSecret: secret } }, 1_000)
await store.flush()
console.log('stored keys:', Object.keys(backing.data).length)
const store2 = new MessageSecretStore(keys, () => me.id, console, { getLIDForPN: async () => undefined, getPNForLID: async () => undefined })
const fromDisk = await store2.get(parentKey)
console.log('read from key store:', !!fromDisk?.messageSecret, '| timestamp:', fromDisk?.timestampS)
const viaStore = await decryptMessageAddon(
	{
		key: { remoteJid: 'chat@s.whatsapp.net', id: 'ADDON3', fromMe: true },
		message: { secretEncryptedMessage: { targetMessageKey: parentKey, encPayload: sealedEdit, encIv: iv, secretEncType: 2 } },
		messageTimestamp: 1_500
	},
	{
		me,
		getParent: async () => undefined,
		getStoredParent: k => store2.get(k),
		lidMapping: { getLIDForPN: async () => undefined, getPNForLID: async () => undefined },
		logger: console
	}
)
console.log('addon via secret store ok:', viaStore.ok, '| edited:', viaStore.ok ? viaStore.message.protocolMessage.editedMessage.conversation : viaStore.reason)
