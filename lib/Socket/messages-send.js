import { randomBytes } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { proto } from '../../WAProto/index.js';
import { HttpError, createCache } from '../Addon/index.js';
import { BIZ_BOT_SUPPORT_PAYLOAD, DEFAULT_CACHE_TTLS, WA_DEFAULT_EPHEMERAL } from '../Defaults/index.js';
import { aggregateMessageKeysNotFromMe, associateMessage, assertMediaContent, assertMeId, bindWaitForEvent, decryptMediaRetryData, DEF_MEDIA_HOST, delay, encodeNewsletterMessage, encodeSignedDeviceIdentity, encodeWAMessage, encryptMediaRetryRequest, extractDeviceJids, generateMessageIDV2, generateParticipantHashV2, generateWAMessage, generateWAMessageFromContent, getStatusCodeForMediaRetry, getUrlFromDirectPath, getWAUploadToServer, hasValidAlbumMedia, isViewOnceMessage, MessageRetryManager, normalizeMessageContent, parseAndInjectE2ESessions, promiseTimeout, resolveMessageAssociation, shouldIncludeBizBinaryNode, unixTimestampSeconds, getEncMediaType, getMessageAssociationType, getNewsletterAssociationType, generateStatusMentionMessage, getStatusMentionMetaAttrs, MAX_STATUS_MENTIONS, messageAckKey, GROUP_HISTORY_MAX_DOWNLOAD_BYTES, GROUP_HISTORY_MAX_INFLATED_BYTES, GROUP_HISTORY_MAX_RECORDS, GROUP_HISTORY_MIMETYPE, GROUP_HISTORY_TIME_LIMIT_SECONDS, buildGroupHistoryReportingNode, buildPollAddOptionLists, compressGroupHistory, encodeGroupHistory, generateGroupHistoryReportingTokens, isExpiredDisappearingMessage, selectGroupHistoryMessages, selectOutOfWindowPinnedMessages, toGroupHistoryWebMessageInfo, editOutsideWindow, MESSAGE_EDIT_WINDOW_SECONDS, getAddonMetaAttrs, SECRET_ENC_TYPE } from '../Utils/index.js';
import { AssociationType, DisconnectReason } from '../Types/index.js';
import { getUrlInfo } from '../Utils/link-preview.js';
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex.js';
import { buildScheduledMessageMetaNode, encryptScheduledMessage, getUnschedulableReason, pendingScheduledMessageCacheKey, SCHEDULED_MESSAGE_LIMIT_NACK_CODE, SCHEDULED_MESSAGE_RETENTION_SECONDS, sentScheduledMessageCacheKey } from '../Utils/scheduled-messages.js';
import { mapYielding } from '../Utils/map-yielding.js';
import { getMessageReportingToken, shouldIncludeReportingToken } from '../Utils/reporting-utils.js';
import { getBizNodeForMessage, isLegacyInteractiveMessage, patchInteractiveMessageForDevice } from '../Utils/interactive-messages.js';
import { buildMergedTcTokenIndexWrite, isTcTokenExpired, resolveIssuanceJid, resolveTcTokenJid, shouldSendNewTcToken, storeTcTokensFromIqResult } from '../Utils/tc-token-utils.js';
import { areJidsSameUser, getBinaryNodeChild, getBinaryNodeChildren, getBizBinaryNode, isHostedLidUser, isHostedPnUser, isJidBot, isJidGroup, isJidMetaAI, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser, jidDecode, jidEncode, jidNormalizedUser, PSA_WID, S_WHATSAPP_NET } from '../WABinary/index.js';
import { USyncQuery, USyncUser } from '../WAUSync/index.js';
import { makeNewsletterSocket } from './newsletter.js';
/** a `scheduledTimestamp` option in unix seconds, or 0 when it is not a valid time */
const toScheduledSeconds = (value) => {
    const ms = value instanceof Date ? value.getTime() : typeof value === 'number' ? value * 1000 : NaN;
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
};
export const makeMessagesSocket = (config) => {
    const { logger, linkPreviewImageThumbnailWidth, generateHighQualityLinkPreview, options: httpRequestOptions, patchMessageBeforeSending, cachedGroupMetadata, enableRecentMessageCache, maxMsgRetryCount } = config;
    const sock = makeNewsletterSocket(config);
    const { ev, authState, messageMutex, signalRepository, upsertMessage, query, fetchPrivacySettings, sendNode, groupMetadata, groupToggleEphemeral, registerSocketEndHandler, messageSecretStore, waitForMessage, ws } = sock;
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
    /**
     * Set of tctoken storage JIDs with a fire-and-forget `issuePrivacyTokens` IQ in flight.
     * Prevents duplicate IQs from rapid back-to-back sends before `senderTimestamp` persists.
     * Entries are always removed in `.finally()`, so the set is bounded by concurrency.
     */
    const inFlightTcTokenIssuance = new Set();
    const userDevicesCache = config.userDevicesCache ||
        createCache({
            ttl: DEFAULT_CACHE_TTLS.USER_DEVICES // 5 minutes
        });
    /** scheduled messages waiting to be revealed or posted, and reveal keys that came before their message */
    const scheduledMessageCache = config.scheduledMessageCache ||
        createCache({
            ttl: SCHEDULED_MESSAGE_RETENTION_SECONDS // 30 days, WhatsApp's reveal key retention
        });
    /** Serializes writes to userDevicesCache across USync refresh and device-notification handling. */
    const devicesMutex = makeMutex();
    // Initialize message retry manager if enabled
    const messageRetryManager = enableRecentMessageCache ? new MessageRetryManager(logger, maxMsgRetryCount, config.recentMessageCache) : null;
    // Prevent race conditions in Signal session encryption by user
    const encryptionMutex = makeKeyedMutex();
    // Prevent race conditions in media connection refresh
    const mediaConnMutex = makeKeyedMutex();
    let mediaConn;
    /** Per-socket media host; updated whenever media_conn is fetched. Defaults to the public WhatsApp host. */
    let mediaHost = DEF_MEDIA_HOST;
    // media_conn notifications update the host in this layer; lower layers read it through the shared config
    config.getMediaHost = () => mediaHost;
    /**
     * Server acks for sent messages, kept until they arrive so an association child
     * can wait for its parent (WA Web only links a child to an acknowledged parent).
     * Keyed by destination jid + message id, like Baileys 7.2's pendingMessageAcks.
     */
    const pendingMessageAcks = new Map();
    const finishMessageAck = (key, entry, ack, error) => {
        if (entry.settled) {
            return;
        }
        entry.settled = true;
        if (entry.timer) {
            clearTimeout(entry.timer);
        }
        if (pendingMessageAcks.get(key) === entry) {
            pendingMessageAcks.delete(key);
        }
        if (error) {
            entry.reject(error);
        }
        else {
            entry.resolve(ack);
        }
    };
    const trackMessageAck = (jid, id) => {
        if (!id) {
            return;
        }
        const key = messageAckKey(jid, id);
        if (pendingMessageAcks.has(key)) {
            return;
        }
        let resolve;
        let reject;
        const ack = new Promise((res, rej) => {
            resolve = res;
            reject = rej;
        });
        ack.catch(() => { }); // a child may never wait on it
        const entry = { id, ack, resolve, reject, settled: false, waiters: 0, expired: false, timer: undefined };
        pendingMessageAcks.set(key, entry);
        if (config.defaultQueryTimeoutMs) {
            // retained twice as long as a query so a child can still join after the parent's send returned
            entry.timer = setTimeout(() => {
                if (entry.waiters) {
                    entry.expired = true;
                }
                else {
                    finishMessageAck(key, entry);
                }
            }, 2 * config.defaultQueryTimeoutMs);
            entry.timer.unref?.();
        }
    };
    const onAckFrame = frame => {
        const id = frame?.attrs?.id;
        if (!id) {
            return;
        }
        // channel mutation acks (edit 3/8) reuse the post ID and must not complete the post's ack
        if (frame.attrs.edit) {
            return;
        }
        for (const [key, entry] of pendingMessageAcks) {
            if (entry.id === id) {
                finishMessageAck(key, entry, frame);
            }
        }
    };
    const onAckConnectionEnd = () => {
        const error = new HttpError('Connection Closed', { statusCode: DisconnectReason.connectionClosed });
        for (const [key, entry] of [...pendingMessageAcks]) {
            finishMessageAck(key, entry, undefined, error);
        }
    };
    ws.on('frame', onAckFrame);
    ws.on('close', onAckConnectionEnd);
    ws.on('error', onAckConnectionEnd);
    /** Wait for a parent's server ack; an error ack or a timeout rejects like Baileys 7.2. */
    const waitForParentAck = async (jid, id) => {
        const key = messageAckKey(jid, id);
        const entry = pendingMessageAcks.get(key);
        if (!entry || entry.settled) {
            return;
        }
        entry.waiters++;
        try {
            const ack = await promiseTimeout(config.defaultQueryTimeoutMs, (resolve, reject) => {
                entry.ack.then(resolve, reject);
            });
            if (ack === undefined) {
                throw new HttpError('Timed out waiting for a message acknowledgement', {
                    statusCode: DisconnectReason.timedOut
                });
            }
            if (ack.tag === 'error') {
                throw new HttpError(`server rejected message: ${ack.attrs?.code || 'unknown'}`, {
                    statusCode: Number(ack.attrs?.code) || 500,
                    data: ack
                });
            }
            if (ack.attrs?.error) {
                throw new HttpError('Server rejected the message', { statusCode: Number(ack.attrs.error) || 502, data: ack });
            }
        }
        finally {
            entry.waiters--;
            if (!entry.waiters && entry.expired) {
                finishMessageAck(key, entry);
            }
        }
    };
    const refreshMediaConn = async (forceGet = false) => {
        return mediaConnMutex.mutex('media-conn', async () => {
            const media = await mediaConn;
            if (!media || forceGet || new Date().getTime() - media.fetchDate.getTime() > media.ttl * 1000) {
                mediaConn = (async () => {
                    const result = await query({
                        tag: 'iq',
                        attrs: {
                            type: 'set',
                            xmlns: 'w:m',
                            to: S_WHATSAPP_NET
                        },
                        content: [{ tag: 'media_conn', attrs: {} }]
                    });
                    const mediaConnNode = getBinaryNodeChild(result, 'media_conn');
                    // TODO: explore full length of data that whatsapp provides
                    const node = {
                        hosts: getBinaryNodeChildren(mediaConnNode, 'host').map(({ attrs }) => ({
                            hostname: attrs.hostname,
                            maxContentLengthBytes: +attrs.maxContentLengthBytes
                        })),
                        auth: mediaConnNode.attrs.auth,
                        ttl: +mediaConnNode.attrs.ttl,
                        fetchDate: new Date()
                    };
                    logger.debug('fetched media conn');
                    if (node.hosts[0]) {
                        mediaHost = node.hosts[0].hostname;
                    }
                    return node;
                })();
            }
            return mediaConn;
        });
    };
    /**
     * generic send receipt function
     * used for receipts of phone call, read, delivery etc.
     * */
    const sendReceipt = async (jid, participant, messageIds, type, receiptClass) => {
        if (!messageIds || messageIds.length === 0) {
            throw new HttpError('missing ids in receipt');
        }
        const node = {
            tag: 'receipt',
            attrs: {
                id: messageIds[0]
            }
        };
        // WA Web sends class="status" on delivery receipts for statuses (WAWebDeliveryReceiptClassUtils)
        if (receiptClass) {
            node.attrs.class = receiptClass;
        }
        const isReadReceipt = type === 'read' || type === 'read-self';
        if (isReadReceipt) {
            node.attrs.t = unixTimestampSeconds().toString();
        }
        if (type === 'sender' && (isPnUser(jid) || isLidUser(jid))) {
            node.attrs.recipient = jid;
            node.attrs.to = participant;
        }
        else {
            node.attrs.to = jid;
            if (participant) {
                node.attrs.participant = participant;
            }
        }
        if (type) {
            node.attrs.type = type;
        }
        const remainingMessageIds = messageIds.slice(1);
        if (remainingMessageIds.length) {
            node.content = [
                {
                    tag: 'list',
                    attrs: {},
                    content: remainingMessageIds.map(id => ({
                        tag: 'item',
                        attrs: { id }
                    }))
                }
            ];
        }
        logger.debug({ attrs: node.attrs, messageIds }, 'sending receipt for messages');
        await sendNode(node);
    };
    /** Correctly bulk send receipts to multiple chats, participants */
    const sendReceipts = async (keys, type) => {
        const recps = aggregateMessageKeysNotFromMe(keys);
        for (const { jid, participant, messageIds } of recps) {
            await sendReceipt(jid, participant, messageIds, type);
        }
    };
    /** Bulk read messages. Keys can be from different chats & participants */
    const readMessages = async (keys) => {
        const privacySettings = await fetchPrivacySettings();
        // based on privacy settings, we have to change the read type
        const readType = privacySettings.readreceipts === 'all' ? 'read' : 'read-self';
        await sendReceipts(keys, readType);
    };
    /** Fetch all the devices we've to send a message to */
    const getUSyncDevices = async (jids, useCache, ignoreZeroDevices) => {
        const deviceResults = [];
        if (!useCache) {
            logger.debug('not using cache for devices');
        }
        const toFetch = [];
        const jidsWithUser = jids
            .map(jid => {
            const decoded = jidDecode(jid);
            const user = decoded?.user;
            const device = decoded?.device;
            const isExplicitDevice = typeof device === 'number' && device >= 0;
            if (isExplicitDevice && user) {
                deviceResults.push({
                    user,
                    device,
                    jid
                });
                return null;
            }
            jid = jidNormalizedUser(jid);
            return { jid, user };
        })
            .filter(jid => jid !== null);
        let mgetDevices;
        if (useCache && userDevicesCache.mget) {
            const usersToFetch = jidsWithUser.map(j => j?.user).filter(Boolean);
            mgetDevices = await userDevicesCache.mget(usersToFetch);
        }
        for (const { jid, user } of jidsWithUser) {
            if (useCache) {
                const devices = mgetDevices?.[user] ||
                    (userDevicesCache.mget ? undefined : (await userDevicesCache.get(user)));
                if (devices) {
                    const devicesWithJid = devices.map(d => ({
                        ...d,
                        jid: jidEncode(d.user, d.server, d.device)
                    }));
                    deviceResults.push(...devicesWithJid);
                    logger.trace({ user }, 'using cache for devices');
                }
                else {
                    toFetch.push(jid);
                }
            }
            else {
                toFetch.push(jid);
            }
        }
        if (!toFetch.length) {
            return deviceResults;
        }
        const requestedLidUsers = new Set();
        for (const jid of toFetch) {
            if (isLidUser(jid) || isHostedLidUser(jid)) {
                const user = jidDecode(jid)?.user;
                if (user)
                    requestedLidUsers.add(user);
            }
        }
        const query = new USyncQuery().withContext('message').withDeviceProtocol().withLIDProtocol();
        for (const jid of toFetch) {
            query.withUser(new USyncUser().withId(jid)); // todo: investigate - the idea here is that <user> should have an inline lid field with the lid being the pn equivalent
        }
        const result = await sock.executeUSyncQuery(query);
        if (result) {
            // TODO: LID MAP this stuff (lid protocol will now return lid with devices)
            const lidResults = result.list.filter(a => !!a.lid);
            if (lidResults.length > 0) {
                logger.trace('Storing LID maps from device call');
                const pairs = lidResults.map(a => ({ lid: a.lid, pn: a.id }));
                // The USync reply can carry the pair either way round; key both by the PN side
                const byPn = pairs.map(({ lid, pn }) => isLidUser(lid) || isHostedLidUser(lid) ? { lid, pn } : { lid: pn, pn: lid });
                // Read what is already mapped before storing, so a mapping this reply adds or changes
                // can be told apart from one we already had. Local lookup only: no USync round trip.
                const knownLidUserByPnUser = new Map();
                const existing = await signalRepository.lidMapping.getLIDsForPNs(byPn.map(p => p.pn), { useUSync: false });
                for (const { pn, lid } of existing || []) {
                    const pnUser = jidDecode(pn)?.user;
                    const lidUser = jidDecode(lid)?.user;
                    if (pnUser && lidUser)
                        knownLidUserByPnUser.set(pnUser, lidUser);
                }
                await signalRepository.lidMapping.storeLIDPNMappings(pairs);
                const newLids = [];
                const knownLids = [];
                for (const [i, { lid, pn }] of byPn.entries()) {
                    const pnUser = jidDecode(pn)?.user;
                    const lidUser = jidDecode(lid)?.user;
                    if (pnUser && lidUser && knownLidUserByPnUser.get(pnUser) === lidUser) {
                        knownLids.push(pairs[i].lid);
                    }
                    else {
                        newLids.push(pairs[i].lid);
                    }
                }
                // Force-refresh sessions only for newly mapped LIDs to align identity addressing.
                // This runs on every device-cache miss: forcing known LIDs replaced the open session
                // with each contact's primary device on almost every send (#2901).
                if (newLids.length) {
                    try {
                        await assertSessions(newLids, true);
                    }
                    catch (err) {
                        logger.warn({ err, count: newLids.length }, 'failed to assert sessions for newly mapped LIDs');
                    }
                }
                if (knownLids.length) {
                    try {
                        await assertSessions(knownLids);
                    }
                    catch (err) {
                        logger.warn({ err, count: knownLids.length }, 'failed to assert sessions for known LIDs');
                    }
                }
            }
            const extracted = extractDeviceJids(result?.list, authState.creds.me.id, authState.creds.me.lid, ignoreZeroDevices);
            const deviceMap = {};
            for (const item of extracted) {
                deviceMap[item.user] = deviceMap[item.user] || [];
                deviceMap[item.user]?.push(item);
            }
            // Process each user's devices as a group for bulk LID migration
            for (const [user, userDevices] of Object.entries(deviceMap)) {
                const isLidUser = requestedLidUsers.has(user);
                // Process all devices for this user
                for (const item of userDevices) {
                    const finalJid = isLidUser
                        ? jidEncode(user, item.server, item.device)
                        : jidEncode(item.user, item.server, item.device);
                    deviceResults.push({
                        ...item,
                        jid: finalJid
                    });
                    logger.debug({
                        user: item.user,
                        device: item.device,
                        finalJid,
                        usedLid: isLidUser
                    }, 'Processed device with LID priority');
                }
            }
            await devicesMutex.mutex(async () => {
                if (userDevicesCache.mset) {
                    // if the cache supports mset, we can set all devices in one go
                    await userDevicesCache.mset(Object.entries(deviceMap).map(([key, value]) => ({ key, value })));
                }
                else {
                    for (const key in deviceMap) {
                        if (deviceMap[key])
                            await userDevicesCache.set(key, deviceMap[key]);
                    }
                }
            });
            const userDeviceUpdates = {};
            for (const [userId, devices] of Object.entries(deviceMap)) {
                if (devices && devices.length > 0) {
                    userDeviceUpdates[userId] = devices.map(d => d.device?.toString() || '0');
                }
            }
            if (Object.keys(userDeviceUpdates).length > 0) {
                try {
                    await authState.keys.set({ 'device-list': userDeviceUpdates });
                    logger.debug({ userCount: Object.keys(userDeviceUpdates).length }, 'stored user device lists for bulk migration');
                }
                catch (error) {
                    logger.warn({ error }, 'failed to store user device lists');
                }
            }
        }
        return deviceResults;
    };
    /**
     * Update Member Label
     */
    const updateMemberLabel = (jid, memberLabel) => {
        return relayMessage(jid, {
            protocolMessage: {
                type: proto.Message.ProtocolMessage.Type.GROUP_MEMBER_LABEL_CHANGE,
                memberLabel: {
                    label: memberLabel?.slice(0, 30),
                    labelTimestamp: unixTimestampSeconds()
                }
            }
        }, {
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: {
                        tag_reason: 'user_update',
                        appdata: 'member_tag'
                    },
                    content: undefined
                }
            ]
        });
    };
    const assertSessions = async (jids, force) => {
        let didFetchNewSession = false;
        const uniqueJids = [...new Set(jids)];
        const jidsRequiringFetch = [];
        logger.debug({ jids }, 'assertSessions call with jids');
        for (const jid of uniqueJids) {
            if (!force) {
                const sessionValidation = await signalRepository.validateSession(jid);
                if (sessionValidation.exists) {
                    continue;
                }
            }
            jidsRequiringFetch.push(jid);
        }
        if (jidsRequiringFetch.length) {
            // LID if mapped, otherwise original
            const wireJids = [
                ...jidsRequiringFetch.filter(jid => !!isLidUser(jid) || !!isHostedLidUser(jid)),
                ...((await signalRepository.lidMapping.getLIDsForPNs(jidsRequiringFetch.filter(jid => !!isPnUser(jid) || !!isHostedPnUser(jid)))) || []).map(a => a.lid)
            ];
            logger.debug({ jidsRequiringFetch, wireJids }, 'fetching sessions');
            const result = await query({
                tag: 'iq',
                attrs: {
                    xmlns: 'encrypt',
                    type: 'get',
                    to: S_WHATSAPP_NET
                },
                content: [
                    {
                        tag: 'key',
                        attrs: {},
                        content: wireJids.map(jid => {
                            const attrs = { jid };
                            if (force)
                                attrs.reason = 'identity';
                            return { tag: 'user', attrs };
                        })
                    }
                ]
            });
            await parseAndInjectE2ESessions(result, signalRepository);
            didFetchNewSession = true;
        }
        return didFetchNewSession;
    };
    /**
     * Fetches the missing sessions before a fan-out without failing the send when WhatsApp refuses the keys of
     * some devices (a removed companion still in the device cache gets an <error> in its <user>). Like
     * WAWebSendMsgCreateFanoutStanza, which logs a failed ensureE2ESessions and goes on, devices left without a
     * session fail to encrypt and are dropped from the fan-out. Returns the fetch error, so a send that then
     * reaches no device fails with it.
     */
    const assertSessionsForSend = async (jids) => {
        try {
            await assertSessions(jids);
            return undefined;
        }
        catch (err) {
            logger.warn({ err, count: jids.length }, 'could not fetch every session, sending to the devices that have one');
            return err;
        }
    };
    const sendPeerDataOperationMessage = async (pdoMessage) => {
        //TODO: for later, abstract the logic to send a Peer Message instead of just PDO - useful for App State Key Resync with phone
        if (!authState.creds.me?.id) {
            throw new HttpError('Not authenticated');
        }
        const protocolMessage = {
            protocolMessage: {
                peerDataOperationRequestMessage: pdoMessage,
                type: proto.Message.ProtocolMessage.Type.PEER_DATA_OPERATION_REQUEST_MESSAGE
            }
        };
        const meJid = jidNormalizedUser(authState.creds.me.id);
        const msgId = await relayMessage(meJid, protocolMessage, {
            additionalAttributes: {
                category: 'peer',
                push_priority: 'high_force'
            },
            additionalNodes: [
                {
                    tag: 'meta',
                    attrs: { appdata: 'default' }
                }
            ]
        });
        return msgId;
    };
    const createParticipantNodes = async (recipientJids, message, extraAttrs, dsmMessage, patchInteractive = false) => {
        if (!recipientJids.length) {
            return { nodes: [], shouldIncludeDeviceIdentity: false };
        }
        const patched = await patchMessageBeforeSending(message, recipientJids);
        const patchedMessages = Array.isArray(patched)
            ? patched
            : recipientJids.map(jid => ({ recipientJid: jid, message: patched }));
        let shouldIncludeDeviceIdentity = false;
        const meId = authState.creds.me.id;
        const meLid = authState.creds.me?.lid;
        const meLidUser = meLid ? jidDecode(meLid)?.user : null;
        const encryptionPromises = mapYielding(patchedMessages, async ({ recipientJid: jid, message: patchedMessage }) => {
            try {
                if (!jid)
                    return null;
                let msgToEncrypt = patchedMessage;
                if (dsmMessage) {
                    const { user: targetUser } = jidDecode(jid);
                    const { user: ownPnUser } = jidDecode(meId);
                    const ownLidUser = meLidUser;
                    const isOwnUser = targetUser === ownPnUser || (ownLidUser && targetUser === ownLidUser);
                    const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
                    if (isOwnUser && !isExactSenderDevice) {
                        msgToEncrypt = dsmMessage;
                        logger.debug({ jid, targetUser }, 'Using DSM for own device');
                    }
                }
                if (patchInteractive) {
                    msgToEncrypt = patchInteractiveMessageForDevice(msgToEncrypt, jid);
                }
                const bytes = encodeWAMessage(msgToEncrypt);
                const mutexKey = jid;
                const node = await encryptionMutex.mutex(mutexKey, async () => {
                    const { type, ciphertext } = await signalRepository.encryptMessage({ jid, data: bytes });
                    if (type === 'pkmsg') {
                        shouldIncludeDeviceIdentity = true;
                    }
                    return {
                        tag: 'to',
                        attrs: { jid },
                        content: [
                            {
                                tag: 'enc',
                                attrs: { v: '2', type, ...(extraAttrs || {}) },
                                content: ciphertext
                            }
                        ]
                    };
                });
                return node;
            }
            catch (err) {
                logger.error({ jid, err }, 'Failed to encrypt for recipient');
                return null;
            }
        });
        const nodes = (await encryptionPromises).filter(node => node !== null);
        if (recipientJids.length > 0 && nodes.length === 0) {
            throw new HttpError('All encryptions failed', { statusCode: 500 });
        }
        return { nodes, shouldIncludeDeviceIdentity };
    };
    /**
     * Our other devices only get a copy of the message. When the destination has devices of its own, failing to
     * encrypt for every one of ours (a removed companion still in the device cache, whose pre-keys are refused)
     * leaves them out of the fan-out instead of failing the send. A send whose only destination is our own
     * devices still fails.
     */
    const createOwnParticipantNodes = async (recipientJids, message, extraAttrs, isDestination, patchInteractive = false) => {
        try {
            return await createParticipantNodes(recipientJids, message, extraAttrs, undefined, patchInteractive);
        }
        catch (err) {
            if (isDestination) {
                throw err;
            }
            logger.warn({ err, count: recipientJids.length }, 'could not encrypt for our other devices, sending without them');
            return { nodes: [], shouldIncludeDeviceIdentity: false };
        }
    };
    /** the group participants a list of receiver jids resolves to, by their participant id */
    const resolveGroupDirectRecipients = (receivers, participants) => {
        const result = new Set();
        for (const receiver of receivers) {
            const participant = participants.find(p => areJidsSameUser(p.id, receiver) ||
                (!!p.lid && areJidsSameUser(p.lid, receiver)) ||
                (!!p.phoneNumber && areJidsSameUser(p.phoneNumber, receiver)));
            if (participant) {
                result.add(jidNormalizedUser(participant.id));
            }
        }
        return [...result];
    };
    /** Keeps a scheduled message you sent, so the post notification can show it and it can be unscheduled */
    const rememberScheduledMessage = async (key, scheduled, scheduledTimestamp) => {
        const pending = {
            key: { ...key },
            encIv: Buffer.from(scheduled.encIv).toString('base64'),
            encPayload: Buffer.from(scheduled.encPayload).toString('base64'),
            outerMessageSecret: Buffer.from(scheduled.messageSecret).toString('base64'),
            revealKey: Buffer.from(scheduled.revealKey).toString('base64'),
            scheduledTimestamp
        };
        try {
            await scheduledMessageCache.set(pendingScheduledMessageCacheKey(scheduled.revealKeyId), pending);
            await scheduledMessageCache.set(sentScheduledMessageCacheKey(key.remoteJid, key.id), scheduled.revealKeyId);
        }
        catch (error) {
            logger.warn({ error, key }, 'scheduled message could not be stored');
        }
    };
    const forgetScheduledMessage = async (key, revealKeyId) => {
        await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
        await scheduledMessageCache.del(sentScheduledMessageCacheKey(key.remoteJid, key.id));
    };
    /**
     * Cancels a message you scheduled with this socket, before it is posted.
     * Like WAWebScheduledMsgUnscheduleDirectSend: a MESSAGE_UNSCHEDULE protocol message with edit="7"
     * and `<meta type="scheduled_message"><key rkid/></meta>`
     */
    const unscheduleMessage = async (jid, key) => {
        if (!key.id) {
            throw new HttpError('The scheduled message key needs an id', { statusCode: 400 });
        }
        const revealKeyId = await scheduledMessageCache.get(sentScheduledMessageCacheKey(jid, key.id));
        if (!revealKeyId) {
            throw new HttpError('No scheduled message from this socket has this key', { statusCode: 404 });
        }
        // once posted, the record is gone and the message can only be deleted
        if (!(await scheduledMessageCache.get(pendingScheduledMessageCacheKey(revealKeyId)))) {
            await scheduledMessageCache.del(sentScheduledMessageCacheKey(jid, key.id));
            throw new HttpError('This scheduled message was already posted or unscheduled', { statusCode: 404 });
        }
        const target = {
            remoteJid: jid,
            fromMe: true,
            id: key.id,
            ...(key.participant ? { participant: key.participant } : {})
        };
        await relayMessage(jid, { protocolMessage: { key: target, type: proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE } }, {
            messageId: generateMessageIDV2(authState.creds.me?.id),
            additionalAttributes: { edit: '7' },
            additionalNodes: [buildScheduledMessageMetaNode(revealKeyId)]
        });
        await forgetScheduledMessage(target, revealKeyId);
        ev.emit('messages.update', [
            { key: target, update: { message: null, messageStubType: proto.WebMessageInfo.StubType.REVOKE } }
        ]);
    };
    const relayMessage = async (jid, message, { messageId: msgId, participant, additionalAttributes, additionalNodes, useUserDevicesCache, useCachedGroupMetadata, addBizAttributes, statusJidList, groupDirectReceivers, awaitServerAck, newsletterSubscriberOnly, newsletterMutation, encMediaType } = {}) => {
        const meId = assertMeId(authState.creds);
        const meLid = authState.creds.me?.lid;
        const isRetryResend = Boolean(participant?.jid);
        let shouldIncludeDeviceIdentity = isRetryResend;
        const statusJid = 'status@broadcast';
        const { user, server } = jidDecode(jid);
        const isGroup = server === 'g.us';
        const isStatus = jid === statusJid;
        const isLid = server === 'lid';
        const isNewsletter = server === 'newsletter';
        const isGroupOrStatus = isGroup || isStatus;
        const finalJid = jid;
        msgId = msgId || generateMessageIDV2(meId);
        useUserDevicesCache = useUserDevicesCache !== false;
        useCachedGroupMetadata = useCachedGroupMetadata !== false && !isStatus;
        const participants = [];
        const destinationJid = !isStatus ? finalJid : statusJid;
        // stored before the send so a fast addon reply (vote, bot answer) already finds it
        if (!isRetryResend) {
            messageSecretStore.remember({ remoteJid: destinationJid, fromMe: true, id: msgId }, message, unixTimestampSeconds());
        }
        const binaryNodeContent = [];
        const devices = [];
        let reportingMessage;
        const meMsg = {
            deviceSentMessage: {
                destinationJid,
                message
            },
            messageContextInfo: message.messageContextInfo
        };
        const extraAttrs = {};
        if (participant) {
            // Prevent double encryption by excluding retry resends from regular fan-out (479).
            if (participant && !isGroup && !isStatus) {
                additionalAttributes = { ...additionalAttributes, device_fanout: 'false' };
            }
        }
        await authState.keys.transaction(async () => {
            // Lia@Changes 02-02-26 --- Normalize message first to extract the original message and valid media type
            const innerMessage = normalizeMessageContent(message);
            const mediaType = encMediaType ?? getEncMediaType(innerMessage);
            if (mediaType) {
                extraAttrs['mediatype'] = mediaType;
            }
            if (isNewsletter) {
                // a channel mutation (edit/revoke) addresses the original post ID and carries the edited payload directly
                const patched = newsletterMutation === 'revoke'
                    ? {}
                    : patchMessageBeforeSending
                        ? await patchMessageBeforeSending(message, [])
                        : message;
                const bytes = encodeNewsletterMessage(patched);
                // Lia@Changes 08-02-26 --- Add "additionalNodes" for newsletter too (⁠っ⁠˘̩⁠╭⁠╮⁠˘̩⁠)⁠っ
                if (additionalNodes && additionalNodes.length > 0) {
                    ;
                    binaryNodeContent.push(...additionalNodes);
                }
                // subscriber-only channel post, like WA Web's is_wamo_sub meta
                if (newsletterSubscriberOnly === true && !additionalAttributes?.edit && !newsletterMutation) {
                    binaryNodeContent.push({ tag: 'meta', attrs: { is_wamo_sub: 'true' } });
                }
                // WA Web publishes the association on the channel stanza for media children
                const newsletterAssociation = getNewsletterAssociationType(getMessageAssociationType(patched));
                if (!additionalAttributes?.edit && !newsletterMutation && mediaType && newsletterAssociation) {
                    binaryNodeContent.push({ tag: 'meta', attrs: { message_association_type: newsletterAssociation } });
                }
                binaryNodeContent.push({
                    tag: 'plaintext',
                    attrs: newsletterMutation ? {} : extraAttrs, // Lia@Changes 02-02-26 --- Add extraAttrs to fix media being rejected when sending to newsletter (⁠◠⁠‿⁠◕⁠)
                    ...(newsletterMutation === 'revoke' ? {} : { content: bytes })
                });
                const stanza = {
                    tag: 'message',
                    attrs: {
                        to: jid,
                        id: msgId,
                        type: newsletterMutation ? 'text' : getMessageType(innerMessage),
                        ...(newsletterMutation ? { edit: newsletterMutation === 'edit' ? '3' : '8' } : {}),
                        ...(additionalAttributes || {})
                    },
                    content: binaryNodeContent
                };
                logger.debug({ msgId }, `sending newsletter message to ${jid}`);
                if (!isRetryResend && !additionalAttributes?.edit && !newsletterMutation) {
                    trackMessageAck(destinationJid, msgId);
                }
                await sendNode(stanza);
                return;
            }
            // Lia@Changes 02-02-26 --- Add keepInChat, editedMessage, mediaNotifyMessage and pollUpdateMessage
            const isNeedMetaAttrs = innerMessage?.pinInChatMessage || innerMessage?.keepInChatMessage || innerMessage?.reactionMessage;
            // Lia@Changes 12-05-26 --- Add groupStatusMessage attributes
            const isGroupStatus = message?.groupStatusMessage || message?.groupStatusMessageV2;
            // derived from the message, so a retry resending the stored vote or event answer keeps its markers
            const addonMetaAttrs = getAddonMetaAttrs(innerMessage);
            const isViewOnce = isViewOnceMessage(message);
            if (isNeedMetaAttrs || isGroupStatus || addonMetaAttrs || isViewOnce) {
                const metaAttrs = {};
                if (isNeedMetaAttrs) {
                    metaAttrs.content_type = 'add_on';
                }
                if (addonMetaAttrs && !isGroupStatus) {
                    Object.assign(metaAttrs, addonMetaAttrs);
                }
                if (isGroupStatus) {
                    metaAttrs.is_group_status = 'true';
                }
                if (isViewOnce) {
                    metaAttrs.view_once = 'true';
                }
                binaryNodeContent.push({
                    tag: 'meta',
                    attrs: metaAttrs,
                    content: undefined
                });
            }
            // WA Web marks the HD image child on the stanza too (WAWebSendMsgMetaNode)
            if (getMessageAssociationType(message) === AssociationType.HD_IMAGE_DUAL_UPLOAD) {
                binaryNodeContent.push({ tag: 'meta', attrs: { message_association_type: 'hd_image_dual_upload' } });
            }
            // follows WA Web's decryptFailAttributeFromProtobuf: a recipient that cannot
            // decrypt an addon must hide it instead of showing a placeholder in the chat
            const secretEncType = innerMessage?.secretEncryptedMessage?.secretEncType;
            const shouldHideDecryptFail = !!(isNeedMetaAttrs ||
                innerMessage?.encReactionMessage ||
                innerMessage?.encEventResponseMessage ||
                innerMessage?.pollUpdateMessage?.vote ||
                innerMessage?.editedMessage ||
                innerMessage?.protocolMessage?.memberLabel ||
                innerMessage?.protocolMessage?.editedMessage ||
                innerMessage?.protocolMessage?.mediaNotifyMessage ||
                (typeof secretEncType === 'number' && (secretEncType === 1 || secretEncType === 2 || secretEncType === 4 || secretEncType === 5)));
            if (shouldHideDecryptFail) {
                extraAttrs['decrypt-fail'] = 'hide';
            }
            // Lia@Changes 02-02-26 --- Add native_flow_name to extraAttrs when sending interactiveResponseMessage
            if (innerMessage?.interactiveResponseMessage?.nativeFlowResponseMessage) {
                extraAttrs['native_flow_name'] = innerMessage.interactiveResponseMessage.nativeFlowResponseMessage.name;
            }
            if (isGroupOrStatus && !isRetryResend) {
                const [groupData, senderKeyMap] = await Promise.all([
                    (async () => {
                        let groupData = !groupDirectReceivers && useCachedGroupMetadata && cachedGroupMetadata ? await cachedGroupMetadata(jid) : undefined; // todo: should we rely on the cache specially if the cache is outdated and the metadata has new fields?
                        if (groupData && Array.isArray(groupData?.participants)) {
                            logger.trace({ jid, participants: groupData.participants.length }, 'using cached group metadata');
                        }
                        else if (!isStatus) {
                            groupData = await groupMetadata(jid); // TODO: start storing group participant list + addr mode in Signal & stop relying on this
                        }
                        return groupData;
                    })(),
                    (async () => {
                        if (!participant && !isStatus) {
                            // what if sender memory is less accurate than the cached metadata
                            // on participant change in group, we should do sender memory manipulation
                            const result = await authState.keys.get('sender-key-memory', [jid]); // TODO: check out what if the sender key memory doesn't include the LID stuff now?
                            return result[jid] || {};
                        }
                        return {};
                    })()
                ]);
                const participantsList = groupData ? groupData.participants.map(p => p.id) : [];
                if (groupData?.ephemeralDuration && groupData.ephemeralDuration > 0) {
                    additionalAttributes = {
                        ...additionalAttributes,
                        expiration: groupData.ephemeralDuration.toString()
                    };
                }
                if (isStatus && statusJidList) {
                    participantsList.push(...statusJidList);
                }
                if (isGroup) {
                    additionalAttributes = {
                        ...additionalAttributes,
                        addressing_mode: groupData?.addressingMode || 'lid'
                    };
                }
                if (isGroup && groupDirectReceivers) {
                    const groupAddressingMode = additionalAttributes?.['addressing_mode'] || 'lid';
                    const meForGroup = jidNormalizedUser(groupAddressingMode === 'lid' && meLid ? meLid : meId);
                    // WAWebGroupHistorySendGroupMsgJobUtils: only receivers that are participants, plus me
                    const groupParticipants = groupData?.participants || [];
                    // the bundle and its notice already name every receiver, so one that left in the meantime fails the send
                    const departed = groupDirectReceivers.filter(
                        receiver => !resolveGroupDirectRecipients([receiver], groupParticipants).length
                    );
                    if (departed.length) {
                        throw new HttpError('some receivers are no longer participants of the group', {
                            statusCode: 409,
                            data: { receivers: departed }
                        });
                    }
                    const recipients = resolveGroupDirectRecipients(groupDirectReceivers, groupParticipants);
                    if (!recipients.length) {
                        throw new HttpError('no receivers given for a group direct send', { statusCode: 400 });
                    }
                    const groupDevices = await getUSyncDevices([...recipients, meForGroup], !!useUserDevicesCache, false);
                    const { user: mePnUser } = jidDecode(meId);
                    const meLidUser = meLid ? jidDecode(meLid).user : undefined;
                    const meRecipients = [];
                    const otherRecipients = [];
                    for (const device of groupDevices) {
                        if (device.jid === meId || device.jid === meLid || isJidBot(device.jid)) {
                            continue;
                        }
                        if (device.user === mePnUser || device.user === meLidUser) {
                            meRecipients.push(device.jid);
                        }
                        else {
                            otherRecipients.push(device.jid);
                        }
                    }
                    const sessionError = await assertSessionsForSend([...meRecipients, ...otherRecipients]);
                    const [meResult, otherResult] = await Promise.all([
                        // our other devices only get a copy, unless they are the destination
                        createOwnParticipantNodes(meRecipients, meMsg, extraAttrs, !otherRecipients.length),
                        createParticipantNodes(otherRecipients, message, extraAttrs)
                    ]).catch(err => {
                        throw sessionError ?? err;
                    });
                    // every receiver needs at least one device node, or the bundle would name a receiver it never reached
                    const deliveredUsers = new Set(otherResult.nodes.map(node => jidDecode(node.attrs.jid)?.user));
                    const undelivered = recipients.filter(recipient => {
                        const recipientUser = jidDecode(recipient)?.user;
                        return recipientUser !== mePnUser && recipientUser !== meLidUser && !deliveredUsers.has(recipientUser);
                    });
                    if (undelivered.length) {
                        throw new HttpError('could not encrypt the message for every receiver', {
                            statusCode: 500,
                            data: { receivers: undelivered }
                        });
                    }
                    participants.push(...meResult.nodes, ...otherResult.nodes);
                    shouldIncludeDeviceIdentity =
                        shouldIncludeDeviceIdentity || meResult.shouldIncludeDeviceIdentity || otherResult.shouldIncludeDeviceIdentity;
                    // a bundle carries per-message tokens instead (WAWebReportingTokenUtils.genReportingTokenBodyForStanza)
                    reportingMessage = undefined;
                    // WAWebSendMsgCreateFanoutStanza adds an empty skmsg <enc> to group direct sends
                    binaryNodeContent.push({ tag: 'enc', attrs: { v: '2', type: 'skmsg', ...extraAttrs } });
                }
                else {
                    const additionalDevices = await getUSyncDevices(participantsList, !!useUserDevicesCache, false);
                    devices.push(...additionalDevices);
                    const patched = await patchMessageBeforeSending(message);
                    if (Array.isArray(patched)) {
                        throw new HttpError('Per-jid patching is not supported in groups');
                    }
                    const bytes = encodeWAMessage(patched);
                    reportingMessage = patched;
                    const groupAddressingMode = additionalAttributes?.['addressing_mode'] || groupData?.addressingMode || 'lid';
                    const groupSenderIdentity = groupAddressingMode === 'lid' && meLid ? meLid : meId;
                    const { ciphertext, senderKeyDistributionMessage } = await signalRepository.encryptGroupMessage({
                        group: destinationJid,
                        data: bytes,
                        meId: groupSenderIdentity
                    });
                    const senderKeyRecipients = [];
                    const anyDeviceHasKey = devices.some(device => !!senderKeyMap[device.jid]);
                    for (const device of devices) {
                        const deviceJid = device.jid;
                        const hasKey = !!senderKeyMap[deviceJid];
                        if ((!hasKey || !!participant) &&
                            !isHostedLidUser(deviceJid) &&
                            !isHostedPnUser(deviceJid) &&
                            device.device !== 99) {
                            //todo: revamp all this logic
                            // the goal is to follow with what I said above for each group, and instead of a true false map of ids, we can set an array full of those the app has already sent pkmsgs
                            senderKeyRecipients.push(deviceJid);
                        }
                    }
                    if (senderKeyRecipients.length) {
                        logger.debug({ senderKeyJids: senderKeyRecipients }, 'sending new sender key');
                        const senderKeyMsg = {
                            senderKeyDistributionMessage: {
                                axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage,
                                groupId: destinationJid
                            }
                        };
                        const sessionError = await assertSessionsForSend(senderKeyRecipients);
                        // devices that got no sender key stay out of sender-key-memory, so a later send keys them
                        const result = await createParticipantNodes(senderKeyRecipients, senderKeyMsg, extraAttrs).catch(err => {
                            // with no device able to decrypt the skmsg, the send has failed
                            if (!anyDeviceHasKey) {
                                throw sessionError ?? err;
                            }
                            logger.warn({ err, count: senderKeyRecipients.length }, 'could not send the sender key to any new device');
                            return { nodes: [], shouldIncludeDeviceIdentity: false };
                        });
                        shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || result.shouldIncludeDeviceIdentity;
                        participants.push(...result.nodes);
                        // A prepared SKDM is tracked per device, failed encryptions must be retried on the next send.
                        for (const { attrs } of result.nodes) {
                            if (attrs.jid) {
                                senderKeyMap[attrs.jid] = true;
                            }
                        }
                    }
                    binaryNodeContent.push({
                        tag: 'enc',
                        attrs: { v: '2', type: 'skmsg', ...extraAttrs },
                        content: ciphertext
                    });
                    await authState.keys.set({ 'sender-key-memory': { [jid]: senderKeyMap } });
                }
            }
            else {
                // ADDRESSING CONSISTENCY: Match own identity to conversation context
                // TODO: investigate if this is true
                let ownId = meId;
                if (isLid && meLid) {
                    ownId = meLid;
                    logger.debug({ to: jid, ownId }, 'Using LID identity for @lid conversation');
                }
                else {
                    logger.debug({ to: jid, ownId }, 'Using PN identity for @s.whatsapp.net conversation');
                }
                const { user: ownUser } = jidDecode(ownId);
                if (!participant) {
                    const patchedForReporting = await patchMessageBeforeSending(message, [jid]);
                    reportingMessage = Array.isArray(patchedForReporting)
                        ? patchedForReporting.find(item => item.recipientJid === jid) || patchedForReporting[0]
                        : patchInteractiveMessageForDevice(patchedForReporting, jid);
                }
                if (!isRetryResend) {
                    const targetUserServer = isLid ? 'lid' : 's.whatsapp.net';
                    devices.push({
                        user,
                        device: 0,
                        jid: jidEncode(user, targetUserServer, 0) // rajeh, todo: this entire logic is convoluted and weird.
                    });
                    if (user !== ownUser) {
                        const ownUserServer = isLid ? 'lid' : 's.whatsapp.net';
                        const ownUserForAddressing = isLid && meLid ? jidDecode(meLid).user : jidDecode(meId).user;
                        devices.push({
                            user: ownUserForAddressing,
                            device: 0,
                            jid: jidEncode(ownUserForAddressing, ownUserServer, 0)
                        });
                    }
                    if (additionalAttributes?.['category'] !== 'peer') {
                        // Clear placeholders and enumerate actual devices
                        devices.length = 0;
                        // Use conversation-appropriate sender identity
                        const senderIdentity = isLid && meLid
                            ? jidEncode(jidDecode(meLid)?.user, 'lid', undefined)
                            : jidEncode(jidDecode(meId)?.user, 's.whatsapp.net', undefined);
                        // Enumerate devices for sender and target with consistent addressing
                        const sessionDevices = await getUSyncDevices([senderIdentity, jid], true, false);
                        devices.push(...sessionDevices);
                        logger.debug({
                            deviceCount: devices.length,
                            devices: devices.map(d => `${d.user}:${d.device}@${jidDecode(d.jid)?.server}`)
                        }, 'Device enumeration complete with unified addressing');
                    }
                }
                const allRecipients = [];
                const meRecipients = [];
                const otherRecipients = [];
                const { user: mePnUser } = jidDecode(meId);
                const { user: meLidUser } = meLid ? jidDecode(meLid) : { user: null };
                for (const { user, jid } of devices) {
                    const isExactSenderDevice = jid === meId || (meLid && jid === meLid);
                    if (isExactSenderDevice) {
                        logger.debug({ jid, meId, meLid }, 'Skipping exact sender device (whatsmeow pattern)');
                        continue;
                    }
                    // Check if this is our device (could match either PN or LID user)
                    const isMe = user === mePnUser || user === meLidUser;
                    if (isMe) {
                        meRecipients.push(jid);
                    }
                    else {
                        otherRecipients.push(jid);
                    }
                    allRecipients.push(jid);
                }
                const sessionError = await assertSessionsForSend(allRecipients);
                const [{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 }, { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }] = await Promise.all([
                    // For own devices: use DSM if available (1:1 chats only)
                    createOwnParticipantNodes(meRecipients, meMsg || message, extraAttrs, !otherRecipients.length, true),
                    createParticipantNodes(otherRecipients, message, extraAttrs, meMsg, true)
                ]).catch(err => {
                    throw sessionError ?? err;
                });
                participants.push(...meNodes);
                participants.push(...otherNodes);
                if (meRecipients.length > 0 || otherRecipients.length > 0) {
                    extraAttrs['phash'] = generateParticipantHashV2([...meRecipients, ...otherRecipients]);
                }
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;
            }
            if (isRetryResend) {
                const isParticipantLid = isLidUser(participant.jid);
                const isMe = areJidsSameUser(participant.jid, isParticipantLid ? meLid : meId);
                let messageToSend = message;
                if (isGroupOrStatus) {
                    let groupSenderIdentity;
                    if (meLid && (await signalRepository.hasSenderKey({ group: destinationJid, meId: meLid }))) {
                        groupSenderIdentity = meLid;
                    }
                    else if (await signalRepository.hasSenderKey({ group: destinationJid, meId })) {
                        groupSenderIdentity = meId;
                    }
                    if (groupSenderIdentity) {
                        try {
                            const skdm = await signalRepository.getSenderKeyDistributionMessage({
                                group: destinationJid,
                                meId: groupSenderIdentity
                            });
                            messageToSend = {
                                ...message,
                                senderKeyDistributionMessage: {
                                    groupId: destinationJid,
                                    axolotlSenderKeyDistributionMessage: skdm
                                }
                            };
                        }
                        catch (err) {
                            logger.warn({ err, jid: destinationJid }, 'failed to build SKDM for retry, sending without it');
                        }
                    }
                }
                const retryMessage = isMe
                    ? {
                        deviceSentMessage: {
                            destinationJid,
                            message: messageToSend
                        }
                    }
                    : messageToSend;
                // a 1:1 first send adapts copy buttons to each device
                const encodedMessageToSend = encodeWAMessage(isGroupOrStatus ? retryMessage : patchInteractiveMessageForDevice(retryMessage, participant.jid));
                await assertSessions([participant.jid]);
                const { type, ciphertext: encryptedContent } = await signalRepository.encryptMessage({
                    data: encodedMessageToSend,
                    jid: participant.jid
                });
                binaryNodeContent.push({
                    tag: 'enc',
                    attrs: {
                        v: '2',
                        type,
                        count: (participant.count || 0).toString()
                    },
                    content: encryptedContent
                });
            }
            if (participants.length) {
                if (additionalAttributes?.['category'] === 'peer') {
                    const peerNode = participants[0]?.content?.[0];
                    if (peerNode) {
                        binaryNodeContent.push(peerNode); // push only enc
                    }
                }
                else {
                    binaryNodeContent.push({
                        tag: 'participants',
                        attrs: {},
                        content: participants
                    });
                }
            }
            // Always derive stanza `edit` attr from the protobuf payload so retries
            // (both single-device and sendToAll) and pHash resends keep edit="1"/"2"/"7"/"8".
            const protocolMsg = innerMessage?.protocolMessage;
            const numericSecretEncType = Number(secretEncType);
            let inferredEditAttr;
            if (protocolMsg?.type === proto.Message.ProtocolMessage.Type.REVOKE && protocolMsg.key) {
                inferredEditAttr = isGroup && !protocolMsg.key.fromMe ? '8' : '7';
            }
            else if (protocolMsg?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT ||
                numericSecretEncType === SECRET_ENC_TYPE.MESSAGE_EDIT ||
                numericSecretEncType === SECRET_ENC_TYPE.EVENT_EDIT ||
                numericSecretEncType === SECRET_ENC_TYPE.POLL_EDIT) {
                inferredEditAttr = '1';
            }
            else if (innerMessage?.pinInChatMessage) {
                inferredEditAttr = '2';
            }
            else if (innerMessage?.keepInChatMessage?.key?.fromMe &&
                innerMessage.keepInChatMessage.keepType === proto.KeepType?.UNDO_KEEP_FOR_ALL) {
                inferredEditAttr = '7';
            }
            const stanza = {
                tag: 'message',
                attrs: {
                    id: msgId,
                    to: destinationJid,
                    type: getMessageType(innerMessage),
                    ...(inferredEditAttr ? { edit: inferredEditAttr } : {}),
                    ...(additionalAttributes || {})
                },
                content: binaryNodeContent
            };
            // if the participant to send to is explicitly specified (generally retry recp)
            // ensure the message is only sent to that person
            // if a retry receipt is sent to everyone -- it'll fail decryption for everyone else who received the msg
            if (participant) {
                if (isJidGroup(destinationJid)) {
                    stanza.attrs.to = destinationJid;
                    stanza.attrs.participant = participant.jid;
                }
                else if (areJidsSameUser(participant.jid, meId)) {
                    stanza.attrs.to = participant.jid;
                    stanza.attrs.recipient = destinationJid;
                }
                else {
                    stanza.attrs.to = participant.jid;
                }
            }
            else {
                stanza.attrs.to = destinationJid;
            }
            if (shouldIncludeDeviceIdentity) {
                ;
                stanza.content.push({
                    tag: 'device-identity',
                    attrs: {},
                    content: encodeSignedDeviceIdentity(authState.creds.account, true)
                });
                logger.debug({ jid }, 'adding device identity');
            }
            if (!isNewsletter &&
                !isRetryResend &&
                reportingMessage?.messageContextInfo?.messageSecret &&
                shouldIncludeReportingToken(reportingMessage)) {
                try {
                    const encoded = encodeWAMessage(reportingMessage);
                    const reportingKey = {
                        id: msgId,
                        fromMe: true,
                        remoteJid: destinationJid,
                        participant: participant?.jid
                    };
                    const reportingNode = await getMessageReportingToken(encoded, reportingMessage, reportingKey);
                    if (reportingNode) {
                        ;
                        stanza.content.push(reportingNode);
                        logger.trace({ jid }, 'added reporting token to message');
                    }
                }
                catch (error) {
                    logger.warn({ jid, trace: error?.stack }, 'failed to attach reporting token');
                }
            }
            // WA Web never attaches tctoken to peer (AppStateSync) messages — server rejects with 479
            const isPeerMessage = additionalAttributes?.['category'] === 'peer';
            const is1on1Send = !isGroup && !isRetryResend && !isStatus && !isNewsletter && !isPeerMessage;
            // Resolve destination to LID for tctoken storage — matches Signal session key pattern
            const tcTokenJid = is1on1Send ? await resolveTcTokenJid(destinationJid, getLIDForPN) : destinationJid;
            const contactTcTokenData = is1on1Send ? await authState.keys.get('tctoken', [tcTokenJid]) : {};
            const existingTokenEntry = contactTcTokenData[tcTokenJid];
            let tcTokenBuffer = existingTokenEntry?.token;
            // Treat expired tokens the same as missing — clear from cache
            if (tcTokenBuffer?.length && isTcTokenExpired(existingTokenEntry?.timestamp)) {
                logger.debug({ jid: destinationJid, timestamp: existingTokenEntry?.timestamp }, 'tctoken expired, clearing');
                tcTokenBuffer = undefined;
                // Preserve senderTimestamp so the fire-and-forget issuance dedupe survives cleanup.
                const cleared = existingTokenEntry?.senderTimestamp !== undefined
                    ? { token: Buffer.alloc(0), senderTimestamp: existingTokenEntry.senderTimestamp }
                    : null;
                try {
                    await authState.keys.set({ tctoken: { [tcTokenJid]: cleared } });
                }
                catch (err) {
                    logger.debug({ jid: destinationJid, err: err?.message }, 'failed to persist tctoken expiry cleanup');
                }
            }
            if (tcTokenBuffer?.length && sock.serverProps.privacyTokenOn1to1) {
                ;
                stanza.content.push({
                    tag: 'tctoken',
                    attrs: {},
                    content: tcTokenBuffer
                });
            }
            let alreadyHasBizNode = false;
            if (additionalNodes && additionalNodes.length > 0) {
                ;
                stanza.content.push(...additionalNodes);
                alreadyHasBizNode = !addBizAttributes &&
                    additionalNodes.some(node => node.tag === 'biz');
            }
            // Lia@Changes 30-01-26 --- Add Biz Binary Node to support button messages
            if ((!alreadyHasBizNode && shouldIncludeBizBinaryNode(innerMessage)) || addBizAttributes) {
                // the phones only render legacy buttons and lists from a hosted business (Baileys 7.2)
                const bizNode = (isLegacyInteractiveMessage(innerMessage) && getBizNodeForMessage(innerMessage)) ||
                    getBizBinaryNode(innerMessage);
                stanza.content.push(bizNode);
            }
            logger.debug({ msgId }, `sending message to ${participants.length} devices`);
            if (!isRetryResend && !awaitServerAck && !stanza.attrs.edit) {
                trackMessageAck(destinationJid, msgId);
            }
            if (awaitServerAck) {
                // the caller needs the server's verdict on this stanza (a group history notice only
                // follows an acknowledged bundle); an error ack rejects
                const ackPromise = waitForMessage(msgId);
                await sendNode(stanza);
                const ack = await ackPromise;
                if (!ack) {
                    throw new HttpError('Timed out waiting for a message acknowledgement', {
                        statusCode: DisconnectReason.timedOut
                    });
                }
                if (ack.tag === 'error') {
                    throw new HttpError(`server rejected message: ${ack.attrs?.code || 'unknown'}`, {
                        statusCode: Number(ack.attrs?.code) || 500,
                        data: ack
                    });
                }
            }
            else {
                await sendNode(stanza);
            }
            // Fire-and-forget: issue our token to the contact AFTER message send.
            // WA Web skips protocol messages and PSA/bot contacts (TcTokenChatAction: isRegularUser)
            const isProtocolMsg = !!innerMessage?.protocolMessage;
            const isBotOrPSA = destinationJid === PSA_WID || isJidBot(destinationJid) || isJidMetaAI(destinationJid);
            if (is1on1Send &&
                !isProtocolMsg &&
                !isBotOrPSA &&
                shouldSendNewTcToken(existingTokenEntry?.senderTimestamp) &&
                !inFlightTcTokenIssuance.has(tcTokenJid)) {
                inFlightTcTokenIssuance.add(tcTokenJid);
                const issueTimestamp = unixTimestampSeconds();
                const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
                resolveIssuanceJid(destinationJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID)
                    .then(issueJid => issuePrivacyTokens([issueJid], issueTimestamp))
                    .then(async (result) => {
                    await storeTcTokensFromIqResult({
                        result,
                        fallbackJid: tcTokenJid,
                        keys: authState.keys,
                        getLIDForPN
                    });
                    const currentData = await authState.keys.get('tctoken', [tcTokenJid]);
                    const currentEntry = currentData[tcTokenJid];
                    const indexWrite = await buildMergedTcTokenIndexWrite(authState.keys, [tcTokenJid]);
                    await authState.keys.set({
                        tctoken: {
                            [tcTokenJid]: {
                                token: Buffer.alloc(0),
                                ...currentEntry,
                                senderTimestamp: issueTimestamp
                            },
                            ...indexWrite
                        }
                    });
                })
                    .catch(err => {
                    logger.debug({ jid: destinationJid, err: err?.message }, 'fire-and-forget tctoken issuance failed');
                })
                    .finally(() => {
                    inFlightTcTokenIssuance.delete(tcTokenJid);
                });
            }
            // Add message to retry cache if enabled
            if (messageRetryManager && !participant) {
                messageRetryManager.addRecentMessage(destinationJid, msgId, message);
            }
        }, meId);
        return msgId;
    };
    const emitOwnMessage = (msg) => {
        if (!config.emitOwnEvents) {
            return;
        }
        process.nextTick(async () => {
            await messageMutex.mutex(() => upsertMessage(msg, 'append'));
        });
    };
    /**
     * Sends recent group messages to new members, like WhatsApp's "Send message history".
     *
     * Baileys keeps no message store, so the app passes the messages it has for the group.
     * The ones WA Web would share are picked (last 30 days, at most 100, supported types),
     * packed into a GroupHistory bundle, zlib compressed, encrypted and uploaded as
     * `group-history` media. The MessageHistoryBundle message goes to the receivers and my
     * other devices only, with pairwise sessions (WAWebSendGroupDirectJob). After the server
     * acknowledges it, a MessageHistoryNotice goes to the whole group.
     *
     * WhatsApp only lets admins send history, or every member when the group's
     * `memberShareGroupHistoryMode` is `all_member_share`.
     *
     * Baileys does not remember who already received the history: every call sends to
     * every receiver given. Apps that want to send it once per member track that
     * themselves, for example from the `historyReceivers` of sent and received
     * bundles and notices.
     */
    const sendGroupHistory = async (groupJid, receivers, messages, options = {}) => {
        if (!isJidGroup(groupJid)) {
            throw new HttpError('group history can only be sent to a group', { statusCode: 400 });
        }
        if (!receivers.length) {
            throw new HttpError('no history receivers given', { statusCode: 400 });
        }
        // WA Web names the receivers by their participant id, so a LID group gets LIDs
        const cachedMeta = cachedGroupMetadata ? await cachedGroupMetadata(groupJid) : undefined;
        const resolvesAll = participants => receivers.every(receiver => resolveGroupDirectRecipients([receiver], participants).length > 0);
        // a cache from before a receiver joined must not reject them, so an incomplete match reads the live roster
        const groupData = Array.isArray(cachedMeta?.participants) && resolvesAll(cachedMeta.participants)
            ? cachedMeta
            : await groupMetadata(groupJid);
        const historyReceivers = resolveGroupDirectRecipients(receivers, groupData?.participants || []);
        if (!historyReceivers.length) {
            throw new HttpError('none of the receivers is a participant of the group', { statusCode: 400 });
        }
        if (options.timeLimitSeconds !== undefined &&
            !(Number.isFinite(options.timeLimitSeconds) && options.timeLimitSeconds > 0)) {
            throw new HttpError('timeLimitSeconds must be a positive number', { statusCode: 400 });
        }
        // a longer window than WA Web's 30 days is not allowed; shorter ones share less
        const timeLimitSeconds = Math.min(options.timeLimitSeconds ?? GROUP_HISTORY_TIME_LIMIT_SECONDS, GROUP_HISTORY_TIME_LIMIT_SECONDS);
        const selectionNow = unixTimestampSeconds();
        const selected = selectGroupHistoryMessages(groupJid, messages, {
            now: selectionNow,
            limit: options.limit,
            timeLimitSeconds
        });
        if (!selected.length) {
            throw new HttpError('none of the messages can be shared as group history', { statusCode: 400 });
        }
        const pins = selectOutOfWindowPinnedMessages(groupJid, options.pinnedMessages || [], selected, {
            now: selectionNow,
            timeLimitSeconds
        });
        // only comments on bundled messages (in-window or pinned), so every imported comment has its parent
        const bundledById = new Map();
        for (const { key } of [...selected, ...pins]) {
            if (!key.id) continue;
            const sameId = bundledById.get(key.id);
            if (sameId) sameId.push(key);
            else bundledById.set(key.id, [key]);
        }
        const sameAuthor = (a, b) => a.fromMe || b.fromMe
            ? !!a.fromMe === !!b.fromMe
            : !!a.participant && areJidsSameUser(a.participant, b.participant || undefined);
        const hasBundledParent = (parent) => {
            const candidates = parent?.id ? bundledById.get(parent.id) : undefined;
            if (!parent || !candidates) return false;
            // a parent that names its author must match it; an ID-only parent may use the only candidate
            if (parent.fromMe || parent.participant) return candidates.some(key => sameAuthor(key, parent));
            return candidates.length === 1;
        };
        const comments = (options.commentMessages || []).filter(msg => !!msg.key?.id &&
            !!msg.key.remoteJid &&
            jidNormalizedUser(msg.key.remoteJid) === jidNormalizedUser(groupJid) &&
            !isExpiredDisappearingMessage(msg, selectionNow) &&
            hasBundledParent(msg.commentMetadata?.commentParentKey));
        // like the other inputs, the theme must belong to this group
        const theme = options.themeMessage?.key?.remoteJid &&
            jidNormalizedUser(options.themeMessage.key.remoteJid) === jidNormalizedUser(groupJid) &&
            !isExpiredDisappearingMessage(options.themeMessage, selectionNow)
            ? options.themeMessage
            : undefined;
        const pollLists = buildPollAddOptionLists(selected, options.pollAddOptionMessages || [], selectionNow);
        // receivers stop decoding past this many records, so a larger bundle would import nothing
        const recordCount = selected.length +
            pins.length +
            comments.length +
            (theme ? 1 : 0) +
            pollLists.reduce((total, list) => total + 1 + list.messages.length, 0);
        if (recordCount > GROUP_HISTORY_MAX_RECORDS) {
            throw new HttpError('group history bundle has too many records', { statusCode: 413 });
        }
        const encodedHistory = encodeGroupHistory({
            messages: selected.map(toGroupHistoryWebMessageInfo),
            ...(pins.length ? { outOfWindowPinnedMessages: pins.map(toGroupHistoryWebMessageInfo) } : {}),
            ...(comments.length ? { commentMessages: comments.map(toGroupHistoryWebMessageInfo) } : {}),
            ...(theme ? { themeMessage: toGroupHistoryWebMessageInfo(theme) } : {}),
            ...(pollLists.length ? { uncountedAssociatedMessageLists: pollLists } : {})
        });
        // receivers refuse bundles past these limits, so an oversized one is not uploaded at all
        if (encodedHistory.length > GROUP_HISTORY_MAX_INFLATED_BYTES) {
            throw new HttpError('group history bundle is too large', { statusCode: 413 });
        }
        const plaintext = compressGroupHistory(encodedHistory);
        // AES-CBC padding adds up to 16 bytes and the MAC 10
        if (plaintext.length + 26 > GROUP_HISTORY_MAX_DOWNLOAD_BYTES) {
            throw new HttpError('group history bundle is too large', { statusCode: 413 });
        }
        const { mediaKey, encFilePath, fileSha256, fileEncSha256 } = await encryptedStream(plaintext, 'group-history', {
            logger
        });
        let directPath;
        try {
            // a message whose timer ran out while the bundle was built must not be uploaded
            const uploadNow = unixTimestampSeconds();
            const bundledRecords = [
                ...selected,
                ...pins,
                ...comments,
                ...(theme ? [theme] : []),
                ...pollLists.flatMap(list => list.messages)
            ];
            if (bundledRecords.some(msg => isExpiredDisappearingMessage(msg, uploadNow))) {
                throw new HttpError('a bundled message expired while the bundle was built', { statusCode: 409 });
            }
            ({ directPath } = await waUploadToServer(encFilePath, {
                mediaType: 'group-history',
                fileEncSha256B64: fileEncSha256.toString('base64'),
                timeoutMs: options.mediaUploadTimeoutMs
            }));
        }
        finally {
            await unlink(encFilePath).catch(() => { });
        }
        // the bundle has no field for a full URL, so an upload without a direct path cannot be downloaded
        if (!directPath) {
            throw new HttpError('group history upload returned no direct path', { statusCode: 502 });
        }
        const metadata = {
            historyReceivers,
            // the timestamp of the oldest bundled message
            oldestMessageTimestampInWindow: toNumber(selected[selected.length - 1].messageTimestamp),
            messageCount: selected.length
        };
        const userJid = authState.creds.me.id;
        const bundleSecret = randomBytes(32);
        const reportingNode = buildGroupHistoryReportingNode(generateGroupHistoryReportingTokens(encodedHistory, bundleSecret, jidNormalizedUser(authState.creds.me?.lid || userJid), groupJid));
        const bundle = generateWAMessageFromContent(groupJid, {
            messageHistoryBundle: {
                mimetype: GROUP_HISTORY_MIMETYPE,
                fileSha256,
                fileEncSha256,
                mediaKey,
                directPath,
                mediaKeyTimestamp: unixTimestampSeconds(),
                messageHistoryMetadata: metadata
            },
            messageContextInfo: { messageSecret: bundleSecret }
        }, { userJid });
        const sendNotice = options.sendNotice !== false;
        // WAWebSendHistoryBundleAction: the notice only follows an acknowledged bundle, so the
        // send waits for this stanza's own ack (an error ack rejects) before the notice goes out
        await relayMessage(groupJid, bundle.message, {
            messageId: bundle.key.id,
            groupDirectReceivers: historyReceivers,
            additionalNodes: reportingNode ? [reportingNode] : undefined,
            awaitServerAck: sendNotice
        });
        if (sendNotice) {
            // relayMessage returned after the server acked the bundle
            bundle.status = proto.WebMessageInfo.Status.SERVER_ACK;
        }
        emitOwnMessage(bundle);
        const result = { bundle, sharedMessageKeys: selected.map(msg => msg.key) };
        if (!sendNotice) {
            return result;
        }
        const notice = generateWAMessageFromContent(groupJid, { messageHistoryNotice: { messageHistoryMetadata: metadata } }, { userJid });
        try {
            // the notice is a sender-key group send, so it takes the group relay lock like any other
            await relayMessage(groupJid, notice.message, { messageId: notice.key.id });
        }
        catch (err) {
            // the bundle is already delivered; report the notice failure without losing the result
            logger.warn({ err, group: groupJid, bundle: bundle.key.id }, 'failed to send the group history notice');
            result.noticeError = err instanceof Error ? err : new Error(String(err));
            return result;
        }
        emitOwnMessage(notice);
        result.notice = notice;
        return result;
    };
    const getMessageType = (message) => {
        if (!message)
            return 'text';
        if (message.reactionMessage || message.encReactionMessage) {
            return 'reaction';
        }
        if (message.pollCreationMessage ||
            message.pollCreationMessageV2 ||
            message.pollCreationMessageV3 ||
            message.pollCreationMessageV5 ||
            message.pollCreationMessageV6 ||
            message.pollUpdateMessage) {
            return 'poll';
        }
        if (message.eventMessage) {
            return 'event';
        }
        if (getMediaType(message) !== '') {
            return 'media';
        }
        return 'text';
    };
    const getMediaType = (message) => {
        if (message.imageMessage) {
            return 'image';
        }
        else if (message.videoMessage) {
            return message.videoMessage.gifPlayback ? 'gif' : 'video';
        }
        else if (message.stickerMessage) {
            const sticker = message.stickerMessage;
            if (sticker.isLottie)
                return '1p_sticker';
            if (sticker.isAvatar)
                return 'avatar_sticker';
            if (sticker.isAiSticker)
                return 'genai_sticker';
            return 'sticker';
        }
        else if (message.audioMessage) {
            return message.audioMessage.ptt ? 'ptt' : 'audio';
        }
        else if (message.albumMessage) {
            return 'collection';
        }
        else if (message.contactMessage) {
            return 'vcard';
        }
        else if (message.documentMessage) {
            return 'document';
        }
        else if (message.contactsArrayMessage) {
            return 'contact_array';
        }
        else if (message.liveLocationMessage) {
            return 'livelocation';
        }
        else if (message.stickerPackMessage) {
            return 'sticker_pack';
        }
        else if (message.listMessage) {
            return 'list';
        }
        else if (message.listResponseMessage) {
            return 'list_response';
        }
        else if (message.buttonsResponseMessage) {
            return 'buttons_response';
        }
        else if (message.orderMessage) {
            return 'order';
        }
        else if (message.productMessage) {
            return 'product';
        }
        else if (message.interactiveResponseMessage) {
            return 'native_flow_response';
        }
        else if (message.extendedTextMessage?.matchedText || message.groupInviteMessage) {
            return 'url';
        }
        // Lia@Note 02-02-26 --- Add more message type here
        else if ((message.extendedTextMessage?.text || message.conversation || '').includes('://wa.me/c/')) {
            return 'cataloglink';
        }
        else if ((message.extendedTextMessage?.text || message.conversation || '').includes('://wa.me/p/')) {
            return 'productlink';
        }
        return '';
    };
    const issuePrivacyTokens = async (jids, timestamp) => {
        const t = (timestamp ?? unixTimestampSeconds()).toString();
        const result = await query({
            tag: 'iq',
            attrs: {
                to: S_WHATSAPP_NET,
                type: 'set',
                xmlns: 'privacy'
            },
            content: [
                {
                    tag: 'tokens',
                    attrs: {},
                    content: jids.map(jid => ({
                        tag: 'token',
                        attrs: {
                            jid: jidNormalizedUser(jid),
                            t,
                            type: 'trusted_contact'
                        }
                    }))
                }
            ]
        });
        return result;
    };
    const waUploadToServer = getWAUploadToServer(config, refreshMediaConn);
    const waitForMsgMediaUpdate = bindWaitForEvent(ev, 'messages.media-update');
    registerSocketEndHandler(() => {
        if (!config.userDevicesCache && userDevicesCache.close) {
            userDevicesCache.close();
        }
        if (!config.scheduledMessageCache && scheduledMessageCache.close) {
            scheduledMessageCache.close();
        }
        mediaConn = undefined;
        if (messageRetryManager) {
            messageRetryManager.clear();
        }
    });
    /** Sends the mention notices of a status to the mentioned users/groups */
    const sendStatusMentionNotices = async (statusKey, targets) => {
        const userJid = authState.creds.me.id;
        const results = await Promise.allSettled(targets.map(async target => {
            const notice = generateWAMessageFromContent(target, generateStatusMentionMessage(statusKey, target), {
                userJid
            });
            await relayMessage(target, notice.message, {
                messageId: notice.key.id,
                additionalNodes: [{ tag: 'meta', attrs: getStatusMentionMetaAttrs(target) }]
            });
        }));
        results.forEach((result, index) => {
            if (result.status === 'rejected') {
                logger.warn({ err: result.reason, target: targets[index], statusId: statusKey.id }, 'failed to send status mention');
            }
        });
    };
    return {
        ...sock,
        userDevicesCache,
        devicesMutex,
        issuePrivacyTokens,
        assertSessions,
        relayMessage,
        sendGroupHistory,
        sendReceipt,
        sendReceipts,
        readMessages,
        refreshMediaConn,
        // Function (not getter) so the spread in chats.ts preserves the live closure binding.
        getMediaHost: () => mediaHost,
        waUploadToServer,
        fetchPrivacySettings,
        sendPeerDataOperationMessage,
        createParticipantNodes,
        getUSyncDevices,
        messageRetryManager,
        scheduledMessageCache,
        unscheduleMessage,
        updateMemberLabel,
        updateMediaMessage: async (message) => {
            const content = assertMediaContent(message.message);
            const mediaKey = content.mediaKey;
            const meId = authState.creds.me.id;
            const node = encryptMediaRetryRequest(message.key, mediaKey, meId);
            let error = undefined;
            await Promise.all([
                sendNode(node),
                waitForMsgMediaUpdate(async (update) => {
                    const result = update.find(c => c.key.id === message.key.id);
                    if (result) {
                        if (result.error) {
                            error = result.error;
                        }
                        else {
                            try {
                                const media = decryptMediaRetryData(result.media, mediaKey, result.key.id);
                                if (media.result !== proto.MediaRetryNotification.ResultType.SUCCESS) {
                                    const resultStr = proto.MediaRetryNotification.ResultType[media.result];
                                    throw new HttpError(`Media re-upload failed by device (${resultStr})`, {
                                        data: media,
                                        statusCode: getStatusCodeForMediaRetry(media.result) || 404
                                    });
                                }
                                content.directPath = media.directPath;
                                content.url = getUrlFromDirectPath(content.directPath, mediaHost);
                                logger.debug({ directPath: media.directPath, key: result.key }, 'media update successful');
                            }
                            catch (err) {
                                error = err;
                            }
                        }
                        return true;
                    }
                })
            ]);
            if (error) {
                throw error;
            }
            ev.emit('messages.update', [{ key: message.key, update: { message: message.message } }]);
            return message;
        },
        // Lia@Changes 30-01-26 --- Add support for modifying additionalNodes and additionalAttributes using "options" in sendMessage()
        sendMessage: async (jid, content, options = {}) => {
            var _a;
            const userJid = authState.creds.me.id;
            // Lia@Changes 13-03-26 --- Add status mentions!
            if (Array.isArray(jid)) {
                const { delayMs = 1500 } = options;
                const allUsers = new Set();
                const fullMsg = await generateWAMessage('status@broadcast', content, {
                    logger,
                    userJid,
                    upload: waUploadToServer,
                    mediaCache: config.mediaCache,
                    options: config.options,
                    ...options,
                    messageId: generateMessageIDV2(userJid)
                });
                for (const id of jid) {
                    if (isJidGroup(id)) {
                        try {
                            const groupData = (cachedGroupMetadata ? await cachedGroupMetadata(id) : null) || await groupMetadata(id);
                            for (const participant of groupData.participants) {
                                if (allUsers.has(participant.id))
                                    continue;
                                allUsers.add(participant.id);
                            }
                        }
                        catch (error) {
                            logger.error(`Error getting metadata group from ${id}: ${error}`);
                        }
                    }
                    else if (!allUsers.has(id)) {
                        allUsers.add(id);
                    }
                }
                await relayMessage('status@broadcast', fullMsg.message, {
                    messageId: fullMsg.key.id,
                    statusJidList: Array.from(allUsers),
                    additionalNodes: [
                        {
                            tag: 'meta',
                            attrs: {},
                            content: [
                                {
                                    tag: 'mentioned_users',
                                    attrs: {},
                                    content: jid.map(id => ({
                                        tag: 'to',
                                        attrs: { jid: id },
                                        content: undefined
                                    }))
                                }
                            ]
                        }
                    ]
                });
                if (config.emitOwnEvents) {
                    process.nextTick(async () => {
                        await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'));
                    });
                }
                for (const id of jid) {
                    const isGroup = isJidGroup(id);
                    const sendType = isGroup ? 'groupStatusMentionMessage' : 'statusMentionMessage';
                    const mentionMsg = generateWAMessageFromContent(id, {
                        messageContextInfo: {
                            messageSecret: randomBytes(32)
                        },
                        [sendType]: {
                            message: {
                                protocolMessage: {
                                    key: fullMsg.key,
                                    type: 25
                                }
                            }
                        }
                    }, {
                        userJid
                    });
                    await relayMessage(id, mentionMsg.message, {
                        additionalNodes: [
                            {
                                tag: 'meta',
                                attrs: isGroup ?
                                    { is_group_status_mention: 'true' } :
                                    { is_status_mention: 'true' },
                                content: undefined
                            }
                        ]
                    });
                    if (config.emitOwnEvents) {
                        process.nextTick(async () => {
                            await messageMutex.mutex(() => upsertMessage(mentionMsg, 'append'));
                        });
                    }
                    await delay(delayMs);
                }
                return fullMsg;
            }
            else if ('disappearingMessagesInChat' in content && isJidGroup(jid)) {
                if (options.scheduledTimestamp !== undefined) {
                    throw new HttpError('A group setting change cannot be scheduled', { statusCode: 400 });
                }
                const { disappearingMessagesInChat } = content;
                const value = typeof disappearingMessagesInChat === 'boolean'
                    ? disappearingMessagesInChat
                        ? WA_DEFAULT_EPHEMERAL
                        : 0
                    : disappearingMessagesInChat;
                await groupToggleEphemeral(jid, value);
            }
            else {
                // Baileys 7.2 association: link an HD copy, poll option image or album child to a parent message
                const { associationType, parentKey } = resolveMessageAssociation({
                    association: 'association' in content ? content.association : undefined,
                    albumParentKey: 'albumParentKey' in content ? content.albumParentKey : undefined,
                    content,
                    options,
                    jid
                });
                // a child only goes out after its parent was acknowledged; album children have always been sent right away
                if (associationType !== undefined &&
                    associationType !== AssociationType.MEDIA_ALBUM &&
                    parentKey?.id &&
                    parentKey.fromMe !== false) {
                    await waitForParentAck(parentKey.remoteJid ?? jid, parentKey.id);
                }
                const scheduledTimestamp = options.scheduledTimestamp === undefined ? undefined : toScheduledSeconds(options.scheduledTimestamp);
                if (options.scheduledTimestamp !== undefined) {
                    if (!scheduledTimestamp) {
                        throw new HttpError('scheduledTimestamp must be a Date or a time in unix seconds', { statusCode: 400 });
                    }
                    if (scheduledTimestamp <= unixTimestampSeconds()) {
                        throw new HttpError('A message can only be scheduled for a time in the future', { statusCode: 400 });
                    }
                    // WAWebIsScheduledMessagesAvailableForChat: not channels, bots, status or broadcasts
                    if (!(isPnUser(jid) || isLidUser(jid) || isJidGroup(jid)) || isJidBot(jid)) {
                        throw new HttpError('Messages can only be scheduled in individual chats and groups', { statusCode: 400 });
                    }
                    if ('delete' in content ||
                        'edit' in content ||
                        associationType !== undefined ||
                        parentKey ||
                        options.statusMentions?.length ||
                        options.groupStatus) {
                        throw new HttpError('Edits, deletes, associations and statuses cannot be scheduled', { statusCode: 400 });
                    }
                }
                const fullMsg = await generateWAMessage(jid, content, {
                    logger,
                    userJid,
                    getUrlInfo: text => getUrlInfo(text, {
                        thumbnailWidth: linkPreviewImageThumbnailWidth,
                        fetchOpts: {
                            timeout: 3000,
                            ...(httpRequestOptions || {})
                        },
                        logger,
                        uploadImage: generateHighQualityLinkPreview ? waUploadToServer : undefined
                    }),
                    //TODO: CACHE
                    getProfilePicUrl: sock.profilePictureUrl,
                    getCallLink: sock.createCallLink,
                    upload: waUploadToServer,
                    mediaCache: config.mediaCache,
                    options: config.options,
                    ...options,
                    messageId: generateMessageIDV2(userJid)
                });
                const isNewsletter = isJidNewsletter(jid);
                const isEventMsg = 'event' in content && !!content.event;
                const isDeleteMsg = 'delete' in content && !!content.delete;
                const isEditMsg = 'edit' in content && !!content.edit;
                let sendLateEditAsNew = false;
                if (isEditMsg) {
                    // WhatsApp only applies edits within the edit window of the parent. A late edit
                    // shows a placeholder for the recipient, so warn, refuse, or send it as a new message.
                    const parent = await messageSecretStore.get(content.edit);
                    const nowS = unixTimestampSeconds();
                    if (parent?.timestampS && editOutsideWindow(parent.timestampS, nowS)) {
                        const detail = { parentId: content.edit?.id, ageSeconds: nowS - parent.timestampS, windowSeconds: MESSAGE_EDIT_WINDOW_SECONDS };
                        const fallback = config.lateEditFallback ?? (config.rejectLateEdits ? 'reject' : 'warn');
                        if (fallback === 'reject') {
                            throw new HttpError('Message is older than the WhatsApp edit window', { statusCode: 400, data: detail });
                        }
                        if (fallback === 'send') {
                            sendLateEditAsNew = true;
                        }
                        logger.warn({ ...detail, fallback }, 'editing a message older than the WhatsApp edit window; clients may show a placeholder');
                    }
                }
                if (sendLateEditAsNew) {
                    // the client cannot apply the edit any more: deliver the new content as a normal message
                    const edited = fullMsg.message?.protocolMessage?.editedMessage;
                    if (edited) {
                        fullMsg.message = edited;
                    }
                    else {
                        sendLateEditAsNew = false;
                    }
                }
                const isPinMsg = 'pin' in content && !!content.pin;
                const isKeepMsg = 'keep' in content && !!content.keep;
                const isPollMsg = 'poll' in content && !!content.poll;
                const isQuizMsg = 'poll' in content && !!content.poll.pollType;
                const isAiMsg = 'ai' in content && !!content.ai;
                const isNeedBizAttrs = 'secureMetaServiceLabel' in content && !!content.secureMetaServiceLabel;
                // channel posts are edited or deleted through the channel mutation path, addressing the original post
                const newsletterTarget = isNewsletter && (isDeleteMsg || isEditMsg)
                    ? (isDeleteMsg ? content.delete : content.edit)
                    : undefined;
                const newsletterTargetId = newsletterTarget && typeof newsletterTarget === 'object' ? newsletterTarget.id : undefined;
                if (newsletterTarget && typeof newsletterTarget === 'object') {
                    const targetJid = newsletterTarget.remoteJid;
                    if (typeof targetJid === 'string' && jidNormalizedUser(targetJid) !== jidNormalizedUser(jid)) {
                        throw new HttpError('Channel mutation key must match the destination channel', { statusCode: 400 });
                    }
                    if (!newsletterTargetId) {
                        throw new HttpError('Channel edits and deletes require the original message ID', { statusCode: 400 });
                    }
                }
                if (newsletterTargetId) {
                    const mutationPayload = isDeleteMsg ? {} : fullMsg.message?.protocolMessage?.editedMessage;
                    if (!mutationPayload) {
                        throw new HttpError('Channel edits require the edited message', { statusCode: 400 });
                    }
                    // The channel RPC addresses the original client ID and carries the edited payload directly.
                    await relayMessage(jid, mutationPayload, {
                        messageId: newsletterTargetId,
                        newsletterSubscriberOnly: options.newsletterSubscriberOnly,
                        newsletterMutation: isDeleteMsg ? 'revoke' : 'edit'
                    });
                    if (config.emitOwnEvents) {
                        process.nextTick(async () => {
                            await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'));
                        });
                    }
                    return fullMsg;
                }
                if (associationType !== undefined && parentKey) {
                    associateMessage(fullMsg, associationType, parentKey, isNewsletter && (isDeleteMsg || isEditMsg), jid);
                }
                const additionalAttributes = options.additionalAttributes || {};
                const additionalNodes = options.additionalNodes || [];
                // status mentions ride on the status stanza as <meta><to jid=.../></meta>
                const statusMentions = [...new Set(options.statusMentions ?? [])];
                if (statusMentions.length) {
                    if (!isJidStatusBroadcast(jid)) {
                        throw new HttpError('Status mentions can only be sent with a status@broadcast status', { statusCode: 400 });
                    }
                    const invalid = statusMentions.filter(target => !isJidGroup(target) && !isPnUser(target) && !isLidUser(target));
                    if (invalid.length) {
                        throw new HttpError(`Status mentions must be user or group JIDs: ${invalid.join(', ')}`, { statusCode: 400 });
                    }
                    if (statusMentions.length > MAX_STATUS_MENTIONS) {
                        throw new HttpError(`A status can mention at most ${MAX_STATUS_MENTIONS} users or groups`, { statusCode: 400 });
                    }
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {},
                        content: statusMentions.map(target => ({ tag: 'to', attrs: { jid: target } }))
                    });
                }
                // required for delete
                if (isDeleteMsg || isKeepMsg) {
                    // if the chat is a group, and I am not the author, then delete the message as an admin
                    if (isJidGroup(content.delete?.remoteJid) && !content.delete?.fromMe) {
                        additionalAttributes.edit = '8';
                    }
                    else {
                        additionalAttributes.edit = '7';
                    }
                }
                else if (isEditMsg && !sendLateEditAsNew) {
                    additionalAttributes.edit = isNewsletter ? '3' : '1';
                }
                else if (isPinMsg) {
                    additionalAttributes.edit = '2';
                }
                else if (isPollMsg) {
                    if (!isNewsletter && isQuizMsg) {
                        throw new HttpError('Quiz are only allowed for newsletter', { statusCode: 400 });
                    }
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {
                            // Lia@Note 08-02-26 --- Still a hypothesis regarding PollResult ༎ຶ⁠‿⁠༎ຶ
                            polltype: isQuizMsg ? 'quiz_creation' : 'creation',
                            contenttype: isPollMsg && isNewsletter ? 'text' : undefined
                        },
                        content: undefined
                    });
                }
                else if (isEventMsg) {
                    additionalNodes.push({
                        tag: 'meta',
                        attrs: {
                            event_type: 'creation'
                        },
                        content: undefined
                    });
                }
                // Lia@Changes 30-01-26 --- Add support for AI label in message when "ai" is true, but works only in private chat
                else if (isAiMsg) {
                    if (!(isPnUser(jid) || isLidUser(jid))) {
                        throw new HttpError('AI icon on message are only allowed in private chat', { statusCode: 400 });
                    }
                    if ('messageContextInfo' in fullMsg.message && !!fullMsg.message.messageContextInfo) {
                        fullMsg.message.messageContextInfo.supportPayload = BIZ_BOT_SUPPORT_PAYLOAD;
                    }
                    ;
                    additionalNodes.push({
                        tag: 'bot',
                        attrs: {
                            biz_bot: '1'
                        },
                        content: undefined
                    });
                    delete content.ai;
                }
                let scheduled;
                let encMediaType;
                if (scheduledTimestamp) {
                    const reason = getUnschedulableReason(fullMsg.message);
                    if (reason) {
                        throw new HttpError(`This message cannot be scheduled: ${reason}`, { statusCode: 400 });
                    }
                    // WAWebScheduledMsgSenderJob.maybeWrapScheduledMessageForSend: the stanza keeps the type and
                    // mediatype of the message inside, and the key goes in <meta type="scheduled_message">
                    const original = fullMsg.message;
                    scheduled = encryptScheduledMessage(original);
                    additionalAttributes.type = getMessageType(original);
                    encMediaType = getEncMediaType(original);
                    additionalNodes.push(buildScheduledMessageMetaNode(scheduled.revealKeyId, {
                        scheduledTimestamp,
                        revealKey: scheduled.revealKey
                    }));
                    fullMsg.message = scheduled.wrapped;
                    // stored before the send, so a post that arrives with the ack finds it
                    await rememberScheduledMessage(fullMsg.key, scheduled, scheduledTimestamp);
                }
                try {
                    await relayMessage(jid, fullMsg.message, {
                        messageId: fullMsg.key.id,
                        useCachedGroupMetadata: options.useCachedGroupMetadata,
                        addBizAttributes: isNeedBizAttrs,
                        statusJidList: options.statusJidList,
                        additionalAttributes,
                        additionalNodes,
                        newsletterSubscriberOnly: options.newsletterSubscriberOnly,
                        // a scheduled message is accepted only once the server acks it
                        ...(scheduled ? { awaitServerAck: true, encMediaType } : {})
                    });
                }
                catch (error) {
                    // keep the record when the outcome is unknown (timeout, lost connection), so a later post still matches
                    const statusCode = error instanceof HttpError ? error.output.statusCode : undefined;
                    if (scheduled &&
                        statusCode !== DisconnectReason.timedOut &&
                        statusCode !== DisconnectReason.connectionClosed) {
                        await forgetScheduledMessage(fullMsg.key, scheduled.revealKeyId);
                    }
                    if (scheduled && error instanceof HttpError && error.output.statusCode === SCHEDULED_MESSAGE_LIMIT_NACK_CODE) {
                        throw new HttpError('This chat already has as many scheduled messages as WhatsApp allows', {
                            statusCode: SCHEDULED_MESSAGE_LIMIT_NACK_CODE,
                            data: { key: fullMsg.key }
                        });
                    }
                    throw error;
                }
                if (config.emitOwnEvents) {
                    process.nextTick(async () => {
                        await messageMutex.mutex(() => upsertMessage(fullMsg, 'append'));
                    });
                }
                if (statusMentions.length) {
                    await sendStatusMentionNotices(fullMsg.key, statusMentions);
                }
                // Lia@Changes 31-01-26 --- Add support for album messages
                // Lia@Note 06-02-26 --- Refactored to reduce high RSS usage (⁠╥⁠﹏⁠╥⁠)
                if ('album' in content) {
                    const { delayMs = 1500 } = options;
                    for (const albumMedia of content.album) {
                        const albumMsg = await generateWAMessage(jid, albumMedia, {
                            logger,
                            userJid,
                            upload: waUploadToServer,
                            mediaCache: config.mediaCache,
                            options: config.options,
                            ...options,
                            messageId: generateMessageIDV2(userJid)
                        });
                        if (!hasValidAlbumMedia(normalizeMessageContent(albumMsg.message))) {
                            throw new HttpError('Invalid message type for album', { statusCode: 400 });
                        }
                        (_a = albumMsg.message).messageContextInfo || (_a.messageContextInfo = {});
                        albumMsg.message.messageContextInfo.messageAssociation = {
                            parentMessageKey: fullMsg.key,
                            associationType: AssociationType.MEDIA_ALBUM
                        };
                        await relayMessage(jid, albumMsg.message, {
                            messageId: albumMsg.key.id,
                            useCachedGroupMetadata: options.useCachedGroupMetadata,
                            addBizAttributes: isNeedBizAttrs,
                            statusJidList: options.statusJidList,
                            additionalAttributes,
                            additionalNodes
                        });
                        if (config.emitOwnEvents) {
                            process.nextTick(async () => {
                                await messageMutex.mutex(() => upsertMessage(albumMsg, 'append'));
                            });
                        }
                        await delay(delayMs);
                    }
                }
                return fullMsg;
            }
        }
    };
};
