import { getEncMediaType } from '../lib/Utils/messages.js'

const check = (name, actual, expected) =>
	console.log((actual === expected ? 'PASS ' : 'FAIL ') + name + ' -> ' + actual)

check('plain image', getEncMediaType({ imageMessage: {} }), 'image')
check('view once image', getEncMediaType({ viewOnceMessage: { message: { imageMessage: {} } } }), 'image')
check('ephemeral document with caption', getEncMediaType({ ephemeralMessage: { message: { documentWithCaptionMessage: { message: { documentMessage: {} } } } } }), 'document')
check('ptt inside spoiler', getEncMediaType({ spoilerMessage: { message: { audioMessage: { ptt: true } } } }), 'ptt')
check('gif video', getEncMediaType({ videoMessage: { gifPlayback: true } }), 'gif')
check('live location', getEncMediaType({ locationMessage: { isLive: true } }), 'livelocation')
check('sound sticker', getEncMediaType({ audioStickerMessage: {} }), 'sticker')
check('sticker pack', getEncMediaType({ stickerPackMessage: {} }), 'sticker_pack')
check('group history bundle', getEncMediaType({ messageHistoryBundle: {} }), 'group_history')
check('interactive response', getEncMediaType({ interactiveResponseMessage: {} }), 'native_flow_response')
check('question container', getEncMediaType({ questionMessage: { message: { imageMessage: {} } } }), 'image')
check('nothing', getEncMediaType({ conversation: 'hi' }), undefined)
check('null', getEncMediaType(null), undefined)

// a maliciously deep wrapper must stop at the depth limit instead of recursing forever
let deep = { imageMessage: {} }
for (let i = 0; i < 50; i++) deep = { viewOnceMessage: { message: deep } }
check('deep wrapper is bounded', getEncMediaType(deep), undefined)
