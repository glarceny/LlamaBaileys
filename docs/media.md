# Media

Media helpers are exported from `lib/Utils/messages-media.js` (and re-exported
from the package root).

## Uploading

Uploads happen automatically when you send media. The socket exposes
`waUploadToServer(filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter })`
and `refreshMediaConn(force)` if you need them directly.

- The media connection (`media_conn`) is cached and refreshed on demand; the
  upload host is per socket (`getMediaHost()`), defaulting to
  `mmg.whatsapp.net`.
- Uploads are tried against every host returned by the server (plus
  `customUploadHosts` from the config) and fail with a 500 `HttpError` when all
  hosts fail.
- Node and Bun upload through `node:https`; an undici dispatcher passed as
  `fetchAgent`/`agent` uploads through the dispatcher itself, and other runtimes
  use `fetch`.
- `options.headers` and `fetchAgent`/`agent` from the socket config are used for
  the request; credential headers are dropped when a redirect changes origin.

## Downloading

```js
import { downloadMediaMessage, downloadContentFromMessage } from 'llamabaileys'

// whole file as a Buffer ("stream" returns a readable stream instead)
const buffer = await downloadMediaMessage(msg, 'buffer', {}, {
  logger,
  reuploadRequest: sock.updateMediaMessage
})

// or from the media fields directly
const stream = await downloadContentFromMessage(
  { mediaKey, directPath, url },
  'image'
)
```

`downloadMediaMessage(message, type, options, ctx?)`:

- `type` is `'buffer'` or `'stream'`.
- `options` is forwarded to `downloadContentFromMessage`.
- `ctx` is optional; when a 404/410 HTTP error occurs and `ctx` is given, it
  calls `ctx.reuploadRequest(message)` and retries the download once.
- It accepts messages wrapped in ephemeral/view-once/etc. via
  `extractMessageContent`, and link-preview thumbnails
  (`thumbnailDirectPath` without `url`).
- A `stickerPackMessage` downloads the pack ZIP (`mediaType: 'sticker-pack'`),
  even though it only carries a `directPath`.

### Ranged downloads

```js
const first = await downloadMediaMessage(msg, 'buffer', { startByte: 0, endByte: 65535 })
const rest = await downloadMediaMessage(msg, 'buffer', { startByte: 65536 })
```

`downloadEncryptedContent` supports `startByte` / `endByte`. Because the file
is AES-256-CBC encrypted, it fetches the block before `startByte` to use it as
the IV. With `endByte` padding is disabled so the partial range decrypts; with
`startByte` only you get the rest of the file.

### Hosts and options

`downloadContentFromMessage({ mediaKey, directPath, url }, type, opts)` picks
the download host from `opts.host`, then from the `url` you passed (ignoring the
`a.whatsapp.net` placeholder), then `mmg.whatsapp.net`. Extra options (headers,
dispatcher, ...) are forwarded to the HTTP request as `opts.options`.

### Agents and redirects

Pass a Node `http`/`https` agent (for example `SocksProxyAgent` or
`HttpsProxyAgent`) as `agent` to route media downloads through a proxy:

```js
const stream = await downloadContentFromMessage(mediaFields, 'image', { agent })
// or, with the same option on the ranged downloader
const part = await downloadEncryptedContent(url, keys, { startByte: 0, endByte: 65535, agent })
```

With an agent the request goes through `node:http(s)` (native fetch only accepts
undici dispatchers). A `dispatcher` is still honoured on the fetch path.
Redirects keep `authorization`, `cookie` and `proxy-authorization` only while
they stay on the original origin, and are limited to 5 for media downloads
(20 otherwise). Header helpers are exported from `lib/Utils/headers.js` as
`toHeaderRecord` and `headersForRedirect`.

## Streaming sidecar

For audio and video, `encryptedStream` also returns `streamingSidecar`: the
per-64 KiB HMAC slices receivers check to play media while it downloads. It is
added to the message by `prepareWAMessageMedia`; a caller-supplied
`streamingSidecar` is dropped, since it would not match the new encryption.

```js
const { streamingSidecar, mediaKey } = await encryptedStream(buffer, 'audio')
// streamingSidecar is undefined for images, stickers and documents
```

`encryptedStream(media, type, { mediaKey })` reuses a given key instead of
generating one (used for a sticker-pack thumbnail that shares its pack's key),
and the original temp file is written with mode `0600`.

## Media retries

If a download fails because the media expired on the server, ask the phone to
re-upload it:

```js
sock.ev.on('messages.media-update', updates => {
  for (const { key, media, error } of updates) {
    // media: { directPath, url } after decryption, or error
  }
})

await sock.updateMediaMessage(msg) // sends the retry request and waits
```

`updateMediaMessage(message)`:

1. encrypts a media retry request with the message's media key,
2. waits for the corresponding `messages.media-update`,
3. decrypts the new media info and updates `directPath` / `url` on the message,
4. emits `messages.update` and returns the updated message.

`decryptMediaRetryData`, `encryptMediaRetryRequest`, `decodeMediaRetryNode` and
`getStatusCodeForMediaRetry` are exported for lower-level use.

## Thumbnails

`prepareWAMessageMedia` generates JPEG thumbnails for image and video sends
using the installed image library (`sharp`, `@napi-rs/image`, `jimp`) and, for
videos, `ffmpeg`. Exported helpers:

- `generateThumbnail(file, mediaType, options)`
- `extractImageThumb(bufferOrFilePath, width = 32)`
- `extractVideoThumb(path, time, size)`
- `generateProfilePicture(mediaUpload, dimensions)`

At least one of `sharp`, `@napi-rs/image` or `jimp` must be installed;
otherwise media preparation throws `No image processing library available`.

## Audio duration and waveform

```js
import { readAudioDuration, fileSource, bufferSource } from 'llamabaileys'

const duration = await readAudioDuration(bufferSource(buffer))
// or
const handle = await fs.open('voice.ogg', 'r')
const seconds = await readAudioDuration(await fileSource(handle))
```

`readAudioDuration(source)` parses the container and frame headers without
decoding audio: Ogg/Opus, WAV, AMR-NB/AMR-WB, MP4/M4A, FLAC, ADTS/AAC and MP3
(with stacked ID3v2 tags). Every read is bounded and malformed input returns
`undefined` rather than throwing. It returns seconds, or `undefined` for an
unknown format.

`getAudioMimetype(filePath)` returns the type WhatsApp accepts for the file
(`audio/ogg; codecs=opus`, `audio/wav`, `audio/amr`, `audio/mp4`, `audio/aac`,
`audio/mpeg`) or `undefined`:

```js
import { getAudioMimetype } from 'llamabaileys'

await getAudioMimetype('note.wav') // 'audio/wav'
await getAudioMimetype('song.m4a') // 'audio/mp4'
```

Sending audio computes `seconds` from the container headers and, for voice
notes (`ptt: true`), the waveform with ffmpeg unless you provide them. Audio
without a `mimetype` and without `ptt` gets the type read from the file.

## Video metadata

```js
import { getVideoMetadata } from 'llamabaileys'

const meta = await getVideoMetadata('./clip.mp4')
// { seconds?, width?, height? } or undefined
```

It reads the MP4/MOV `moov` box without loading the file into memory and
without ffmpeg. Duration is rounded up; display size honours the rotation
matrix (portrait videos recorded as landscape come back swapped). When you send
a video without `seconds`, `width` or `height`, these values are filled in
automatically. Caller-provided dimensions are kept together (both or neither).

## Channel (newsletter) media

Channel uploads use `NEWSLETTER_MEDIA_PATH_MAP` instead of the regular
`MEDIA_PATH_MAP` and upload raw (unencrypted) data with `getRawMediaUploadData`.
Only channel image and video uploads append `server_thumb_gen=1`, and video,
gif and PTV uploads append `server_transcode=1`. The server-generated thumbnail
(`thumbnail_info`) is kept on the message.

## Other helpers

```js
import { getMediaKeys, extensionForMediaMessage, getUrlFromDirectPath, hkdfInfoKey } from 'llamabaileys'

const { iv, cipherKey, macKey } = await getMediaKeys(mediaKey, 'image')
const ext = extensionForMediaMessage(message.message.imageMessage)
const url = getUrlFromDirectPath(directPath) // https://mmg.whatsapp.net<directPath>
```
