import { maybeCaptureUnknownMessage } from '../lib/Utils/decode-wa-message.js'

const logger = { debug() {} }
const captured = []
const delay = ms => new Promise(r => setTimeout(r, ms))

// a known message is not captured
maybeCaptureUnknownMessage(info => captured.push(info), logger, {
	key: { id: 'known' },
	message: { conversation: 'hi' },
	raw: Buffer.from('x')
})

// a message without a known content type is captured together with its raw bytes
maybeCaptureUnknownMessage(info => captured.push(info), logger, {
	key: { id: 'unknown' },
	message: { messageContextInfo: {} },
	raw: Buffer.from([1, 2, 3])
})

// an empty message is not captured
maybeCaptureUnknownMessage(info => captured.push(info), logger, { key: { id: 'empty' }, message: {}, raw: Buffer.alloc(0) })

// a throwing hook or a rejecting hook never affects message processing
maybeCaptureUnknownMessage(() => {
	throw new Error('sync boom')
}, logger, { key: { id: 'throws' }, message: { messageContextInfo: {} }, raw: Buffer.alloc(0) })
maybeCaptureUnknownMessage(info => {
	captured.push(info)
	return Promise.reject(new Error('async boom'))
}, logger, {
	key: { id: 'rejects' },
	message: { messageContextInfo: {} },
	raw: Buffer.alloc(0)
})
await delay(10)

const ids = captured.map(c => c.key.id)
console.log('captured:', ids.join(','), '| raw of first:', captured[0]?.raw)
if (ids.join(',') !== 'unknown,rejects') {
	throw new Error('unexpected captured ids: ' + ids.join(','))
}
console.log('unknown capture checks passed')
