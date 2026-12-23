import { spawn } from 'node:child_process';
import * as Crypto from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, createWriteStream, promises as fs, WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { finished } from 'node:stream/promises';
import { URL } from 'node:url';
import { proto } from '../../WAProto/index.js';
import { HttpError, detectMediaInfo, getAudioWaveform, getFile } from '../Addon/index.js';
import { DEFAULT_ORIGIN, MEDIA_HKDF_INFO_OVERRIDES, MEDIA_HKDF_KEY_MAPPING, MEDIA_PATH_MAP, NEWSLETTER_MEDIA_PATH_MAP } from '../Defaults/index.js';
import { getBinaryNodeChild, getBinaryNodeChildBuffer, jidNormalizedUser } from '../WABinary/index.js';
import { readAudioDuration, readAudioMimetype } from './audio-duration.js';
import { aesDecryptGCM, aesEncryptGCM, hkdf } from './crypto.js';
import { generateMessageIDV2 } from './generics.js';
import { headersForRedirect, toHeaderRecord } from './headers.js';
import { assertUsableAgent, httpFetch, isFetchDispatcher, REDIRECT_STATUSES, requestWithAgent, requestWithDispatcher } from './http-request.js';
import { bufferSource, fileSource } from './mp4-boxes.js';
let imageProcessingLibrary;
export const getImageProcessingLibrary = async () => {
    if (imageProcessingLibrary) {
        return imageProcessingLibrary;
    }
    //@ts-ignore
    const [sharp, image, jimp] = await Promise.all([
        import('sharp').catch(() => { }),
        import('@napi-rs/image').catch(() => { }),
        import('jimp').catch(() => { })
    ]);
    if (sharp) {
        imageProcessingLibrary = { sharp };
    }
    else if (image) {
        imageProcessingLibrary = { image };
    }
    else if (jimp) {
        imageProcessingLibrary = { jimp };
    }
    else {
        throw new HttpError('No image processing library available');
    }
    return imageProcessingLibrary;
};
export const hkdfInfoKey = (type) => {
    const override = MEDIA_HKDF_INFO_OVERRIDES[type];
    if (override) {
        return override;
    }
    const hkdfInfo = MEDIA_HKDF_KEY_MAPPING[type];
    return `WhatsApp ${hkdfInfo} Keys`;
};
export const getRawMediaUploadData = async (media, mediaType, logger) => {
    const { stream } = await getStream(media);
    logger?.debug('got stream for raw upload');
    const hasher = Crypto.createHash('sha256');
    const filePath = join(tmpdir(), mediaType + generateMessageIDV2());
    const fileWriteStream = createWriteStream(filePath);
    let fileLength = 0;
    try {
        for await (const data of stream) {
            fileLength += data.length;
            hasher.update(data);
            if (!fileWriteStream.write(data)) {
                await once(fileWriteStream, 'drain');
            }
        }
        fileWriteStream.end();
        await once(fileWriteStream, 'finish');
        stream.destroy();
        const fileSha256 = hasher.digest();
        logger?.debug('hashed data for raw upload');
        return {
            filePath: filePath,
            fileSha256,
            fileLength
        };
    }
    catch (error) {
        fileWriteStream.destroy();
        stream.destroy();
        try {
            await fs.unlink(filePath);
        }
        catch {
            //
        }
        throw error;
    }
};
/** generates all the keys required to encrypt/decrypt & sign a media message */
export async function getMediaKeys(buffer, mediaType) {
    if (!buffer) {
        throw new HttpError('Cannot derive from empty media key');
    }
    if (typeof buffer === 'string') {
        buffer = Buffer.from(buffer.replace('data:;base64,', ''), 'base64');
    }
    // expand using HKDF to 112 bytes, also pass in the relevant app info
    const expandedMediaKey = hkdf(buffer, 112, { info: hkdfInfoKey(mediaType) });
    return {
        iv: expandedMediaKey.slice(0, 16),
        cipherKey: expandedMediaKey.slice(16, 48),
        macKey: expandedMediaKey.slice(48, 80)
    };
}
/** Extracts video thumb using FFMPEG */
export const extractVideoThumb = async (path, time, size) => {
    const ffmpeg = spawn('ffmpeg', [
        '-loglevel', 'error',
        '-ss', String(time),
        '-i', path,
        '-an', '-sn', '-dn',
        '-map_metadata', '-1',
        '-vf', `scale=${size.width}:-1`,
        '-frames:v', '1',
        '-c:v', 'mjpeg',
        '-f', 'image2pipe',
        'pipe:1'
    ], {
        stdio: ['ignore', 'pipe', 'pipe']
    });
    let buffer = Buffer.alloc(0);
    const stderrChunks = [];
    ffmpeg.stdout.on('data', (chunk) => {
        buffer = Buffer.concat([buffer, chunk]);
    });
    ffmpeg.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    const [code] = await once(ffmpeg, 'close');
    if (code !== 0) {
        throw new HttpError(`FFmpeg failed (code ${code}):\n` +
            Buffer.concat(stderrChunks).toString('utf8'));
    }
    return buffer;
};
export const extractImageThumb = async (bufferOrFilePath, width = 32) => {
    // TODO: Move entirely to sharp, removing jimp as it supports readable streams
    // This will have positive speed and performance impacts as well as minimizing RAM usage.
    if (bufferOrFilePath instanceof Readable) {
        bufferOrFilePath = await toBuffer(bufferOrFilePath);
    }
    const lib = await getImageProcessingLibrary();
    if ('sharp' in lib && lib.sharp?.default) {
        const img = lib.sharp.default(bufferOrFilePath);
        const dimensions = await img.metadata();
        const buffer = await img.resize(width).jpeg({ quality: 50 }).toBuffer();
        return {
            buffer,
            original: {
                width: dimensions.width,
                height: dimensions.height
            }
        };
    }
    else if ('image' in lib && lib.image?.Transformer) {
        if (!Buffer.isBuffer(bufferOrFilePath)) {
            bufferOrFilePath = await fs.readFile(bufferOrFilePath);
        }
        const img = new lib.image.Transformer(bufferOrFilePath);
        const dimensions = await img.metadata();
        const buffer = await img.resize(width, undefined, 0).jpeg(50);
        return {
            buffer,
            original: {
                width: dimensions.width,
                height: dimensions.height
            }
        };
    }
    else if ('jimp' in lib && lib.jimp?.Jimp) {
        const jimp = await lib.jimp.Jimp.read(bufferOrFilePath);
        const dimensions = {
            width: jimp.width,
            height: jimp.height
        };
        const buffer = await jimp
            .resize({ w: width, mode: lib.jimp.ResizeStrategy.BILINEAR })
            .getBuffer('image/jpeg', { quality: 50 });
        return {
            buffer,
            original: dimensions
        };
    }
    else {
        throw new HttpError('No image processing library available');
    }
};
export const encodeBase64EncodedStringForUpload = (b64) => encodeURIComponent(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/\=+$/, ''));
export const generateProfilePicture = async (mediaUpload, dimensions) => {
    let buffer;
    const { width: w = 720, height: h = 720 } = dimensions || {};
    if (Buffer.isBuffer(mediaUpload)) {
        buffer = mediaUpload;
    }
    else {
        // Use getStream to handle all WAMediaUpload types (Buffer, Stream, URL)
        const { stream } = await getStream(mediaUpload);
        // Convert the resulting stream to a buffer
        buffer = await toBuffer(stream);
    }
    const lib = await getImageProcessingLibrary();
    let img;
    if ('sharp' in lib && lib.sharp?.default) {
        img = lib.sharp
            .default(buffer)
            .resize(w, h)
            .jpeg({
            quality: 80
        })
            .toBuffer();
    }
    else if ('image' in lib && lib.image?.Transformer) {
        img = new lib.image
            .Transformer(buffer)
            .resize(w, h, 0)
            .jpeg(80);
    }
    else if ('jimp' in lib && lib.jimp?.Jimp) {
        const jimp = await lib.jimp.Jimp.read(buffer);
        const min = Math.min(jimp.width, jimp.height);
        const cropped = jimp.crop({ x: 0, y: 0, w: min, h: min });
        img = cropped.resize({ w, h, mode: lib.jimp.ResizeStrategy.BILINEAR }).getBuffer('image/jpeg', { quality: 80 });
    }
    else {
        throw new HttpError('No image processing library available');
    }
    return {
        img: await img
    };
};
/** gets the SHA256 of the given media message */
export const mediaMessageSHA256B64 = (message) => {
    const media = Object.values(message)[0];
    return media?.fileSha256 && Buffer.from(media.fileSha256).toString('base64');
};
/** reads the duration from the container & frame headers, without decoding; undefined if it can't */
const readHeaderAudioDuration = async (file, logger) => {
    try {
        if (Buffer.isBuffer(file)) {
            return await readAudioDuration(bufferSource(file));
        }
        if (typeof file === 'string') {
            const handle = await fs.open(file, 'r');
            try {
                return await readAudioDuration(await fileSource(handle));
            }
            finally {
                await handle.close();
            }
        }
    }
    catch (error) {
        logger?.debug('Failed to read audio duration from headers: ' + error);
    }
    return undefined;
};
/**
 * Reads the duration in seconds of an Ogg (Opus, Vorbis, FLAC), MP4/M4A, MP3, AAC (ADTS), WAV, AMR or FLAC file
 * from its headers, without decoding it. Returns undefined for other formats & files whose duration can't be read.
 */
export async function getAudioDuration(buffer) {
    return readHeaderAudioDuration(buffer);
}
/** the mimetype of an audio file from its headers, or undefined if it isn't one WhatsApp takes as audio */
export const getAudioMimetype = async (filePath) => {
    const file = await fs.open(filePath, 'r');
    try {
        return await readAudioMimetype(await fileSource(file));
    }
    finally {
        await file.close();
    }
};
export async function getAudioData(buffer, logger, { waveform = true } = {}) {
    // the headers give the duration without decoding; ffmpeg is only needed for the waveform
    // (voice notes) or when the container isn't recognised
    const headerDuration = await readHeaderAudioDuration(buffer, logger);
    if (headerDuration !== undefined && !waveform) {
        return { durationSeconds: headerDuration };
    }
    try {
        const filePath = await getFile(buffer);
        const result = await getAudioWaveform(filePath);
        await fs.unlink(filePath);
        return { ...result, durationSeconds: headerDuration ?? result.durationSeconds };
    }
    catch (e) {
        logger?.debug('Failed to get audio data: ' + e);
        return headerDuration !== undefined ? { durationSeconds: headerDuration } : undefined;
    }
}
export const toReadable = (buffer) => {
    const readable = new Readable({ read: () => { } });
    readable.push(buffer);
    readable.push(null);
    return readable;
};
export const toBuffer = async (stream) => {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    stream.destroy();
    return Buffer.concat(chunks);
};
export const getStream = async (item, opts) => {
    if (Buffer.isBuffer(item)) {
        return { stream: toReadable(item), type: 'buffer' };
    }
    if ('stream' in item) {
        return { stream: item.stream, type: 'readable' };
    }
    const urlStr = item.url.toString();
    if (urlStr.startsWith('data:')) {
        const buffer = Buffer.from(urlStr.split(',')[1], 'base64');
        return { stream: toReadable(buffer), type: 'buffer' };
    }
    if (urlStr.startsWith('http://') || urlStr.startsWith('https://')) {
        return { stream: await getHttpStream(item.url, opts), type: 'remote' };
    }
    return { stream: createReadStream(item.url), type: 'file' };
};
/** generates a thumbnail for a given media, if required */
export async function generateThumbnail(file, mediaType, options) {
    let thumbnail;
    let originalImageDimensions;
    if (mediaType === 'image') {
        const { buffer, original } = await extractImageThumb(file);
        thumbnail = buffer.toString('base64');
        if (original.width && original.height) {
            originalImageDimensions = {
                width: original.width,
                height: original.height
            };
        }
    }
    else if (mediaType === 'video') {
        try {
            const buff = await extractVideoThumb(file, '00:00:00', { width: 32, height: 32 });
            thumbnail = buff.toString('base64');
        }
        catch (err) {
            options.logger?.debug('could not generate video thumb: ' + err);
        }
    }
    return {
        thumbnail,
        originalImageDimensions
    };
}
const MAX_MEDIA_REDIRECTS = 5;
const MAX_DEFAULT_REDIRECTS = 20;
const getHttpStreamWithNodeHttp = async (url, options) => {
    const { agent, isAllowedRedirect } = options;
    let current = new URL(url.toString());
    const maxRedirects = isAllowedRedirect ? MAX_MEDIA_REDIRECTS : MAX_DEFAULT_REDIRECTS;
    for (let redirects = 0; ; redirects++) {
        if (current.protocol !== 'https:' && current.protocol !== 'http:') {
            throw new HttpError(`Unsupported protocol in ${current.protocol}`, { statusCode: 400, data: { url } });
        }
        const requestHeaders = toHeaderRecord(headersForRedirect(options.headers, url, current));
        const res = await requestWithAgent(current, agent, {
            method: 'GET',
            headers: requestHeaders,
            signal: options.signal ?? undefined
        });
        const status = res.statusCode ?? 0;
        const locationHeader = res.headers.location;
        const location = Array.isArray(locationHeader) ? locationHeader[0] : locationHeader;
        // only fetch's redirect statuses; a 304 with a Location is not a redirect
        if (REDIRECT_STATUSES.has(status) && location) {
            res.resume();
            const next = new URL(location, current);
            if (redirects >= maxRedirects || (isAllowedRedirect && !isAllowedRedirect(next))) {
                throw new HttpError(isAllowedRedirect ? 'Media redirect is not allowed' : `Too many redirects fetching ${url}`, {
                    statusCode: 400,
                    data: { url: next.host }
                });
            }
            current = next;
            continue;
        }
        if (status < 200 || status >= 300) {
            res.resume();
            // HttpError only accepts error status codes (400+); report other non-2xx statuses (e.g. 304) as 502
            throw new HttpError(`Failed to fetch stream from ${url}`, {
                statusCode: status >= 400 ? status : 502,
                data: { url, status }
            });
        }
        return res;
    }
};
export const getHttpStream = async (url, options = {}) => {
    const { isAllowedRedirect, agent } = options;
    if (agent && !isFetchDispatcher(agent)) {
        return getHttpStreamWithNodeHttp(url, { ...options, agent });
    }
    const dispatcher = options.dispatcher ?? (isFetchDispatcher(agent) ? agent : undefined);
    let current = new URL(url.toString());
    let response;
    for (let redirects = 0; ; redirects++) {
        const headers = headersForRedirect(options.headers, url, current);
        response = await httpFetch(current, {
            dispatcher,
            method: 'GET',
            headers,
            signal: options.signal,
            redirect: isAllowedRedirect ? 'manual' : 'follow'
        });
        const location = response.headers.get('location');
        // only fetch's redirect statuses; a 304 with a Location is not a redirect
        if (!isAllowedRedirect || !REDIRECT_STATUSES.has(response.status) || !location) {
            break;
        }
        await response.body?.cancel();
        const next = new URL(location, current);
        if (redirects >= MAX_MEDIA_REDIRECTS || !isAllowedRedirect(next)) {
            throw new HttpError('Media redirect is not allowed', { statusCode: 400, data: { url: next.host } });
        }
        current = next;
    }
    if (!response.ok) {
        throw new HttpError(`Failed to fetch stream from ${url}`, { statusCode: response.status, data: { url } });
    }
    return response.body instanceof Readable ? response.body : Readable.fromWeb(response.body);
};
export const encryptedStream = async (media, mediaType, { logger, saveOriginalFileIfRequired, mediaKey: givenMediaKey, opts } = {}) => {
    const { stream, type } = await getStream(media, opts);
    logger?.debug('fetched media stream');
    const mediaKey = givenMediaKey ?? Crypto.randomBytes(32);
    const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, mediaType);
    const encFilePath = join(tmpdir(), mediaType + generateMessageIDV2() + '-enc');
    const encFileWriteStream = createWriteStream(encFilePath);
    let originalFileStream;
    let originalFilePath;
    if (saveOriginalFileIfRequired) {
        originalFilePath = join(tmpdir(), mediaType + generateMessageIDV2() + '-original');
        // unencrypted, so only this user may read it
        originalFileStream = createWriteStream(originalFilePath, { mode: 0o600 });
    }
    const files = [encFileWriteStream, ...(originalFileStream ? [originalFileStream] : [])];
    // a write can fail while we wait for the next chunk, and the source may not give one for a long time
    const fileFailed = new Promise((_, reject) => files.forEach(file => file.on('error', reject)));
    fileFailed.catch(() => { });
    const writeTo = async (file, data) => {
        if (file.errored) {
            throw file.errored;
        }
        // Handle backpressure: if write returns false, wait for drain
        if (!file.write(data)) {
            await once(file, 'drain');
        }
    };
    let fileLength = 0;
    const aes = Crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
    const hmac = Crypto.createHmac('sha256', macKey).update(iv);
    const sha256Plain = Crypto.createHash('sha256');
    const sha256Enc = Crypto.createHash('sha256');
    // Receivers verify each 64 KiB slice of iv + ciphertext + mac against
    // the sidecar, which lets them play video and audio before the whole
    // file has downloaded. Each entry covers its slice plus the 16 bytes
    // that follow it, matching WhatsApp Web.
    const sidecarHashes = [];
    let sidecarPending = Buffer.alloc(0);
    let sidecarOffset = 0;
    const feedSidecar = (buff) => {
        if (mediaType !== 'video' && mediaType !== 'audio') {
            return;
        }
        // Advance an offset over the buffered bytes instead of copying the
        // remainder after every slice: a Buffer input arrives as one chunk,
        // so copying per slice would be quadratic in the file size. Only the
        // sub-slice remainder is copied, when the next chunk is appended.
        const remainder = sidecarPending.subarray(sidecarOffset);
        if (remainder.length) {
            sidecarPending = Buffer.concat([remainder, buff]);
        }
        else if (Buffer.isBuffer(buff)) {
            sidecarPending = buff;
        }
        else {
            sidecarPending = Buffer.from(buff);
        }
        sidecarOffset = 0;
        while (sidecarPending.length - sidecarOffset >= 65536 + 16) {
            sidecarHashes.push(Crypto.createHmac('sha256', macKey)
                .update(sidecarPending.subarray(sidecarOffset, sidecarOffset + 65536 + 16))
                .digest()
                .subarray(0, 10));
            sidecarOffset += 65536;
        }
    };
    feedSidecar(iv);
    const onChunk = async (buff) => {
        sha256Enc.update(buff);
        hmac.update(buff);
        feedSidecar(buff);
        await writeTo(encFileWriteStream, buff);
    };
    const encryptChunks = async () => {
        for await (const data of stream) {
            fileLength += data.length;
            if (type === 'remote' &&
                opts?.maxContentLength &&
                fileLength > opts.maxContentLength) {
                throw new HttpError(`content length exceeded when encrypting "${type}"`, {
                    data: { media, type }
                });
            }
            if (originalFileStream) {
                await writeTo(originalFileStream, data);
            }
            sha256Plain.update(data);
            await onChunk(aes.update(data));
        }
    };
    try {
        await Promise.race([encryptChunks(), fileFailed]);
        await onChunk(aes.final());
        const mac = hmac.digest().slice(0, 10);
        sha256Enc.update(mac);
        feedSidecar(mac);
        const sidecarRemainder = sidecarPending.subarray(sidecarOffset);
        if (sidecarRemainder.length > 16) {
            sidecarHashes.push(Crypto.createHmac('sha256', macKey).update(sidecarRemainder).digest().subarray(0, 10));
        }
        const streamingSidecar = sidecarHashes.length ? Buffer.concat(sidecarHashes) : undefined;
        const fileSha256 = sha256Plain.digest();
        const fileEncSha256 = sha256Enc.digest();
        encFileWriteStream.write(mac);
        files.forEach(file => file.end());
        stream.destroy();
        // Wait for write streams to fully flush to disk
        // This helps reduce memory pressure by allowing OS to release buffers
        await Promise.all(files.map(file => finished(file)));
        logger?.debug('encrypted data successfully');
        return {
            mediaKey,
            originalFilePath,
            encFilePath,
            mac,
            fileEncSha256,
            fileSha256,
            fileLength,
            streamingSidecar
        };
    }
    catch (error) {
        // destroy all streams with error
        files.forEach(file => file.destroy());
        aes.destroy();
        hmac.destroy();
        sha256Plain.destroy();
        sha256Enc.destroy();
        stream.destroy();
        // a file that is still being opened would appear again after its removal
        await Promise.all(files.map(file => file.closed || once(file, 'close').catch(() => { })));
        // each on its own, so a failure doesn't leave the other file behind
        await Promise.all([encFilePath, originalFilePath].map(path => path && fs.unlink(path).catch(err => logger?.error({ err }, 'failed deleting tmp files'))));
        throw error;
    }
};
export const DEF_MEDIA_HOST = 'mmg.whatsapp.net';
const AES_CHUNK_SIZE = 16;
const toSmallestChunkSize = (num) => {
    return Math.floor(num / AES_CHUNK_SIZE) * AES_CHUNK_SIZE;
};
export const getUrlFromDirectPath = (directPath, host = DEF_MEDIA_HOST) => `https://${host}${directPath}`;
// Some media messages (stickers, voice notes, images) carry a `url` on `a.whatsapp.net`,
// which doesn't resolve. Their `directPath` is valid, so it must go to the default host.
const PLACEHOLDER_MEDIA_HOST = 'a.whatsapp.net';
const extractHost = (url) => {
    if (!url)
        return undefined;
    try {
        const host = new URL(url).host;
        return host === PLACEHOLDER_MEDIA_HOST ? undefined : host;
    }
    catch {
        return undefined;
    }
};
export const downloadContentFromMessage = async ({ mediaKey, directPath, url }, type, opts = {}) => {
    // Fallback host: explicit opt > host parsed from `url` > DEF_MEDIA_HOST.
    // Lets us honor a non-default host carried by the proto without forcing callers to thread it through.
    const fallbackHost = opts.host ?? extractHost(url);
    const downloadUrl = directPath ? getUrlFromDirectPath(directPath, fallbackHost) : url;
    if (!downloadUrl) {
        throw new HttpError('No valid media URL or directPath present in message', { statusCode: 400 });
    }
    const keys = await getMediaKeys(mediaKey, type);
    return downloadEncryptedContent(downloadUrl, keys, opts);
};
/**
 * Decrypts and downloads an AES256-CBC encrypted file given the keys.
 * Assumes the SHA256 of the plaintext is appended to the end of the ciphertext
 * */
export const downloadEncryptedContent = async (downloadUrl, { cipherKey, iv }, { startByte, endByte, options, agent } = {}) => {
    let bytesFetched = 0;
    let startChunk = 0;
    let firstBlockIsIV = false;
    // if a start byte is specified -- then we need to fetch the previous chunk as that will form the IV
    if (startByte) {
        const chunk = toSmallestChunkSize(startByte || 0);
        if (chunk) {
            startChunk = chunk - AES_CHUNK_SIZE;
            bytesFetched = chunk;
            firstBlockIsIV = true;
        }
    }
    const endChunk = endByte ? toSmallestChunkSize(endByte || 0) + AES_CHUNK_SIZE : undefined;
    const headers = new Headers(options?.headers);
    headers.set('Origin', DEFAULT_ORIGIN);
    if (startChunk || endChunk) {
        headers.set('Range', `bytes=${startChunk}-${endChunk ?? ''}`);
    }
    // download the message
    const fetched = await getHttpStream(downloadUrl, {
        ...(options || {}),
        ...(agent ? { agent } : {}),
        headers
    });
    let remainingBytes = Buffer.from([]);
    let aes;
    const pushBytes = (bytes, push) => {
        if (startByte || endByte) {
            const start = bytesFetched >= startByte ? undefined : Math.max(startByte - bytesFetched, 0);
            // without an end byte the rest of the file is wanted, so never slice to NaN
            const end = !endByte || bytesFetched + bytes.length < endByte ? undefined : Math.max(endByte - bytesFetched, 0);
            push(bytes.slice(start, end));
            bytesFetched += bytes.length;
        }
        else {
            push(bytes);
        }
    };
    const output = new Transform({
        transform(chunk, _, callback) {
            let data = remainingBytes.length ? Buffer.concat([remainingBytes, chunk]) : chunk;
            const decryptLength = toSmallestChunkSize(data.length);
            remainingBytes = data.slice(decryptLength);
            data = data.slice(0, decryptLength);
            if (!aes) {
                if (firstBlockIsIV && data.length < AES_CHUNK_SIZE) {
                    // the IV block has not fully arrived; its bytes wait in remainingBytes
                    callback();
                    return;
                }
                let ivValue = iv;
                if (firstBlockIsIV) {
                    ivValue = data.slice(0, AES_CHUNK_SIZE);
                    data = data.slice(AES_CHUNK_SIZE);
                }
                aes = Crypto.createDecipheriv('aes-256-cbc', cipherKey, ivValue);
                // if an end byte that is not EOF is specified
                // stop auto padding (PKCS7) -- otherwise throws an error for decryption
                if (endByte) {
                    aes.setAutoPadding(false);
                }
            }
            try {
                pushBytes(aes.update(data), b => this.push(b));
                callback();
            }
            catch (error) {
                callback(error);
            }
        },
        final(callback) {
            try {
                pushBytes(aes.final(), b => this.push(b));
                callback();
            }
            catch (error) {
                callback(error);
            }
        }
    });
    return fetched.pipe(output, { end: true });
};
export function extensionForMediaMessage(message) {
    const getExtension = (mimetype) => mimetype.split(';')[0]?.split('/')[1];
    const type = Object.keys(message)[0];
    let extension;
    if (type === 'locationMessage' || type === 'liveLocationMessage' || type === 'productMessage') {
        extension = '.jpeg';
    }
    else {
        const messageContent = message[type];
        extension = getExtension(messageContent.mimetype);
    }
    return extension;
}
/** Node and Bun, whose node:https streams a request body with a Content-Length and an idle timeout */
const hasNodeHttpClient = () => typeof process !== 'undefined' && !!process.versions?.node && typeof globalThis.Deno === 'undefined';
export const uploadWithNodeHttp = async ({ url, filePath, headers, timeoutMs, agent }, redirectCount = 0) => {
    if (redirectCount > 5) {
        throw new Error('Too many redirects');
    }
    const parsedUrl = new URL(url);
    const httpModule = parsedUrl.protocol === 'https:' ? await import('https') : await import('http');
    // Get file size for Content-Length header (required for Node.js streaming)
    const fileStats = await fs.stat(filePath);
    const fileSize = fileStats.size;
    return new Promise((resolve, reject) => {
        const req = httpModule.request({
            hostname: parsedUrl.hostname,
            port: parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80),
            path: parsedUrl.pathname + parsedUrl.search,
            method: 'POST',
            headers: {
                ...headers,
                'Content-Length': fileSize
            },
            agent,
            timeout: timeoutMs
        }, res => {
            // Handle redirects (3xx)
            if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume(); // Consume response to free resources
                const newUrl = new URL(res.headers.location, url).toString();
                resolve(uploadWithNodeHttp({
                    url: newUrl,
                    filePath,
                    headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
                    timeoutMs,
                    agent
                }, redirectCount + 1));
                return;
            }
            let body = '';
            res.on('data', chunk => (body += chunk));
            res.on('end', () => {
                try {
                    resolve(JSON.parse(body));
                }
                catch {
                    resolve(undefined);
                }
            });
        });
        req.on('error', reject);
        req.on('timeout', () => {
            req.destroy();
            reject(new Error('Upload timeout'));
        });
        const stream = createReadStream(filePath);
        stream.pipe(req);
        stream.on('error', err => {
            req.destroy();
            reject(err);
        });
    });
};
const DEFAULT_UPLOAD_IDLE_TIMEOUT_MS = 60_000;
/** Upload through an undici dispatcher, for example a ProxyAgent, which node:https cannot use */
const uploadWithDispatcher = async ({ url, filePath, headers, timeoutMs = DEFAULT_UPLOAD_IDLE_TIMEOUT_MS, agent }, redirectCount = 0) => {
    if (redirectCount > 5) {
        throw new Error('Too many redirects');
    }
    const { size } = await fs.stat(filePath);
    const body = createReadStream(filePath);
    try {
        const response = await requestWithDispatcher(new URL(url), agent, {
            method: 'POST',
            headers: { ...headers, 'Content-Length': size.toString() },
            body,
            idleTimeoutMs: timeoutMs
        });
        const { location } = response.headers;
        if (response.status >= 300 && response.status < 400 && typeof location === 'string') {
            response.body.resume();
            const newUrl = new URL(location, url).toString();
            return await uploadWithDispatcher({
                url: newUrl,
                filePath,
                headers: toHeaderRecord(headersForRedirect(headers, url, newUrl)),
                timeoutMs,
                agent
            }, redirectCount + 1);
        }
        const text = (await toBuffer(response.body)).toString();
        try {
            return JSON.parse(text);
        }
        catch {
            return undefined;
        }
    }
    finally {
        body.destroy();
    }
};
const uploadWithFetch = async ({ url, filePath, headers, timeoutMs }) => {
    const response = await fetch(url, {
        method: 'POST',
        body: Readable.toWeb(createReadStream(filePath)),
        headers,
        duplex: 'half',
        signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined
    });
    try {
        return (await response.json());
    }
    catch {
        return undefined;
    }
};
/**
 * Uploads media to WhatsApp servers.
 *
 * Node and Bun upload through node:https. Node's fetch buffers the entire request body in memory
 * (https://github.com/nodejs/undici/issues/4058), and Bun's sends a file stream without a
 * Content-Length and never gives up on a host that stops responding.
 *
 * An undici dispatcher passed as `fetchAgent` sends the upload itself, since node:https cannot use one
 * and Bun's fetch ignores it. Other runtimes use fetch unless there is a Node agent to honor.
 */
const uploadMedia = async (params, logger) => {
    if (isFetchDispatcher(params.agent)) {
        logger?.debug('Using the undici dispatcher for upload');
        return uploadWithDispatcher(params);
    }
    if (hasNodeHttpClient() || params.agent) {
        logger?.debug({ hasHttpsAgent: !!params.agent }, 'Using Node.js https module for upload');
        return uploadWithNodeHttp(params);
    }
    logger?.debug('Using web-standard Fetch API for upload');
    return uploadWithFetch(params);
};
const shouldIncludeServerTranscode = (mediaType) => !!(mediaType === 'video' ||
    mediaType === 'gif' ||
    mediaType === 'ptv');
// WA Web only asks the server to generate thumbnails for channel images and videos
// (WAWebMediaGatingUtils.isThumbnailGenerationOnServerEnabledForMediaType), not for gifs or PTVs.
const NEWSLETTER_SERVER_THUMB_MEDIA_TYPES = new Set(['image', 'video']);
export const getWAUploadToServer = ({ customUploadHosts, fetchAgent, logger, options }, refreshMediaConn) => {
    return async (filePath, { mediaType, fileEncSha256B64, timeoutMs, newsletter }) => {
        const agent = fetchAgent ?? options?.agent;
        assertUsableAgent(agent);
        // send a query JSON to obtain the url & auth token to upload our media
        let uploadInfo = await refreshMediaConn(false);
        let urls;
        const hosts = [...customUploadHosts, ...uploadInfo.hosts];
        fileEncSha256B64 = encodeBase64EncodedStringForUpload(fileEncSha256B64);
        // PPS cover uploads need a media_id or the business_profile IQ rejects the upload receipt as bad-request
        const mediaId = mediaType === 'biz-cover-photo' ? `&media_id=${Crypto.randomInt(0, 281474976710655)}` : '';
        // Prepare common headers
        const requestHeaders = new Headers(options?.headers);
        requestHeaders.set('Content-Type', 'application/octet-stream');
        requestHeaders.set('Origin', DEFAULT_ORIGIN);
        // set from the file by each uploader
        requestHeaders.delete('Content-Length');
        const headers = toHeaderRecord(requestHeaders);
        for (const { hostname } of hosts) {
            logger.debug(`uploading to "${hostname}"`);
            const auth = encodeURIComponent(uploadInfo.auth);
            // Lia@Changes 06-02-26 --- Switch media path map for newsletter uploads
            const mediaPathMap = newsletter ? NEWSLETTER_MEDIA_PATH_MAP : MEDIA_PATH_MAP;
            // Lia@Changes 20-03-26 --- Add server thumb for newsletter media
            let url = `https://${hostname}${mediaPathMap[mediaType]}/${fileEncSha256B64}?auth=${auth}&token=${fileEncSha256B64}${mediaId}`;
            if (newsletter) {
                if (NEWSLETTER_SERVER_THUMB_MEDIA_TYPES.has(mediaType)) {
                    url += '&server_thumb_gen=1';
                }
                if (shouldIncludeServerTranscode(mediaType)) {
                    url += '&server_transcode=1';
                }
            }
            let result;
            try {
                result = await uploadMedia({
                    url,
                    filePath,
                    headers,
                    timeoutMs,
                    agent
                }, logger);
                if (result?.url || result?.direct_path) {
                    urls = {
                        mediaUrl: result.url || result.direct_path,
                        directPath: result.direct_path,
                        meta_hmac: result.meta_hmac,
                        fbid: result.fbid,
                        ts: result.ts,
                        thumbnailDirectPath: result.thumbnail_info?.thumbnail_direct_path,
                        thumbnailSha256: result.thumbnail_info?.thumbnail_sha256
                    };
                    break;
                }
                else {
                    uploadInfo = await refreshMediaConn(true);
                    throw new Error(`upload failed, reason: ${JSON.stringify(result)}`);
                }
            }
            catch (error) {
                const isLast = hostname === hosts[uploadInfo.hosts.length - 1]?.hostname;
                logger.warn({ trace: error?.stack, uploadResult: result }, `Error in uploading to ${hostname} ${isLast ? '' : ', retrying...'}`);
            }
        }
        if (!urls) {
            throw new HttpError('Media upload failed on all hosts', { statusCode: 500 });
        }
        return urls;
    };
};
const getMediaRetryKey = (mediaKey) => {
    return hkdf(mediaKey, 32, { info: 'WhatsApp Media Retry Notification' });
};
/**
 * Generate a binary node that will request the phone to re-upload the media & return the newly uploaded URL
 */
export const encryptMediaRetryRequest = (key, mediaKey, meId) => {
    const recp = { stanzaId: key.id };
    const recpBuffer = proto.ServerErrorReceipt.encode(recp).finish();
    const iv = Crypto.randomBytes(12);
    const retryKey = getMediaRetryKey(mediaKey);
    const ciphertext = aesEncryptGCM(recpBuffer, retryKey, iv, Buffer.from(key.id));
    const req = {
        tag: 'receipt',
        attrs: {
            id: key.id,
            to: jidNormalizedUser(meId),
            type: 'server-error'
        },
        content: [
            // this encrypt node is actually pretty useless
            // the media is returned even without this node
            // keeping it here to maintain parity with WA Web
            {
                tag: 'encrypt',
                attrs: {},
                content: [
                    { tag: 'enc_p', attrs: {}, content: ciphertext },
                    { tag: 'enc_iv', attrs: {}, content: iv }
                ]
            },
            {
                tag: 'rmr',
                attrs: {
                    jid: key.remoteJid,
                    from_me: (!!key.fromMe).toString(),
                    // @ts-ignore
                    participant: key.participant || undefined
                }
            }
        ]
    };
    return req;
};
export const decodeMediaRetryNode = (node) => {
    const rmrNode = getBinaryNodeChild(node, 'rmr');
    const event = {
        key: {
            id: node.attrs.id,
            remoteJid: rmrNode.attrs.jid,
            fromMe: rmrNode.attrs.from_me === 'true',
            participant: rmrNode.attrs.participant
        }
    };
    const errorNode = getBinaryNodeChild(node, 'error');
    if (errorNode) {
        const errorCode = +errorNode.attrs.code;
        event.error = new HttpError(`Failed to re-upload media (${errorCode})`, {
            data: errorNode.attrs,
            statusCode: getStatusCodeForMediaRetry(errorCode)
        });
    }
    else {
        const encryptedInfoNode = getBinaryNodeChild(node, 'encrypt');
        const ciphertext = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_p');
        const iv = getBinaryNodeChildBuffer(encryptedInfoNode, 'enc_iv');
        if (ciphertext && iv) {
            event.media = { ciphertext, iv };
        }
        else {
            event.error = new HttpError('Failed to re-upload media (missing ciphertext)', { statusCode: 404 });
        }
    }
    return event;
};
export const decryptMediaRetryData = ({ ciphertext, iv }, mediaKey, msgId) => {
    const retryKey = getMediaRetryKey(mediaKey);
    const plaintext = aesDecryptGCM(ciphertext, retryKey, iv, Buffer.from(msgId));
    return proto.MediaRetryNotification.decode(plaintext);
};
export const getStatusCodeForMediaRetry = (code) => MEDIA_RETRY_STATUS_MAP[code];
const MEDIA_RETRY_STATUS_MAP = {
    [proto.MediaRetryNotification.ResultType.SUCCESS]: 200,
    [proto.MediaRetryNotification.ResultType.DECRYPTION_ERROR]: 412,
    [proto.MediaRetryNotification.ResultType.NOT_FOUND]: 404,
    [proto.MediaRetryNotification.ResultType.GENERAL_ERROR]: 418
};
