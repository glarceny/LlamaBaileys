import { AsyncLocalStorage } from 'node:async_hooks';
import { isHostedLidUser, isHostedPnUser, isJidNewsletter, isJidStatusBroadcast, jidDecode, jidEncode, jidNormalizedUser } from '../WABinary/index.js';
import { toNumber, unixTimestampSeconds } from './generics.js';
import { getMessageSecret, toMessageSecretBytes } from './message-addon.js';
import { getContentType, normalizeMessageContent } from './messages.js';
/**
 * Keeps the `messageSecret` of messages Baileys sends, receives and syncs in
 * the auth key store under the `message-secret` type, so addons to those
 * messages (poll votes, event responses, encrypted reactions and comments,
 * edits, bot replies) decrypt without the app's `getMessage`.
 *
 * Ported from Baileys 7.2.x (`src/Utils/message-secret-store.ts`), simplified:
 * no chat-delete/sync-action bookkeeping, but the same ids, expiry rules and
 * batched, retried key store writes.
 */
const WRITE_CHUNK_SIZE = 500;
const RECENT_SECRETS_SIZE = 1024;
const RETRY_MIN_MS = 1_000;
const RETRY_MAX_MS = 60_000;
/** WhatsApp Web deletes status messages, and with them their secrets, 24 hours after they were posted */
const STATUS_LIFETIME_S = 24 * 60 * 60;
/** Same normalisation as the addon resolver: no device or agent, hosted domains on their plain server */
const toPlainJid = (jid) => {
    const decoded = jidDecode(jid);
    if (!decoded)
        return '';
    if (isHostedLidUser(jid))
        return jidEncode(decoded.user, 'lid');
    if (isHostedPnUser(jid))
        return jidEncode(decoded.user, 's.whatsapp.net');
    return jidNormalizedUser(jid);
};
/** Escapes the id separator and every character a bundled or file-based key store may rewrite */
const escapeIdPart = (part) => part.replace(/[%_:/\\<>"|?*\u0000-\u001f]/g, c => `%${c.charCodeAt(0).toString(16).padStart(2, '0')}`);
/** Disappearing-message timer of a message in seconds, from its context info */
export const getEphemeralExpiration = (message) => {
    const content = normalizeMessageContent(message);
    const type = content ? getContentType(content) : undefined;
    const inner = type ? content[type] : undefined;
    return typeof inner === 'object' ? inner?.contextInfo?.expiration || undefined : undefined;
};
const getExpiry = (key, timestampS, ephemeralS) => {
    if (!timestampS)
        return undefined;
    if (key.remoteJid && isJidStatusBroadcast(key.remoteJid))
        return timestampS + STATUS_LIFETIME_S;
    return ephemeralS ? timestampS + ephemeralS : undefined;
};
/**
 * Key store id of the `message-secret` record for a message: chat, sender and
 * message id, joined with `_`. Chat and sender are user JIDs without device; for
 * messages we sent the sender is our own PN user.
 */
export const getMessageSecretKeyId = (key, meId) => {
    if (!key.id || !key.remoteJid)
        return undefined;
    const chat = toPlainJid(key.remoteJid);
    const senderJid = key.fromMe ? meId : key.participant || key.remoteJid;
    const sender = senderJid ? toPlainJid(senderJid) : '';
    if (!chat || !sender)
        return undefined;
    return [chat, sender, key.id].map(escapeIdPart).join('_');
};
export class MessageSecretStore {
    constructor(keys, getMeId, logger, lidMapping) {
        this.keys = keys;
        this.getMeId = getMeId;
        this.logger = logger;
        this.lidMapping = lidMapping;
        this.recent = new Map();
        this.pending = new Map();
        this.inFlight = new Map();
        this.flushScheduled = false;
        this.retryTimer = undefined;
        this.retryDelayMs = RETRY_MIN_MS;
        this.closed = false;
        /** runs key store writes in the context the store was created in, so a write never joins a caller's transaction */
        this.runDetached = AsyncLocalStorage.snapshot();
    }
    recentGet(id) {
        const value = this.recent.get(id);
        if (value) {
            this.recent.delete(id);
            this.recent.set(id, value);
        }
        return value;
    }
    recentSet(id, record) {
        this.recent.delete(id);
        this.recent.set(id, record);
        while (this.recent.size > RECENT_SECRETS_SIZE) {
            this.recent.delete(this.recent.keys().next().value);
        }
    }
    /** Store the secret of one message, if it carries one. Never throws */
    remember(key, message, timestampS, ephemeralS = getEphemeralExpiration(message)) {
        try {
            if (!key.remoteJid || isJidNewsletter(key.remoteJid))
                return;
            const secret = getMessageSecret(message);
            if (secret?.length !== 32)
                return;
            const id = getMessageSecretKeyId(key, this.getMeId());
            if (!id)
                return;
            const existing = this.recentGet(id) ?? this.pending.get(id) ?? this.inFlight.get(id);
            const sameSecret = !!existing && Buffer.from(existing.secret).equals(secret);
            const record = { secret: Buffer.from(secret) };
            // a later pass of the same message may add the send time or expiry the first one lacked
            const ts = timestampS || (sameSecret ? existing.timestampS : undefined);
            if (ts)
                record.timestampS = ts;
            const expiresAtS = getExpiry(key, ts, ephemeralS) || (sameSecret ? existing.expiresAtS : undefined);
            if (expiresAtS)
                record.expiresAtS = expiresAtS;
            // the same message often passes twice: once when sent and again as our own upsert
            if (sameSecret && existing.timestampS === record.timestampS && existing.expiresAtS === record.expiresAtS)
                return;
            this.recentSet(id, record);
            this.pending.set(id, record);
            this.scheduleFlush();
        }
        catch (err) {
            this.logger?.warn({ err, key }, 'failed to queue message secret');
        }
    }
    /** Store the secrets of received or synced messages. Never throws */
    rememberMessages(messages) {
        for (const msg of messages) {
            const ts = msg.messageTimestamp ? toNumber(msg.messageTimestamp) : undefined;
            this.remember(msg.key, msg.message, ts || undefined, msg.ephemeralDuration || getEphemeralExpiration(msg.message));
        }
    }
    /** The stored parent for a message key, from memory or the key store. Never throws */
    async get(key) {
        try {
            const id = getMessageSecretKeyId(key, this.getMeId());
            if (!id)
                return undefined;
            let record = this.recentGet(id) ?? this.pending.get(id) ?? this.inFlight.get(id);
            if (!record) {
                const stored = await this.runDetached(() => this.keys.get('message-secret', [id]));
                record = this.recentGet(id) ?? this.pending.get(id) ?? stored[id];
                if (record && record === stored[id])
                    this.recentSet(id, record);
            }
            if (!record)
                return undefined;
            if (record.expiresAtS && record.expiresAtS <= unixTimestampSeconds()) {
                this.drop([id]);
                return undefined;
            }
            const secret = toMessageSecretBytes(record.secret);
            return secret?.length === 32 ? { messageSecret: secret, timestampS: record.timestampS } : undefined;
        }
        catch (err) {
            this.logger?.warn({ err, key }, 'failed to read stored message secret');
            return undefined;
        }
    }
    /** Write queued secrets to the key store now. Never throws */
    flush() {
        return this.serial(async () => {
            if (!this.pending.size)
                return;
            const entries = [...this.pending];
            this.pending = new Map();
            for (const [id, record] of entries)
                this.inFlight.set(id, record);
            let failed = false;
            try {
                for (let i = 0; i < entries.length; i += WRITE_CHUNK_SIZE) {
                    const slice = entries.slice(i, i + WRITE_CHUNK_SIZE);
                    try {
                        await this.keys.set({ 'message-secret': Object.fromEntries(slice) });
                    }
                    catch (err) {
                        failed = true;
                        this.logger?.warn({ err, count: slice.length }, 'failed to store message secrets');
                        for (const [id, record] of slice) {
                            // a newer record wins over the failed older write
                            if (!this.pending.has(id))
                                this.pending.set(id, record);
                        }
                    }
                }
            }
            finally {
                this.inFlight.clear();
            }
            if (!failed) {
                this.retryDelayMs = RETRY_MIN_MS;
                if (!this.pending.size) {
                    clearTimeout(this.retryTimer);
                    this.retryTimer = undefined;
                }
            }
            if (this.pending.size)
                this.scheduleRetry();
            else if (!failed) {
                clearTimeout(this.retryTimer);
                this.retryTimer = undefined;
            }
        });
    }
    /** Delete stored secrets for these message keys. Never throws */
    forget(keys) {
        try {
            const ids = keys.map(key => getMessageSecretKeyId(key, this.getMeId())).filter((id) => !!id);
            this.drop(ids);
        }
        catch (err) {
            this.logger?.warn({ err }, 'failed to forget message secrets');
        }
    }
    drop(ids) {
        if (!ids.length)
            return;
        for (const id of ids) {
            this.recent.delete(id);
            this.pending.delete(id);
        }
        void this.serial(() => this.keys
            .set({ 'message-secret': Object.fromEntries(ids.map(id => [id, null])) })
            .catch(err => this.logger?.warn({ err, count: ids.length }, 'failed to delete message secrets')));
    }
    /** Stop retrying failed writes, e.g. when the socket ends */
    close() {
        this.closed = true;
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
    }
    serial(task) {
        this.writes = (this.writes ?? Promise.resolve()).then(() => this.runDetached(task)).catch(() => undefined);
        return this.writes;
    }
    scheduleFlush() {
        if (this.flushScheduled)
            return;
        this.flushScheduled = true;
        setImmediate(() => {
            this.flushScheduled = false;
            void this.flush();
        });
    }
    scheduleRetry() {
        if (this.retryTimer || this.closed)
            return;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.flush();
        }, this.retryDelayMs);
        this.retryDelayMs = Math.min(this.retryDelayMs * 2, RETRY_MAX_MS);
    }
}
