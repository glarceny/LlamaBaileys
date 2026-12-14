import { prepareWAMessageMedia } from '../lib/Utils/messages.js'
import { MessageRetryManager } from '../lib/Utils/message-retry-manager.js'

// ---- bug 1: flushAll alias must exist and behave like clear ----
const logs = []
const logger = {
	debug: (...a) => logs.push(['debug', ...a]),
	info: () => {},
	trace: () => {},
	warn: (...a) => logs.push(['warn', ...a]),
	error: (...a) => logs.push(['error', ...a])
}
const retry = new MessageRetryManager(logger, 5)
retry.addRecentMessage('chat@s.whatsapp.net', 'MSG1', { message: { conversation: 'x' } })
const before = retry.getRecentMessage('chat@s.whatsapp.net', 'MSG1')
retry.flushAll()
const after = retry.getRecentMessage('chat@s.whatsapp.net', 'MSG1')
console.log('flushAll exists:', typeof retry.flushAll === 'function', '| before:', !!before, '| after clear:', after === undefined)

// ---- bug 3: media temp files must be cleaned without a warning ----
const png = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
	'base64'
)
logs.length = 0
const media = await prepareWAMessageMedia(
	{ image: png, caption: 'test' },
	{
		logger,
		jid: '628123@s.whatsapp.net',
		upload: async () => ({ mediaUrl: 'https://mmg.whatsapp.net/x', directPath: '/v/x' })
	}
)
const warns = logs.filter(l => l[0] === 'warn')
console.log('media prepared:', !!media.imageMessage, '| warnings:', warns.length ? warns.map(w => w.slice(1)) : 'none')
