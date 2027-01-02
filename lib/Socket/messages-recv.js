import { randomBytes } from 'node:crypto';
import { proto } from '../../WAProto/index.js';
import { HttpError, createCache } from '../Addon/index.js';
import { DEFAULT_CACHE_TTLS, INITIAL_PREKEY_COUNT, KEY_BUNDLE_TYPE, MIN_PREKEY_COUNT, PLACEHOLDER_MAX_AGE_SECONDS, STATUS_EXPIRY_SECONDS } from '../Defaults/index.js';
import { ReachoutTimelockEnforcementType, WAMessageStatus, WAMessageStubType } from '../Types/index.js';
import { ACCOUNT_RESTRICTED_TEXT, aesDecryptCTR, aesEncryptGCM, cleanMessage, Curve, decodeMediaRetryNode, decodeMessageNode, decryptMessageNode, delay, derivePairingCodeKey, encodeBigEndian, encodeSignedDeviceIdentity, extractAddressingContext, extractE2ESessionFromRetryReceipt, getCallStatusFromNode, getHistoryMsg, getNextPreKeys, getStatusFromReceiptType, handleIdentityChange, hkdf, mergeCallEvent, MISSING_KEYS_ERROR_TEXT, NACK_REASONS, NO_MESSAGE_FOUND_ERROR_TEXT, normalizeMessageContent, SERVER_ERROR_CODES, toNumber, unixTimestampSeconds, xmppPreKey, xmppSignedPreKey, isGroupStatusStanza, getStatusSessionScope } from '../Utils/index.js';
import { getBizNodeForMessage, isLegacyInteractiveMessage } from '../Utils/interactive-messages.js';
import { makeKeyedMutex, makeMutex } from '../Utils/make-mutex.js';
import { isOfflineNode, makeOfflineNodeProcessor } from '../Utils/offline-node-processor.js';
import { getChatId } from '../Utils/process-message.js';
import { getMessageKeyUsernames, getGroupMetadataUsernames } from '../Utils/username.js';
import { cancelledScheduledMessageCacheKey, decodeScheduledMessageRevealKey, decryptConditionalRevealMessage, orphanRevealKeyCacheKey, parseScheduledMessageMeta, pendingScheduledMessageCacheKey, sentScheduledMessageCacheKey } from '../Utils/scheduled-messages.js';
import { buildAckStanza } from '../Utils/stanza-ack.js';
import { buildMergedTcTokenIndexWrite, isTcTokenExpired, readTcTokenIndex, resolveIssuanceJid, resolveTcTokenJid, storeTcTokensFromIqResult, TC_TOKEN_INDEX_KEY } from '../Utils/tc-token-utils.js';
import { areJidsSameUser, binaryNodeToString, getAllBinaryNodeChildren, getBinaryNodeChild, getBinaryNodeChildBuffer, getBinaryNodeChildren, getBinaryNodeChildString, getBinaryNodeChildUInt, isHostedLidUser, isJidGroup, isJidNewsletter, isJidStatusBroadcast, isLidUser, isPnUser, jidDecode, jidNormalizedUser, S_WHATSAPP_NET } from '../WABinary/index.js';
import { extractGroupMetadata } from './groups.js';
import { makeMessagesSocket } from './messages-send.js';
const ENFORCEMENT_TYPE_VALUES = new Set(Object.values(ReachoutTimelockEnforcementType));
function isValidEnforcementType(value) {
    return typeof value === 'string' && ENFORCEMENT_TYPE_VALUES.has(value);
}
export const makeMessagesRecvSocket = (config) => {
    const { logger, retryRequestDelayMs, maxMsgRetryCount, getMessage, shouldIgnoreJid, enableAutoSessionRecreation, getStatusSessionMode } = config;
    const sock = makeMessagesSocket(config);
    const { userDevicesCache, devicesMutex, ev, authState, ws, messageMutex, notificationMutex, receiptMutex, signalRepository, query, upsertMessage, resyncAppState, onUnexpectedError, assertSessions, sendNode, relayMessage, sendReceipt, uploadPreKeys, sendPeerDataOperationMessage, messageRetryManager, registerSocketEndHandler, issuePrivacyTokens, fetchAccountReachoutTimelock, placeholderResendCache, messageSecretStore, learnUsernames, getUsername, applySyncedOwnUsername, scheduledMessageCache } = sock;
    const getLIDForPN = signalRepository.lidMapping.getLIDForPN.bind(signalRepository.lidMapping);
    const getPNForLID = signalRepository.lidMapping.getPNForLID?.bind(signalRepository.lidMapping);
    /** this mutex ensures that each retryRequest will wait for the previous one to finish */
    const retryMutex = makeMutex();
    /**
     * Per-(msgId, participant) lock for the msgRetryCache read-modify-write.
     * `sendRetryRequest` and `updateSendMessageAgainCount` both mutate the same
     * keys from different paths, so a plain get -> +1 -> set loses increments.
     */
    const retryLocks = makeKeyedMutex();
    const retryLockKey = (msgId, participant) => `${msgId}:${participant}`;
    /** serializes the check-and-store of a scheduled message and its reveal key, keyed by reveal key id */
    const scheduledMessageLocks = makeKeyedMutex();
    const incrementRetryAndGet = async (msgId, participant) => {
        return retryLocks.mutex(retryLockKey(msgId, participant), async () => {
            const key = `${msgId}:${participant}`;
            const next = ((await msgRetryCache.get(key)) || 0) + 1;
            await msgRetryCache.set(key, next);
            return next;
        });
    };
    const msgRetryCache = config.msgRetryCounterCache ||
        createCache({
            ttl: DEFAULT_CACHE_TTLS.MSG_RETRY // 1 hour
        });
    const callOfferCache = config.callOfferCache ||
        createCache({
            ttl: DEFAULT_CACHE_TTLS.CALL_OFFER // 5 mins
        });
    /**
     * Per-call-id lock so call events for one call are cached and emitted in
     * the order they arrive, even when an offer awaits its mapping write.
     */
    const callLocks = makeKeyedMutex();
    // Debounce identity-change session refreshes per JID to avoid bursts
    const identityAssertDebounce = createCache({ ttl: 5 });
    const pHashMismatchDebounce = createCache({
        ttl: DEFAULT_CACHE_TTLS.MSG_RETRY // 1 hour
    });
    let sendActiveReceipts = false;
    const fetchMessageHistory = async (count, oldestMsgKey, oldestMsgTimestamp) => {
        if (!authState.creds.me?.id) {
            throw new HttpError('Not authenticated');
        }
        const pdoMessage = {
            historySyncOnDemandRequest: {
                chatJid: oldestMsgKey.remoteJid,
                oldestMsgFromMe: oldestMsgKey.fromMe,
                oldestMsgId: oldestMsgKey.id,
                oldestMsgTimestampMs: oldestMsgTimestamp,
                onDemandMsgCount: count
            },
            peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.HISTORY_SYNC_ON_DEMAND
        };
        return sendPeerDataOperationMessage(pdoMessage);
    };
    const requestPlaceholderResend = async (messageKey, msgData) => {
        if (!authState.creds.me?.id) {
            throw new HttpError('Not authenticated');
        }
        if (await placeholderResendCache.get(messageKey?.id)) {
            logger.debug({ messageKey }, 'already requested resend');
            return;
        }
        else {
            // Store original message data so PDO response handler can preserve
            // metadata (LID details, timestamps, etc.) that the phone may omit
            await placeholderResendCache.set(messageKey?.id, msgData || true);
        }
        await delay(2000);
        if (!(await placeholderResendCache.get(messageKey?.id))) {
            logger.debug({ messageKey }, 'message received while resend requested');
            return 'RESOLVED';
        }
        const pdoMessage = {
            placeholderMessageResendRequest: [
                {
                    messageKey
                }
            ],
            peerDataOperationRequestType: proto.Message.PeerDataOperationRequestType.PLACEHOLDER_MESSAGE_RESEND
        };
        setTimeout(async () => {
            if (await placeholderResendCache.get(messageKey?.id)) {
                logger.debug({ messageKey }, 'PDO message without response after 8 seconds. Phone possibly offline');
                await placeholderResendCache.del(messageKey?.id);
            }
        }, 8000);
        return sendPeerDataOperationMessage(pdoMessage);
    };
    const handleMexNotification = async (node) => {
        const updateNode = getBinaryNodeChild(node, 'update');
        if (updateNode) {
            const opName = updateNode.attrs?.op_name;
            if (!opName) {
                logger.warn({ node: binaryNodeToString(node) }, 'mex notification missing op_name, fallback to legacy');
                await handleLegacyMexNewsletterNotification(node);
                return;
            }
            let mexResponse;
            try {
                mexResponse = JSON.parse(updateNode.content.toString());
            }
            catch (error) {
                logger.error({ err: error, opName }, 'failed to parse mex notification JSON');
                return;
            }
            if (mexResponse.errors?.length) {
                logger.warn({ errors: mexResponse.errors, opName }, 'mex notification has GQL errors');
                return;
            }
            const data = mexResponse.data;
            if (!data) {
                logger.warn({ opName }, 'mex notification has null data');
                return;
            }
            logger.debug({ opName }, 'processing mex notification');
            switch (opName) {
                case 'NotificationUserReachoutTimelockUpdate':
                    handleReachoutTimelockNotification(data);
                    break;
                case 'MessageCappingInfoNotification':
                    handleMessageCappingNotification(data);
                    break;
                // WAWebUsernameMexNotificationHandlers
                case 'UsernameSetNotification':
                case 'UsernameDeleteNotification':
                case 'AccountSyncUsernameNotification':
                case 'UsernameUpdateNotification':
                    await handleUsernameNotification(opName, data);
                    break;
                case 'NotificationScheduledMessageReveal':
                    await handleScheduledMessageReveal(data);
                    break;
                case 'NotificationScheduledMessagePost':
                    await handleScheduledMessagePost(data);
                    break;
                // newsletter ops still use the legacy <mex> child structure
                case 'NotificationNewsletterUpdate':
                case 'NotificationLinkedProfilesUpdates':
                case 'NotificationNewsletterAdminPromote':
                case 'NotificationNewsletterAdminDemote':
                case 'NotificationNewsletterUserSettingChange':
                case 'NotificationNewsletterJoin':
                case 'NotificationNewsletterLeave':
                case 'NotificationNewsletterStateChange':
                case 'NotificationNewsletterAdminMetadataUpdate':
                case 'NotificationNewsletterOwnerUpdate':
                case 'NotificationNewsletterAdminInviteRevoke':
                case 'NotificationNewsletterWamoSubStatusChange':
                case 'NotificationNewsletterBlockUser':
                case 'NotificationNewsletterPaidPartnership':
                case 'NotificationNewsletterMilestone':
                case 'NewsletterResponseStateUpdate':
                    await handleLegacyMexNewsletterNotification(node);
                    break;
                default:
                    logger.debug({ opName }, 'unhandled mex notification');
                    break;
            }
            return;
        }
        await handleLegacyMexNewsletterNotification(node);
    };
    const handleUsernameNotification = async (opName, data) => {
        switch (opName) {
            case 'UsernameSetNotification': {
                const payload = data.xwa2_notify_username_on_change;
                learnUsernames([{ id: payload?.lid, username: payload?.username }]);
                break;
            }
            case 'UsernameDeleteNotification': {
                const payload = data.xwa2_notify_username_delete;
                learnUsernames([{ id: payload?.lid, username: null }]);
                break;
            }
            case 'AccountSyncUsernameNotification': {
                // your own username changed on another device (WAWebMexUsernameAccountSyncNotificationHandler)
                const payload = data.xwa2_notify_wa_user;
                const me = authState.creds.me;
                if (!payload?.lid_jid || !me?.lid || !areJidsSameUser(payload.lid_jid, me.lid)) {
                    logger.warn('username account sync notification not for this account');
                    break;
                }
                if (!payload.username_info) {
                    await getUsername();
                    break;
                }
                const username = payload.username_info.username || null;
                learnUsernames([{ id: payload.lid_jid, username }]);
                await applySyncedOwnUsername(username);
                break;
            }
            default:
                // carries only a contact hash, which Baileys cannot match to a user
                logger.debug({ opName }, 'ignoring username notification');
        }
    };
    /**
     * A scheduled message arrives early as a `conditionalRevealMessage`, and its key comes later in a
     * reveal notification (WAWebConditionalRevealPreProcessor). If the key already came, the message is
     * decrypted now. Otherwise it is delivered as it is and kept until the key arrives.
     */
    const preProcessScheduledMessage = async (node, msg) => {
        const scheduled = msg.message?.conditionalRevealMessage;
        const revealKeyId = scheduled?.revealKeyId;
        if (!scheduled || !revealKeyId || !scheduled.encIv?.length || !scheduled.encPayload?.length) return;
        try {
            await scheduledMessageLocks.mutex(revealKeyId, () => storeOrRevealScheduledMessage(node, msg, scheduled, revealKeyId));
        }
        catch (error) {
            logger.warn({ error, key: msg.key }, 'failed to process scheduled message');
        }
    };
    const storeOrRevealScheduledMessage = async (node, msg, scheduled, revealKeyId) => {
        const outerMessageSecret = msg.message?.messageContextInfo?.messageSecret;
        const meta = parseScheduledMessageMeta(node);
        const stanzaMeta = meta?.revealKeyId === revealKeyId ? meta : undefined;
        // a key in the stanza means you scheduled it from your phone: it is shown once it is posted
        if (!stanzaMeta?.revealKey) {
            const orphanKey = await scheduledMessageCache.get(orphanRevealKeyCacheKey(revealKeyId));
            if (orphanKey) {
                try {
                    msg.message = decryptConditionalRevealMessage(scheduled, Buffer.from(orphanKey, 'base64'), outerMessageSecret);
                    await scheduledMessageCache.del(orphanRevealKeyCacheKey(revealKeyId));
                    logger.debug({ key: msg.key }, 'revealed scheduled message with a key that arrived first');
                    return;
                }
                catch (error) {
                    logger.warn({ error, key: msg.key }, 'failed to decrypt scheduled message with an early reveal key');
                }
            }
        }
        const pending = {
            key: { ...msg.key },
            pushName: msg.pushName,
            verifiedBizName: msg.verifiedBizName,
            encIv: Buffer.from(scheduled.encIv).toString('base64'),
            encPayload: Buffer.from(scheduled.encPayload).toString('base64'),
            ...(outerMessageSecret?.length ? { outerMessageSecret: Buffer.from(outerMessageSecret).toString('base64') } : {}),
            ...(stanzaMeta?.revealKey ? { revealKey: Buffer.from(stanzaMeta.revealKey).toString('base64') } : {}),
            scheduledTimestamp: stanzaMeta?.scheduledTimestamp || 0
        };
        await scheduledMessageCache.set(pendingScheduledMessageCacheKey(revealKeyId), pending);
    };
    /** Decrypts a held scheduled message and emits it with its original key */
    const revealScheduledMessage = async (revealKeyId, pending, revealKey, timestamp) => {
        let message;
        try {
            message = decryptConditionalRevealMessage({ encIv: Buffer.from(pending.encIv, 'base64'), encPayload: Buffer.from(pending.encPayload, 'base64') }, revealKey, pending.outerMessageSecret ? Buffer.from(pending.outerMessageSecret, 'base64') : undefined);
        }
        catch (error) {
            // WA Web drops a record it can't decrypt
            logger.warn({ error, key: pending.key }, 'failed to decrypt scheduled message');
            await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
            return;
        }
        const revealed = {
            key: pending.key,
            message,
            messageTimestamp: timestamp || unixTimestampSeconds(),
            ...(pending.pushName ? { pushName: pending.pushName } : {}),
            ...(pending.verifiedBizName ? { verifiedBizName: pending.verifiedBizName } : {})
        };
        // the placeholder already went through processMessage (unread count, chat, contact), so the
        // revealed copy replaces its content and moves the chat to the scheduled time
        await messageMutex.mutex(pending.key.remoteJid ?? '__no-chat__', async () => {
            // an unschedule handled after this reveal claimed the message (in the same chat mutex)
            const cancelledKey = cancelledScheduledMessageCacheKey(revealKeyId);
            if (await scheduledMessageCache.get(cancelledKey)) {
                await scheduledMessageCache.del(cancelledKey);
                logger.debug({ key: pending.key }, 'scheduled message was unscheduled before its reveal');
                return;
            }
            cleanMessage(revealed, authState.creds.me.id, authState.creds.me.lid || '');
            messageSecretStore.rememberMessages([revealed]);
            ev.emit('messages.upsert', { messages: [revealed], type: 'notify' });
            ev.emit('chats.update', [
                {
                    id: jidNormalizedUser(getChatId(revealed.key)),
                    conversationTimestamp: toNumber(revealed.messageTimestamp),
                    messages: [{ message: revealed }]
                }
            ]);
        });
        await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
    };
    /** WAWebScheduledMsgRevealNotificationHandler: the key arrives for someone else's scheduled message */
    const handleScheduledMessageReveal = async (data) => {
        const payload = data.xwa2_notify_scheduled_message_reveal;
        const revealKeyId = typeof payload?.rkid === 'string' ? payload.rkid : undefined;
        const revealKey = typeof payload?.rk === 'string' ? decodeScheduledMessageRevealKey(payload.rk) : undefined;
        if (!revealKeyId || !revealKey) {
            logger.warn('scheduled message reveal notification missing rkid or a valid rk');
            return;
        }
        const notificationChat = typeof payload?.chat_jid === 'string' ? payload.chat_jid : undefined;
        // claim the pending message under the lock, so a message being stored right now either sees the
        // orphan key or is found here. The chat mutex is taken after the lock is released.
        const pending = await scheduledMessageLocks.mutex(revealKeyId, async () => {
            const pending = await scheduledMessageCache.get(pendingScheduledMessageCacheKey(revealKeyId));
            if (!pending) {
                // the key can come before the message
                await scheduledMessageCache.set(orphanRevealKeyCacheKey(revealKeyId), Buffer.from(revealKey).toString('base64'));
                return;
            }
            // your own scheduled messages are shown by the post notification
            if (pending.revealKey) return;
            if (pending.key.fromMe || isIgnoredScheduledMessage(pending)) {
                await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
                return;
            }
            if (!(await isSameScheduledMessageChat(notificationChat, pending.key.remoteJid ?? undefined))) {
                logger.warn({ key: pending.key }, 'scheduled message reveal is for another chat, ignoring');
                return;
            }
            await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
            return pending;
        });
        if (!pending) return;
        await revealScheduledMessage(revealKeyId, pending, revealKey, toNumber(Number(payload?.st) || 0) || pending.scheduledTimestamp);
    };
    /** WAWebScheduledMsgPostNotificationHandler: a message you scheduled from your phone was posted, or failed */
    const handleScheduledMessagePost = async (data) => {
        const payload = data.xwa2_notify_scheduled_message_post;
        const revealKeyId = typeof payload?.rkid === 'string' ? payload.rkid : undefined;
        const status = typeof payload?.status === 'string' ? payload.status : undefined;
        if (!revealKeyId || !status) {
            logger.warn('scheduled message post notification missing rkid or status');
            return;
        }
        // under the lock, so a message being stored right now is found, and a posted message is claimed
        // before an unschedule can look for it
        const pending = await scheduledMessageLocks.mutex(revealKeyId, async () => {
            const pending = await scheduledMessageCache.get(pendingScheduledMessageCacheKey(revealKeyId));
            if (pending && status === 'SUCCESS' && pending.revealKey && !isIgnoredScheduledMessage(pending)) {
                await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
                if (pending.key.remoteJid && pending.key.id) {
                    await scheduledMessageCache.del(sentScheduledMessageCacheKey(pending.key.remoteJid, pending.key.id));
                }
            }
            return pending;
        });
        if (!pending) {
            logger.debug({ revealKeyId }, 'no scheduled message for post notification');
            return;
        }
        if (isIgnoredScheduledMessage(pending)) {
            await scheduledMessageCache.del(pendingScheduledMessageCacheKey(revealKeyId));
            return;
        }
        if (status !== 'SUCCESS') {
            logger.warn({ key: pending.key, status }, 'scheduled message failed to post');
            ev.emit('messages.update', [{ key: pending.key, update: { status: WAMessageStatus.ERROR } }]);
            return;
        }
        // WA Web keeps a record without a key
        if (!pending.revealKey) return;
        await revealScheduledMessage(revealKeyId, pending, Buffer.from(pending.revealKey, 'base64'), pending.scheduledTimestamp);
    };
    /** the reveal and post notifications come from the server, so the chat is checked here */
    const isIgnoredScheduledMessage = pending => !!pending.key.remoteJid && shouldIgnoreJid(pending.key.remoteJid) === true;
    /** WA Web compares users by LID, since one side can be a phone number */
    const isSameScheduledMessageChat = async (notificationChat, pendingChat) => {
        if (!pendingChat) return true;
        if (!notificationChat) return false;
        const a = jidNormalizedUser(notificationChat);
        const b = jidNormalizedUser(pendingChat);
        if (a === b) return true;
        const isUser = jid => isPnUser(jid) || isLidUser(jid);
        if (!isUser(a) || !isUser(b)) return false;
        const toLid = async jid => (isLidUser(jid) ? jid : await signalRepository.lidMapping.getLIDForPN(jid));
        const [lidA, lidB] = await Promise.all([toLid(a), toLid(b)]);
        return !!lidA && !!lidB && jidNormalizedUser(lidA) === jidNormalizedUser(lidB);
    };
    const handleReachoutTimelockNotification = (data) => {
        const payload = data.xwa2_notify_account_reachout_timelock;
        if (!payload) {
            logger.warn('reachout timelock notification missing payload');
            return;
        }
        if (!payload.is_active) {
            logger.info('reachout timelock restriction lifted');
            ev.emit('connection.update', {
                reachoutTimeLock: {
                    isActive: false,
                    enforcementType: ReachoutTimelockEnforcementType.DEFAULT
                }
            });
            return;
        }
        // WA Web defaults to now+60s when the server omits the expiry
        const timeEnforcementEnds = payload.time_enforcement_ends
            ? new Date(parseInt(payload.time_enforcement_ends, 10) * 1000)
            : new Date(Date.now() + 60000);
        const enforcementType = isValidEnforcementType(payload.enforcement_type)
            ? payload.enforcement_type
            : ReachoutTimelockEnforcementType.DEFAULT;
        logger.info({ enforcementType, timeEnforcementEnds }, 'reachout timelock restriction set');
        ev.emit('connection.update', {
            reachoutTimeLock: {
                isActive: true,
                timeEnforcementEnds,
                enforcementType
            }
        });
    };
    const handleMessageCappingNotification = (data) => {
        const payload = data.xwa2_notify_new_chat_messages_capping_info_update;
        if (!payload) {
            logger.warn('message capping notification missing payload');
            return;
        }
        logger.info({ payload }, 'received message capping update');
        ev.emit('message-capping.update', payload);
    };
    const handleLegacyMexNewsletterNotification = async (node) => {
        const mexNode = getBinaryNodeChild(node, 'mex');
        const updateNode = mexNode?.content ? null : getBinaryNodeChild(node, 'update') || getAllBinaryNodeChildren(node)[0];
        const payloadNode = mexNode?.content ? mexNode : updateNode;
        if (!payloadNode?.content) {
            logger.warn({ node: binaryNodeToString(node) }, 'invalid mex newsletter notification');
            return;
        }
        let data;
        try {
            const payloadContent = payloadNode.content;
            if (Array.isArray(payloadContent)) {
                logger.warn({ payloadNode }, 'invalid mex newsletter notification payload format');
                return;
            }
            const contentBuf = typeof payloadContent === 'string' ? Buffer.from(payloadContent, 'binary') : Buffer.from(payloadContent);
            data = JSON.parse(contentBuf.toString());
        }
        catch (error) {
            logger.error({ err: error, node: binaryNodeToString(node) }, 'failed to parse mex newsletter notification');
            return;
        }
        const operation = data?.operation ?? payloadNode?.attrs?.op_name;
        let updates = data?.updates;
        if (!updates) {
            const linkedProfiles = data?.data?.xwa2_notify_linked_profiles;
            if (linkedProfiles) {
                updates = [linkedProfiles];
            }
        }
        if (!updates || !operation) {
            logger.warn({ data }, 'invalid mex newsletter notification content');
            return;
        }
        logger.info({ operation, updates }, 'got mex newsletter notification');
        switch (operation) {
            case 'NotificationNewsletterUpdate':
                for (const update of updates) {
                    if (update.jid && update.settings && Object.keys(update.settings).length > 0) {
                        ev.emit('newsletter-settings.update', {
                            id: update.jid,
                            update: update.settings
                        });
                    }
                }
                break;
            case 'NotificationNewsletterAdminPromote':
                for (const update of updates) {
                    if (update.jid && update.user) {
                        ev.emit('newsletter-participants.update', {
                            id: update.jid,
                            author: node.attrs.from,
                            user: update.user,
                            new_role: 'ADMIN',
                            action: 'promote'
                        });
                    }
                }
                break;
            case 'NotificationLinkedProfilesUpdates':
                for (const update of updates) {
                    const lid = update?.jid;
                    const addedProfiles = Array.isArray(update?.added_profiles) ? update.added_profiles : [];
                    const mappings = [];
                    for (const profile of addedProfiles) {
                        const pn = typeof profile === 'string' ? profile : (profile?.pn ?? profile?.jid ?? null);
                        if (lid && pn) {
                            const mapping = { lid, pn };
                            ev.emit('lid-mapping.update', mapping);
                            mappings.push(mapping);
                        }
                    }
                    await signalRepository.lidMapping.storeLIDPNMappings(mappings);
                }
                break;
            default:
                logger.info({ operation, data }, 'unhandled mex newsletter notification');
                break;
        }
    };
    // Handles newsletter notifications
    const handleNewsletterNotification = async (node) => {
        if (!node?.attrs)
            return;
        const from = node.attrs.from;
        const children = getAllBinaryNodeChildren(node);
        const author = node.attrs.participant;
        for (const child of children) {
            logger.debug({ from, child }, 'got newsletter notification');
            switch (child.tag) {
                case 'reaction': {
                    const reactionUpdate = {
                        id: from,
                        server_id: child.attrs.message_id,
                        reaction: {
                            code: getBinaryNodeChildString(child, 'reaction'),
                            count: 1
                        }
                    };
                    ev.emit('newsletter.reaction', reactionUpdate);
                    break;
                }
                case 'view': {
                    const viewUpdate = {
                        id: from,
                        server_id: child.attrs.message_id,
                        count: parseInt(child.content?.toString() || '0', 10)
                    };
                    ev.emit('newsletter.view', viewUpdate);
                    break;
                }
                case 'participant': {
                    const participantUpdate = {
                        id: from,
                        author,
                        user: child.attrs.jid,
                        action: child.attrs.action,
                        new_role: child.attrs.role
                    };
                    ev.emit('newsletter-participants.update', participantUpdate);
                    break;
                }
                case 'update': {
                    const settingsNode = getBinaryNodeChild(child, 'settings');
                    if (settingsNode) {
                        const update = {};
                        const nameNode = getBinaryNodeChild(settingsNode, 'name');
                        if (nameNode?.content)
                            update.name = nameNode.content.toString();
                        const descriptionNode = getBinaryNodeChild(settingsNode, 'description');
                        if (descriptionNode?.content)
                            update.description = descriptionNode.content.toString();
                        ev.emit('newsletter-settings.update', {
                            id: from,
                            update
                        });
                    }
                    break;
                }
                case 'message': {
                    const plaintextNode = getBinaryNodeChild(child, 'plaintext');
                    if (plaintextNode?.content) {
                        try {
                            const contentBuf = typeof plaintextNode.content === 'string'
                                ? Buffer.from(plaintextNode.content, 'binary')
                                : Buffer.from(plaintextNode.content);
                            const messageProto = proto.Message.decode(contentBuf).toJSON();
                            const fullMessage = proto.WebMessageInfo.fromObject({
                                key: {
                                    remoteJid: from,
                                    id: child.attrs.message_id || child.attrs.server_id,
                                    fromMe: false // TODO: is this really true though
                                },
                                message: messageProto,
                                messageTimestamp: +child.attrs.t
                            }).toJSON();
                            await upsertMessage(fullMessage, 'append');
                            logger.debug('Processed plaintext newsletter message');
                        }
                        catch (error) {
                            logger.error({ error }, 'Failed to decode plaintext newsletter message');
                        }
                    }
                    break;
                }
                default:
                    logger.warn({ node, child }, 'Unknown newsletter notification child');
                    break;
            }
        }
    };
    const sendMessageAck = async (node, errorCode) => {
        const stanza = buildAckStanza(node, errorCode, authState.creds.me.id);
        logger.debug({ recv: { tag: node.tag, attrs: node.attrs }, sent: stanza.attrs }, 'sent ack');
        await sendNode(stanza);
    };
    const rejectCall = async (callId, callFrom) => {
        const stanza = {
            tag: 'call',
            attrs: {
                from: authState.creds.me.id,
                to: callFrom
            },
            content: [
                {
                    tag: 'reject',
                    attrs: {
                        'call-id': callId,
                        'call-creator': callFrom,
                        count: '0'
                    },
                    content: undefined
                }
            ]
        };
        await query(stanza);
    };
    const sendRetryRequest = async (node, forceIncludeKeys = false, decodedStatusKind) => {
        const { fullMessage } = decodeMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '');
        fullMessage.statusKind = decodedStatusKind ?? fullMessage.statusKind;
        const { key: msgKey } = fullMessage;
        const msgId = msgKey.id;
        // `String(undefined)` would collapse every participant-less stanza into one
        // cache bucket and break the per-(msgId, participant) retry counter.
        const retryParticipant = msgKey?.participant ?? msgKey?.remoteJid ?? node.attrs.from;
        const retryKey = `${msgId}:${retryParticipant}`;
        // An exhausted counter is kept until it expires: clearing it would let the next
        // delivery of the same message start a new round of retries.
        let retryCount = 1;
        if (messageRetryManager) {
            const attempt = await retryLocks.mutex(retryLockKey(msgId, retryParticipant), async () => {
                // the durable count outlives the in-memory one, e.g. across a reconnect
                // key by `id:sender` (retryKey) so two senders sharing a message ID never collide
                try {
                    messageRetryManager.restoreRetryCount(retryKey, (await msgRetryCache.get(retryKey)) || 0);
                }
                catch (err) {
                    logger.warn({ err, retryKey }, 'failed to read retry count from cache, continuing with in-memory count');
                }
                const result = messageRetryManager.tryIncrement(retryKey);
                if (result.proceed) {
                    try {
                        await msgRetryCache.set(retryKey, result.count);
                    }
                    catch (err) {
                        logger.warn({ err, retryKey }, 'failed to persist retry count, still sending retry receipt');
                    }
                }
                return result;
            });
            if (!attempt.proceed) {
                logger.debug({ msgId, retryKey, count: attempt.count }, 'reached retry limit with new retry manager');
                messageRetryManager.markRetryFailed(retryKey);
                return;
            }
            retryCount = attempt.count;
        }
        else {
            // Fallback to old system, incremented under the shared per-id lock
            let next = 1;
            try {
                next = await incrementRetryAndGet(msgId, retryParticipant);
            }
            catch (err) {
                logger.warn({ err, retryKey }, 'failed to update retry cache, still sending retry receipt');
            }
            if (next > maxMsgRetryCount) {
                logger.debug({ retryCount: next, msgId }, 'reached retry limit');
                return;
            }
            retryCount = next;
        }
        const { account, signedPreKey, signedIdentityKey: identityKey } = authState.creds;
        const fromJid = node.attrs.from;
        const sessionScope = getStatusSessionScope(node, getStatusSessionMode?.() ?? 1);
        // Check if we should recreate the session
        let shouldRecreateSession = false;
        let recreateReason = '';
        if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1) {
            try {
                // Check if we have a session with this JID
                const hasSession = await signalRepository.validateSession(fromJid, sessionScope);
                const retrySessionKey = `${signalRepository.jidToSignalProtocolAddress(fromJid)}${sessionScope === 'status' ? '_status' : ''}`;
                const result = messageRetryManager.shouldRecreateSession(retrySessionKey, hasSession.exists);
                shouldRecreateSession = result.recreate;
                recreateReason = result.reason;
                if (shouldRecreateSession) {
                    logger.debug({ fromJid, retryCount, reason: recreateReason, sessionScope }, 'recreating session for retry');
                    // Delete existing session to force recreation
                    await signalRepository.deleteSession([fromJid], sessionScope ?? 'default');
                    forceIncludeKeys = true;
                }
            }
            catch (error) {
                logger.warn({ error, fromJid }, 'failed to check session recreation');
            }
        }
        if (retryCount <= 2) {
            // Use new retry manager for phone requests if available
            if (messageRetryManager) {
                // Schedule phone request keyed by `id:sender` so senders sharing an ID never cancel each other
                messageRetryManager.schedulePhoneRequest(retryKey, async () => {
                    try {
                        const requestId = await requestPlaceholderResend(msgKey);
                        logger.debug(`sendRetryRequest: requested placeholder resend (${requestId}) for message ${msgId} (scheduled)`);
                    }
                    catch (error) {
                        logger.warn({ error, msgId }, 'failed to send scheduled phone request');
                    }
                });
            }
            else {
                // Fallback to immediate request
                const msgId = await requestPlaceholderResend(msgKey);
                logger.debug(`sendRetryRequest: requested placeholder resend for message ${msgId}`);
            }
        }
        const deviceIdentity = encodeSignedDeviceIdentity(account, true);
        await authState.keys.transaction(async () => {
            const receipt = {
                tag: 'receipt',
                attrs: {
                    id: msgId,
                    type: 'retry',
                    to: node.attrs.from,
                    ...(fullMessage.statusKind ? { class: 'status' } : {})
                },
                content: [
                    {
                        tag: 'retry',
                        attrs: {
                            count: retryCount.toString(),
                            id: node.attrs.id,
                            t: node.attrs.t,
                            v: '1',
                            // ADD ERROR FIELD
                            error: '0'
                        }
                    },
                    {
                        tag: 'registration',
                        attrs: {},
                        content: encodeBigEndian(authState.creds.registrationId)
                    }
                ]
            };
            if (node.attrs.recipient) {
                receipt.attrs.recipient = node.attrs.recipient;
            }
            if (node.attrs.participant) {
                receipt.attrs.participant = node.attrs.participant;
            }
            if (retryCount > 1 || forceIncludeKeys || shouldRecreateSession) {
                const { update, preKeys } = await getNextPreKeys(authState, 1);
                const [keyId] = Object.keys(preKeys);
                const key = preKeys[+keyId];
                const content = receipt.content;
                content.push({
                    tag: 'keys',
                    attrs: {},
                    content: [
                        { tag: 'type', attrs: {}, content: Buffer.from(KEY_BUNDLE_TYPE) },
                        { tag: 'identity', attrs: {}, content: identityKey.public },
                        xmppPreKey(key, +keyId),
                        xmppSignedPreKey(signedPreKey),
                        { tag: 'device-identity', attrs: {}, content: deviceIdentity }
                    ]
                });
                ev.emit('creds.update', update);
            }
            await sendNode(receipt);
            logger.info({ msgAttrs: node.attrs, retryCount }, 'sent retry receipt');
        }, authState?.creds?.me?.id || 'sendRetryRequest');
    };
    // Mirrors WAWeb/Handle/PreKeyLow.js: skip a re-issued notification with the same stanza id.
    const inFlightPreKeyLow = new Set();
    /**
     * Fire-and-forget tctoken re-issuance after a peer's device identity changed.
     * Mirrors WAWebSendTcTokenWhenDeviceIdentityChange — runs in parallel with
     * the session refresh (not after it).
     */
    const reissueTcTokenAfterIdentityChange = (from) => {
        void (async () => {
            const normalizedJid = jidNormalizedUser(from);
            const tcJid = await resolveTcTokenJid(normalizedJid, getLIDForPN);
            const tcTokenData = await authState.keys.get('tctoken', [tcJid]);
            const senderTs = tcTokenData?.[tcJid]?.senderTimestamp;
            if (senderTs === null || senderTs === undefined || isTcTokenExpired(senderTs)) {
                return;
            }
            logger.debug({ jid: normalizedJid, senderTimestamp: senderTs }, 'identity changed, re-issuing tctoken');
            const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
            const issueJid = await resolveIssuanceJid(normalizedJid, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID);
            const result = await issuePrivacyTokens([issueJid], senderTs);
            await storeTcTokensFromIqResult({
                result,
                fallbackJid: tcJid,
                keys: authState.keys,
                getLIDForPN,
                onNewJidStored: trackTcTokenJid
            });
        })().catch(err => {
            logger.debug({ jid: from, err: err?.message }, 'failed to re-issue tctoken after identity change');
        });
    };
    const handleEncryptNotification = async (node) => {
        if (!node?.attrs)
            return;
        const from = node.attrs.from;
        if (from === S_WHATSAPP_NET) {
            const stanzaId = node.attrs.id;
            if (stanzaId && inFlightPreKeyLow.has(stanzaId)) {
                return;
            }
            const countChild = getBinaryNodeChild(node, 'count');
            // WA Web (WAWebHandlePreKeyLow) only refills one-time pre-keys when <count> is present
            if (!countChild) {
                logger.debug({ node }, 'encrypt notification without <count>, nothing to upload');
                return;
            }
            const count = +countChild.attrs.value;
            // WA Web uploads on any <count> without reading the value: the server decides when the pool is low.
            // A full batch takes a while, so run it outside the notification lock instead of awaiting it here.
            logger.debug({ count }, 'recv pre-key count, uploading pre-keys');
            if (stanzaId)
                inFlightPreKeyLow.add(stanzaId);
            void (async () => {
                try {
                    await uploadPreKeys(INITIAL_PREKEY_COUNT);
                }
                catch (err) {
                    logger.error({ err }, 'failed to upload pre-keys');
                }
                finally {
                    if (stanzaId)
                        inFlightPreKeyLow.delete(stanzaId);
                }
            })();
        }
        else {
            const result = await handleIdentityChange(node, {
                meId: authState.creds.me?.id,
                meLid: authState.creds.me?.lid,
                validateSession: signalRepository.validateSession,
                assertSessions,
                debounceCache: identityAssertDebounce,
                logger,
                onBeforeSessionRefresh: reissueTcTokenAfterIdentityChange
            });
            if (result.action === 'no_identity_node') {
                logger.info({ node }, 'unknown encrypt notification');
            }
        }
    };
    const handleGroupNotification = (fullNode, child, msg) => {
        // TODO: Support PN/LID (Here is only LID now)
        const actingParticipantLid = fullNode.attrs.participant;
        const actingParticipantPn = fullNode.attrs.participant_pn;
        const actingParticipantUsername = fullNode.attrs.participant_username;
        const affectedParticipantLid = getBinaryNodeChild(child, 'participant')?.attrs?.jid || actingParticipantLid;
        const affectedParticipantPn = getBinaryNodeChild(child, 'participant')?.attrs?.phone_number || actingParticipantPn;
        switch (child?.tag) {
            case 'create':
                const metadata = extractGroupMetadata(child);
                learnUsernames(getGroupMetadataUsernames(metadata));
                msg.messageStubType = WAMessageStubType.GROUP_CREATE;
                msg.messageStubParameters = [metadata.subject];
                msg.key = { participant: metadata.owner, participantAlt: metadata.ownerPn };
                ev.emit('chats.upsert', [
                    {
                        id: metadata.id,
                        name: metadata.subject,
                        conversationTimestamp: metadata.creation
                    }
                ]);
                ev.emit('groups.upsert', [
                    {
                        ...metadata,
                        author: actingParticipantLid,
                        authorPn: actingParticipantPn,
                        authorUsername: actingParticipantUsername
                    }
                ]);
                break;
            case 'ephemeral':
            case 'not_ephemeral':
                msg.message = {
                    protocolMessage: {
                        type: proto.Message.ProtocolMessage.Type.EPHEMERAL_SETTING,
                        ephemeralExpiration: +(child.attrs.expiration || 0)
                    }
                };
                break;
            case 'modify':
                const oldNumber = getBinaryNodeChildren(child, 'participant').map(p => p.attrs.jid);
                msg.messageStubParameters = oldNumber || [];
                msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_CHANGE_NUMBER;
                break;
            case 'promote':
            case 'demote':
            case 'remove':
            case 'add':
            case 'leave':
                const stubType = `GROUP_PARTICIPANT_${child.tag.toUpperCase()}`;
                msg.messageStubType = WAMessageStubType[stubType];
                const participants = getBinaryNodeChildren(child, 'participant').map(({ attrs }) => {
                    // TODO: Store LID MAPPINGS
                    return {
                        id: attrs.jid,
                        phoneNumber: isLidUser(attrs.jid) && isPnUser(attrs.phone_number) ? attrs.phone_number : undefined,
                        lid: isPnUser(attrs.jid) && isLidUser(attrs.lid) ? attrs.lid : undefined,
                        username: attrs.participant_username || attrs.username || undefined,
                        admin: (attrs.type || null)
                    };
                });
                if (participants.length === 1 &&
                    // if recv. "remove" message and sender removed themselves
                    // mark as left
                    (areJidsSameUser(participants[0].id, actingParticipantLid) ||
                        areJidsSameUser(participants[0].id, actingParticipantPn)) &&
                    child.tag === 'remove') {
                    msg.messageStubType = WAMessageStubType.GROUP_PARTICIPANT_LEAVE;
                }
                msg.messageStubParameters = participants.map(a => JSON.stringify(a));
                break;
            case 'subject':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_SUBJECT;
                msg.messageStubParameters = [child.attrs.subject];
                break;
            case 'description':
                const description = getBinaryNodeChild(child, 'body')?.content?.toString();
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_DESCRIPTION;
                msg.messageStubParameters = description ? [description] : undefined;
                break;
            case 'announcement':
            case 'not_announcement':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_ANNOUNCE;
                msg.messageStubParameters = [child.tag === 'announcement' ? 'on' : 'off'];
                break;
            case 'locked':
            case 'unlocked':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_RESTRICT;
                msg.messageStubParameters = [child.tag === 'locked' ? 'on' : 'off'];
                break;
            case 'invite':
                msg.messageStubType = WAMessageStubType.GROUP_CHANGE_INVITE_LINK;
                msg.messageStubParameters = [child.attrs.code];
                break;
            case 'member_add_mode':
                const addMode = child.content;
                if (addMode) {
                    msg.messageStubType = WAMessageStubType.GROUP_MEMBER_ADD_MODE;
                    msg.messageStubParameters = [addMode.toString()];
                }
                break;
            case 'membership_approval_mode':
                const approvalMode = getBinaryNodeChild(child, 'group_join');
                if (approvalMode) {
                    msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_MODE;
                    msg.messageStubParameters = [approvalMode.attrs.state];
                }
                break;
            case 'created_membership_requests':
                msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD;
                msg.messageStubParameters = [
                    JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
                    'created',
                    child.attrs.request_method
                ];
                break;
            case 'revoked_membership_requests':
                const isDenied = areJidsSameUser(affectedParticipantLid, actingParticipantLid);
                // TODO: LIDMAPPING SUPPORT
                msg.messageStubType = WAMessageStubType.GROUP_MEMBERSHIP_JOIN_APPROVAL_REQUEST_NON_ADMIN_ADD;
                msg.messageStubParameters = [
                    JSON.stringify({ lid: affectedParticipantLid, pn: affectedParticipantPn }),
                    isDenied ? 'revoked' : 'rejected'
                ];
                break;
        }
    };
    const handleDevicesNotification = async (node) => {
        const [child] = getAllBinaryNodeChildren(node);
        const from = jidNormalizedUser(node.attrs.from);
        if (!child) {
            logger.debug({ from }, 'devices notification missing child, skipping');
            return;
        }
        const tag = child.tag;
        const deviceHash = child.attrs.device_hash;
        const devices = getBinaryNodeChildren(child, 'device');
        if (areJidsSameUser(from, authState.creds.me.id) || areJidsSameUser(from, authState.creds.me.lid)) {
            const deviceJids = devices.map(d => d.attrs.jid);
            logger.info({ deviceJids }, 'got my own devices');
        }
        if (!devices.length) {
            logger.debug({ from, tag }, 'no devices in notification, skipping');
            return;
        }
        const decoded = [];
        for (const d of devices) {
            const jid = d.attrs.jid;
            if (!jid)
                continue;
            const parts = jidDecode(jid);
            if (!parts) {
                logger.debug({ jid }, 'failed to decode device jid, skipping');
                continue;
            }
            decoded.push({ jid, user: parts.user, server: parts.server, device: parts.device });
        }
        if (!decoded.length)
            return;
        await devicesMutex.mutex(async () => {
            const byUser = new Map();
            for (const d of decoded) {
                const list = byUser.get(d.user) || [];
                list.push(d);
                byUser.set(d.user, list);
            }
            const dropPairedDeviceCache = async (sampleEntry) => {
                if (!userDevicesCache || !sampleEntry?.jid)
                    return;
                try {
                    const pairedJid = isLidUser(sampleEntry.jid)
                        ? await getPNForLID?.(sampleEntry.jid)
                        : await getLIDForPN?.(sampleEntry.jid, { useUSync: false });
                    const pairedUser = pairedJid ? jidDecode(pairedJid)?.user : undefined;
                    if (pairedUser && pairedUser !== sampleEntry.user) {
                        await userDevicesCache.del(pairedUser);
                    }
                }
                catch {
                    // best-effort paired address cache invalidation
                }
            };
            for (const [user, entries] of byUser) {
                if (tag === 'update') {
                    logger.debug({ user }, `${user}'s device list updated, dropping cached devices`);
                    await userDevicesCache?.del(user);
                    await dropPairedDeviceCache(entries[0]);
                    continue;
                }
                if (tag === 'remove') {
                    await signalRepository.deleteSession(entries.map(e => e.jid));
                }
                await dropPairedDeviceCache(entries[0]);
                const existingCache = (await userDevicesCache?.get(user)) || [];
                if (!existingCache.length) {
                    // No baseline yet; skip applying the delta so getUSyncDevices can
                    // later fetch the full device list. Caching just the notification
                    // entries would make a partial list look authoritative.
                    logger.debug({ user, tag }, 'device list not cached, deferring to USync refresh');
                    continue;
                }
                const affected = new Set(entries.map(e => e.device));
                let updatedDevices;
                switch (tag) {
                    case 'add':
                        logger.info({ deviceHash, count: entries.length }, 'devices added');
                        updatedDevices = [
                            ...existingCache.filter(d => !affected.has(d.device)),
                            ...entries.map(e => ({ user: e.user, server: e.server, device: e.device }))
                        ];
                        break;
                    case 'remove':
                        logger.info({ deviceHash, count: entries.length }, 'devices removed');
                        updatedDevices = existingCache.filter(d => !affected.has(d.device));
                        break;
                    default:
                        logger.debug({ tag }, 'Unknown device list change tag');
                        continue;
                }
                if (updatedDevices.length === 0) {
                    await userDevicesCache?.del(user);
                }
                else {
                    await userDevicesCache?.set(user, updatedDevices);
                }
            }
        });
    };
    const processNotification = async (node) => {
        const result = {};
        const [child] = getAllBinaryNodeChildren(node);
        const nodeType = node.attrs.type;
        const from = jidNormalizedUser(node.attrs.from);
        switch (nodeType) {
            case 'newsletter':
                await handleNewsletterNotification(node);
                break;
            case 'mex':
                await handleMexNotification(node);
                break;
            case 'w:gp2':
                // TODO: HANDLE PARTICIPANT_PN
                handleGroupNotification(node, child, result);
                break;
            case 'mediaretry':
                const event = decodeMediaRetryNode(node);
                ev.emit('messages.media-update', [event]);
                break;
            case 'encrypt':
                await handleEncryptNotification(node);
                break;
            case 'devices':
                try {
                    await handleDevicesNotification(node);
                }
                catch (error) {
                    logger.error({ error, node }, 'failed to handle devices notification');
                }
                break;
            case 'server_sync':
                {
                    // WA Web marks every listed collection for sync and acks right away; the
                    // sync runs on its own. Awaiting it here held the ack - and the whole
                    // notification queue - for as long as a slow or stuck download lasted.
                    // Each collection syncs independently, so one slow collection does not
                    // hold up the others.
                    const collections = getBinaryNodeChildren(node, 'collection')
                        .map(({ attrs }) => attrs.name)
                        .filter(Boolean);
                    for (const collection of new Set(collections)) {
                        resyncAppState([collection], false).catch(error => onUnexpectedError(error, `server_sync ${collection}`));
                    }
                }
                break;
            case 'picture':
                const setPicture = getBinaryNodeChild(node, 'set');
                const delPicture = getBinaryNodeChild(node, 'delete');
                // TODO: WAJIDHASH stuff proper support inhouse
                ev.emit('contacts.update', [
                    {
                        id: jidNormalizedUser(node?.attrs?.from) || (setPicture || delPicture)?.attrs?.hash || '',
                        imgUrl: setPicture ? 'changed' : 'removed'
                    }
                ]);
                if (isJidGroup(from)) {
                    const node = setPicture || delPicture;
                    result.messageStubType = WAMessageStubType.GROUP_CHANGE_ICON;
                    if (setPicture) {
                        result.messageStubParameters = [setPicture.attrs.id];
                    }
                    result.participant = node?.attrs.author;
                    result.key = {
                        ...(result.key || {}),
                        participant: setPicture?.attrs.author
                    };
                }
                break;
            case 'account_sync':
                if (child.tag === 'disappearing_mode') {
                    const newDuration = +child.attrs.duration;
                    const timestamp = +child.attrs.t;
                    logger.info({ newDuration }, 'updated account disappearing mode');
                    ev.emit('creds.update', {
                        accountSettings: {
                            ...authState.creds.accountSettings,
                            defaultDisappearingMode: {
                                ephemeralExpiration: newDuration,
                                ephemeralSettingTimestamp: timestamp
                            }
                        }
                    });
                }
                else if (child.tag === 'blocklist') {
                    const blocklists = getBinaryNodeChildren(child, 'item');
                    for (const { attrs } of blocklists) {
                        const blocklist = [attrs.jid];
                        const type = attrs.action === 'block' ? 'add' : 'remove';
                        ev.emit('blocklist.update', { blocklist, type });
                    }
                }
                break;
            case 'link_code_companion_reg': {
                const linkCodeCompanionReg = getBinaryNodeChild(node, 'link_code_companion_reg');
                // Server sends two notifications: immediately after companion_hello (stage=undefined,
                // only link_code_pairing_ref) and after phone enters code (stage="primary_hello",
                // all 3 crypto fields). Only process the latter.
                if (linkCodeCompanionReg?.attrs?.stage !== 'primary_hello')
                    break;
                const ref = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_ref'));
                const primaryIdentityPublicKey = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'primary_identity_pub'));
                const primaryEphemeralPublicKeyWrapped = toRequiredBuffer(getBinaryNodeChildBuffer(linkCodeCompanionReg, 'link_code_pairing_wrapped_primary_ephemeral_pub'));
                const codePairingPublicKey = await decipherLinkPublicKey(primaryEphemeralPublicKeyWrapped);
                const companionSharedKey = Curve.sharedKey(authState.creds.pairingEphemeralKeyPair.private, codePairingPublicKey);
                const random = randomBytes(32);
                const linkCodeSalt = randomBytes(32);
                const linkCodePairingExpanded = hkdf(companionSharedKey, 32, {
                    salt: linkCodeSalt,
                    info: 'link_code_pairing_key_bundle_encryption_key'
                });
                const encryptPayload = Buffer.concat([
                    Buffer.from(authState.creds.signedIdentityKey.public),
                    primaryIdentityPublicKey,
                    random
                ]);
                const encryptIv = randomBytes(12);
                const encrypted = aesEncryptGCM(encryptPayload, linkCodePairingExpanded, encryptIv, Buffer.alloc(0));
                const encryptedPayload = Buffer.concat([linkCodeSalt, encryptIv, encrypted]);
                const identitySharedKey = Curve.sharedKey(authState.creds.signedIdentityKey.private, primaryIdentityPublicKey);
                const identityPayload = Buffer.concat([companionSharedKey, identitySharedKey, random]);
                authState.creds.advSecretKey = Buffer.from(hkdf(identityPayload, 32, { info: 'adv_secret' })).toString('base64');
                await query({
                    tag: 'iq',
                    attrs: {
                        to: S_WHATSAPP_NET,
                        type: 'set',
                        id: sock.generateMessageTag(),
                        xmlns: 'md'
                    },
                    content: [
                        {
                            tag: 'link_code_companion_reg',
                            attrs: {
                                jid: authState.creds.me.id,
                                stage: 'companion_finish'
                            },
                            content: [
                                {
                                    tag: 'link_code_pairing_wrapped_key_bundle',
                                    attrs: {},
                                    content: encryptedPayload
                                },
                                {
                                    tag: 'companion_identity_public',
                                    attrs: {},
                                    content: authState.creds.signedIdentityKey.public
                                },
                                {
                                    tag: 'link_code_pairing_ref',
                                    attrs: {},
                                    content: ref
                                }
                            ]
                        }
                    ]
                });
                authState.creds.registered = true;
                ev.emit('creds.update', authState.creds);
                break;
            }
            case 'privacy_token':
                await handlePrivacyTokenNotification(node);
                break;
        }
        if (Object.keys(result).length) {
            return result;
        }
    };
    /**
     * In-memory cache of storage JIDs with stored tctokens, seeded from the persisted index.
     * Used to coalesce writes during a session; pruning always re-reads the persisted index
     * to cover writes made by other layers (e.g. history sync).
     */
    const tcTokenKnownJids = new Set();
    const tcTokenIndexLoaded = (async () => {
        try {
            const jids = await readTcTokenIndex(authState.keys);
            for (const jid of jids)
                tcTokenKnownJids.add(jid);
            logger.debug({ count: tcTokenKnownJids.size }, 'loaded tctoken index');
        }
        catch (err) {
            logger.warn({ err: err?.message }, 'failed to load tctoken index');
        }
    })();
    let tcTokenIndexTimer;
    async function flushTcTokenIndex() {
        if (tcTokenIndexTimer) {
            clearTimeout(tcTokenIndexTimer);
            tcTokenIndexTimer = undefined;
        }
        // Merge with whatever is already persisted so we don't clobber writes from other
        // paths (history sync, concurrent sessions on the same store).
        const write = await buildMergedTcTokenIndexWrite(authState.keys, tcTokenKnownJids);
        return authState.keys.set({ tctoken: write });
    }
    function scheduleTcTokenIndexSave() {
        if (tcTokenIndexTimer) {
            clearTimeout(tcTokenIndexTimer);
        }
        tcTokenIndexTimer = setTimeout(() => {
            tcTokenIndexTimer = undefined;
            flushTcTokenIndex().catch(err => {
                logger.warn({ err: err?.message }, 'failed to save tctoken index');
            });
        }, 5000);
    }
    function trackTcTokenJid(jid) {
        if (jid && jid !== TC_TOKEN_INDEX_KEY && !tcTokenKnownJids.has(jid)) {
            tcTokenKnownJids.add(jid);
            scheduleTcTokenIndexSave();
        }
    }
    const handlePrivacyTokenNotification = async (node) => {
        const tokensNode = getBinaryNodeChild(node, 'tokens');
        if (!tokensNode)
            return;
        const from = jidNormalizedUser(node.attrs.from);
        // WA Web uses: senderLid ?? toLid(from) for the storage key
        // The sender_lid attribute provides the LID directly when available
        const senderLid = node.attrs.sender_lid && isLidUser(jidNormalizedUser(node.attrs.sender_lid))
            ? jidNormalizedUser(node.attrs.sender_lid)
            : undefined;
        const fallbackJid = senderLid ?? (await resolveTcTokenJid(from, getLIDForPN));
        logger.debug({ from, storageJid: fallbackJid }, 'processing privacy token notification');
        await storeTcTokensFromIqResult({
            result: node,
            fallbackJid,
            keys: authState.keys,
            getLIDForPN,
            onNewJidStored: trackTcTokenJid
        });
    };
    async function decipherLinkPublicKey(data) {
        const buffer = toRequiredBuffer(data);
        const salt = buffer.slice(0, 32);
        const secretKey = await derivePairingCodeKey(authState.creds.pairingCode, salt);
        const iv = buffer.slice(32, 48);
        const payload = buffer.slice(48, 80);
        return aesDecryptCTR(payload, secretKey, iv);
    }
    function toRequiredBuffer(data) {
        if (data === undefined) {
            throw new HttpError('Invalid buffer', { statusCode: 400 });
        }
        return data instanceof Buffer ? data : Buffer.from(data);
    }
    const willSendMessageAgain = async (id, participant) => {
        const key = `${id}:${participant}`;
        const retryCount = (await msgRetryCache.get(key)) || 0;
        return retryCount < maxMsgRetryCount;
    };
    const updateSendMessageAgainCount = async (id, participant) => {
        await incrementRetryAndGet(id, participant);
    };
    /**
     * Checks and charges the resend budget once per id of a retry receipt and returns
     * the ids that may be resent. Each id has its own budget, so an exhausted first id
     * of a batched receipt does not block the others.
     */
    const acceptRetryIds = async (ids, participant) => {
        const accepted = [];
        for (const id of ids) {
            if (!id)
                continue;
            // Check and increment atomically under the same per-(id, participant) lock
            // so concurrent retry receipts can never exceed maxMsgRetryCount.
            // Unlike sendRetryRequest, a cache write failure throws so nothing is resent untracked.
            const ok = await retryLocks.mutex(retryLockKey(id, participant), async () => {
                const key = `${id}:${participant}`;
                const retryCount = (await msgRetryCache.get(key)) || 0;
                if (retryCount >= maxMsgRetryCount) {
                    return false;
                }
                await msgRetryCache.set(key, retryCount + 1);
                return true;
            });
            if (ok) {
                accepted.push(id);
            }
        }
        return accepted;
    };
    // Lia@Changes 01-11-26 --- Get cached message from messageRetryManager or user implementation of getMessage()
    const getCachedMessage = async (key) => {
        let msg;
        // Try to get from retry cache first if enabled
        if (messageRetryManager) {
            const cachedMsg = messageRetryManager.getRecentMessage(key.remoteJid, key.id);
            if (cachedMsg) {
                msg = cachedMsg.message;
                logger.debug({ jid: key.remoteJid, id: key.id }, 'found message in retry cache');
                // Mark retry as successful since we found the message
                messageRetryManager.markRetrySuccess(key.id, key.remoteJid);
            }
        }
        // Fallback to getMessage if not found in cache
        if (!msg) {
            msg = await getMessage(key);
            if (msg) {
                logger.debug({ jid: key.remoteJid, id: key.id }, 'found message via getMessage');
                // Also mark as successful if found via getMessage
                if (messageRetryManager) {
                    messageRetryManager.markRetrySuccess(key.id, key.remoteJid);
                }
            }
        }
        return msg;
    };
    const sendMessagesAgain = async (key, ids, retryNode, receiptNode) => {
        const remoteJid = key.remoteJid;
        const participant = key.participant || remoteJid;
        const retryCount = +retryNode.attrs.count || 1;
        const msgId = ids[0];
        // Try to get messages from cache first, then fallback to getMessage
        const msgs = [];
        for (const id of ids) {
            const msg = await getCachedMessage({ ...key, id });
            msgs.push(msg);
        }
        // Never fan out group retry resends to the entire group when a primary device
        // (no :N suffix) asks for old messages — re-broadcasting stale placeholders/messages
        // surfaces them again as fresh bubbles on everyone's phone and triggers pHash acks.
        const sendToAll = !isJidGroup(remoteJid) && !jidDecode(participant)?.device;
        const sessionId = signalRepository.jidToSignalProtocolAddress(participant);
        let injectedFromBundle = false;
        const bundle = extractE2ESessionFromRetryReceipt(receiptNode);
        if (bundle) {
            try {
                await signalRepository.injectE2ESession({ jid: participant, session: bundle });
                injectedFromBundle = true;
                logger.debug({ participant, retryCount }, 'injected session from retry receipt key bundle');
            }
            catch (error) {
                logger.warn({ error, participant }, 'failed to inject session from retry receipt');
            }
        }
        if (!injectedFromBundle) {
            const receivedRegId = getBinaryNodeChildUInt(receiptNode, 'registration', 4);
            if (typeof receivedRegId === 'number' && Number.isInteger(receivedRegId)) {
                const info = await signalRepository.getSessionInfo(participant);
                if (info && info.registrationId !== 0 && info.registrationId !== receivedRegId) {
                    logger.info({ participant, stored: info.registrationId, received: receivedRegId }, 'reg id mismatch on retry without bundle, deleting session');
                    await authState.keys.set({ session: { [sessionId]: null } });
                }
            }
        }
        const BASE_KEY_CHECK_RETRY = 2;
        if (msgId && messageRetryManager) {
            const info = await signalRepository.getSessionInfo(participant);
            if (info) {
                if (retryCount === BASE_KEY_CHECK_RETRY) {
                    messageRetryManager.saveBaseKey(sessionId, msgId, info.baseKey);
                }
                else if (retryCount > BASE_KEY_CHECK_RETRY) {
                    if (messageRetryManager.hasSameBaseKey(sessionId, msgId, info.baseKey)) {
                        logger.warn({ participant, retryCount }, 'base key collision on retry, forcing fresh session');
                        await authState.keys.set({ session: { [sessionId]: null } });
                    }
                    messageRetryManager.deleteBaseKey(sessionId, msgId);
                }
            }
        }
        let shouldRecreateSession = false;
        let recreateReason = '';
        if (enableAutoSessionRecreation && messageRetryManager && retryCount > 1 && !injectedFromBundle) {
            try {
                const hasSession = await signalRepository.validateSession(participant);
                const result = messageRetryManager.shouldRecreateSession(participant, hasSession.exists);
                shouldRecreateSession = result.recreate;
                recreateReason = result.reason;
                if (shouldRecreateSession) {
                    logger.debug({ participant, retryCount, reason: recreateReason }, 'recreating session for outgoing retry');
                    await authState.keys.set({ session: { [sessionId]: null } });
                }
            }
            catch (error) {
                logger.warn({ error, participant }, 'failed to check session recreation for outgoing retry');
            }
        }
        if (!injectedFromBundle) {
            await assertSessions([participant], true);
        }
        if (isJidGroup(remoteJid)) {
            await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } });
        }
        logger.debug({ participant, sendToAll, shouldRecreateSession, recreateReason, injectedFromBundle }, 'prepared session for retry resend');
        const isWrappedEditedMessage = (m) => {
            let cur = m;
            for (let i = 0; i < 5 && cur; i++) {
                if (cur.editedMessage)
                    return true;
                cur = cur.ephemeralMessage?.message || cur.viewOnceMessage?.message || cur.viewOnceMessageV2?.message || cur.viewOnceMessageV2Extension?.message || cur.documentWithCaptionMessage?.message || null;
            }
            return false;
        };
        const isMessageEditPayload = (m) => {
            if (isWrappedEditedMessage(m))
                return true;
            const inner = normalizeMessageContent(m);
            const pm = inner?.protocolMessage;
            const secType = Number(inner?.secretEncryptedMessage?.secretEncType);
            return pm?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT || secType === 2;
        };
        const isStaleEditPayload = (m) => {
            if (isWrappedEditedMessage(m))
                return true;
            if (!isMessageEditPayload(m))
                return false;
            const inner = normalizeMessageContent(m);
            const tsMs = toNumber(inner?.protocolMessage?.timestampMs || 0);
            if (!tsMs)
                return false;
            // Skip resending edits older than 15 minutes (WA edit window is ~20 min) so
            // delayed retries never surface as "You received an edited message" placeholders.
            return (Date.now() - tsMs) >= 15 * 60 * 1000;
        };
        // every id was checked and charged once by `acceptRetryIds` before it got here
        for (const [i, msg] of msgs.entries()) {
            if (!ids[i])
                continue;
            if (msg) {
                if (isStaleEditPayload(msg)) {
                    logger.debug({ jid: key.remoteJid, id: ids[i] }, 'skipping retry resend for stale MESSAGE_EDIT (>15m)');
                    continue;
                }
                const isEdit = isMessageEditPayload(msg);
                const msgRelayOpts = { messageId: ids[i] };
                // Never fan out MESSAGE_EDIT resends to the entire group (triggers pHash storms).
                if (sendToAll && !isEdit) {
                    msgRelayOpts.useUserDevicesCache = false;
                }
                else {
                    msgRelayOpts.participant = {
                        jid: participant,
                        count: +retryNode.attrs.count
                    };
                }
                // the resend carries the same <biz> node as the first send, receivers drop lists without it
                if (isLegacyInteractiveMessage(msg)) {
                    const bizNode = getBizNodeForMessage(msg);
                    if (bizNode)
                        msgRelayOpts.additionalNodes = [bizNode];
                }
                await relayMessage(key.remoteJid, msg, msgRelayOpts);
            }
            else {
                logger.debug({ jid: key.remoteJid, id: ids[i] }, 'recv retry request, but message not available');
            }
        }
    };
    // Lia@Changes 01-11-26 --- Hypothesis: on phash mismatch, invalidate skm and resend the associated message using key.id if cached
    const recoverPHashMismatch = async (key) => {
        const { remoteJid, id } = key;
        if (!isJidGroup(remoteJid))
            return false;
        if (pHashMismatchDebounce.has(remoteJid))
            return true;
        pHashMismatchDebounce.set(remoteJid, true);
        try {
            await authState.keys.set({ 'sender-key-memory': { [remoteJid]: null } });
            logger.info({ key }, 'received phash in ack, resending message...');
            const msg = await getCachedMessage(key);
            if (!msg)
                return false;
            // Never re-broadcast MESSAGE_EDIT or stored editedMessage wrappers across the whole group on pHash mismatch:
            // sender-key-memory is already invalidated so the next send refreshes keys cleanly,
            // and skipping edit re-broadcast prevents infinite pHash storms & stale edit placeholders.
            let curMsg = msg;
            let hasEditedWrapper = false;
            for (let i = 0; i < 5 && curMsg; i++) {
                if (curMsg.editedMessage) {
                    hasEditedWrapper = true;
                    break;
                }
                curMsg = curMsg.ephemeralMessage?.message || curMsg.viewOnceMessage?.message || curMsg.viewOnceMessageV2?.message || curMsg.viewOnceMessageV2Extension?.message || curMsg.documentWithCaptionMessage?.message || null;
            }
            const inner = normalizeMessageContent(msg);
            const pm = inner?.protocolMessage;
            const secType = Number(inner?.secretEncryptedMessage?.secretEncType);
            if (hasEditedWrapper || pm?.type === proto.Message.ProtocolMessage.Type.MESSAGE_EDIT || secType === 2) {
                logger.debug({ key }, 'skipping pHash whole-group resend for MESSAGE_EDIT / editedMessage (skm invalidated)');
                return true;
            }
            await relayMessage(remoteJid, msg, {
                messageId: id,
                useUserDevicesCache: false
            });
            return true;
        }
        catch (error) {
            logger?.error({ err: error }, 'error when handling phash mismatch');
            return false;
        }
    };
    const handleReceipt = async (node) => {
        const { attrs, content } = node;
        const isLid = attrs.from.includes('lid');
        const isNodeFromMe = areJidsSameUser(attrs.participant || attrs.from, isLid ? authState.creds.me?.lid : authState.creds.me?.id);
        const remoteJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient;
        const fromMe = !attrs.recipient || ((attrs.type === 'retry' || attrs.type === 'sender') && isNodeFromMe);
        const key = {
            remoteJid,
            id: '',
            fromMe,
            participant: attrs.participant
        };
        const ids = [attrs.id];
        // group receipts carry the reader's username (WAWebHandleMsgReceiptParser)
        learnUsernames([{ id: attrs.participant, username: attrs.participant_username }]);
        if (Array.isArray(content)) {
            const items = getBinaryNodeChildren(content[0], 'item');
            ids.push(...items.map(i => i.attrs.id));
        }
        try {
            await Promise.all([
                receiptMutex.mutex(async () => {
                    const status = getStatusFromReceiptType(attrs.type);
                    if (typeof status !== 'undefined' &&
                        // basically, we only want to know when a message from us has been delivered to/read by the other person
                        // or another device of ours has read some messages
                        (status >= proto.WebMessageInfo.Status.SERVER_ACK || !isNodeFromMe)) {
                        if (isJidGroup(remoteJid) || isJidStatusBroadcast(remoteJid)) {
                            if (attrs.participant) {
                                const updateKey = status === proto.WebMessageInfo.Status.DELIVERY_ACK ? 'receiptTimestamp' : 'readTimestamp';
                                ev.emit('message-receipt.update', ids.map(id => ({
                                    key: { ...key, id },
                                    receipt: {
                                        userJid: jidNormalizedUser(attrs.participant),
                                        [updateKey]: +attrs.t
                                    }
                                })));
                            }
                        }
                        else {
                            ev.emit('messages.update', ids.map(id => ({
                                key: { ...key, id },
                                update: { status, messageTimestamp: toNumber(+(attrs.t ?? 0)) }
                            })));
                        }
                    }
                    if (attrs.type === 'retry') {
                        // correctly set who is asking for the retry
                        key.participant = key.participant || attrs.from;
                        const retryNode = getBinaryNodeChild(node, 'retry');
                        if (!key.fromMe) {
                            logger.info({ attrs, key }, 'recv retry for not fromMe message');
                        }
                        else if (key.participant) {
                            try {
                                const acceptedIds = await acceptRetryIds(ids, key.participant);
                                if (acceptedIds.length) {
                                    logger.debug({ attrs, key, ids: acceptedIds }, 'recv retry request');
                                    await sendMessagesAgain(key, acceptedIds, retryNode, node);
                                }
                                else {
                                    logger.info({ attrs, key }, 'will not send message again, as sent too many times');
                                }
                            }
                            catch (error) {
                                logger.error({ key, ids, trace: error instanceof Error ? error.stack : 'Unknown error' }, 'error in sending message again');
                            }
                        }
                    }
                })
            ]);
        }
        finally {
            await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack receipt'));
        }
    };
    const handleNotification = async (node) => {
        const remoteJid = node.attrs.from;
        try {
            await Promise.all([
                notificationMutex.mutex(async () => {
                    const msg = await processNotification(node);
                    if (msg) {
                        const fromMe = areJidsSameUser(node.attrs.participant || remoteJid, authState.creds.me.id);
                        const { senderAlt: participantAlt, addressingMode } = extractAddressingContext(node);
                        msg.key = {
                            remoteJid,
                            fromMe,
                            participant: node.attrs.participant,
                            participantAlt,
                            participantUsername: node.attrs.participant_username,
                            addressingMode,
                            id: node.attrs.id,
                            ...(msg.key || {})
                        };
                        msg.participant ?? (msg.participant = node.attrs.participant);
                        msg.messageTimestamp = +node.attrs.t;
                        const fullMsg = proto.WebMessageInfo.fromObject(msg);
                        await upsertMessage(fullMsg, 'append');
                    }
                })
            ]);
        }
        finally {
            await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack notification'));
        }
    };
    const handleMessage = async (node) => {
        const encNode = getBinaryNodeChild(node, 'enc');
        // TODO: temporary fix for crashes and issues resulting of failed msmsg decryption
        if (encNode?.attrs.type === 'msmsg') {
            logger.debug({ key: node.attrs.key }, 'ignored msmsg');
            await sendMessageAck(node, NACK_REASONS.MissingMessageSecret);
            return;
        }
        let acked = false;
        try {
            const statusSessionMode = getStatusSessionMode?.() ?? 1;
            const { fullMessage: msg, category, author, decrypt } = decryptMessageNode(node, authState.creds.me.id, authState.creds.me.lid || '', signalRepository, logger, statusSessionMode, config.captureUnknownMessages);
            const alt = msg.key.participantAlt || msg.key.remoteJidAlt;
            // store new mappings we didn't have before
            if (!!alt) {
                const altServer = jidDecode(alt)?.server;
                const primaryJid = msg.key.participant || msg.key.remoteJid;
                if (altServer === 'lid') {
                    if (!(await signalRepository.lidMapping.getPNForLID(alt))) {
                        await signalRepository.lidMapping.storeLIDPNMappings([{ lid: alt, pn: primaryJid }]);
                        await signalRepository.migrateSession(primaryJid, alt);
                    }
                }
                else {
                    await signalRepository.lidMapping.storeLIDPNMappings([{ lid: primaryJid, pn: alt }]);
                    await signalRepository.migrateSession(alt, primaryJid);
                }
            }
            await messageMutex.mutex(async () => {
                await decrypt();
                if (msg.key?.remoteJid && msg.key?.id && msg.message && messageRetryManager) {
                    messageRetryManager.addRecentMessage(msg.key.remoteJid, msg.key.id, msg.message);
                }
                // message failed to decrypt
                if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT && msg.category !== 'peer') {
                    if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {
                        acked = true;
                        return sendMessageAck(node, NACK_REASONS.ParsingError);
                    }
                    const unavailableType = getBinaryNodeChild(node, 'unavailable')?.attrs?.type;
                    if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT && unavailableType === 'sender_drop') {
                        // "Restricted chat" keeps the message off linked devices, and the phone never answers a resend for it.
                        // WA Web shows a placeholder without asking (ACP_UNAVAILABLE_FANOUT), so emit the stub with the reason.
                        msg.messageStubParameters = [NO_MESSAGE_FOUND_ERROR_TEXT, unavailableType];
                        acked = true;
                        await sendMessageAck(node);
                    }
                    else if (msg.messageStubParameters?.[0] === NO_MESSAGE_FOUND_ERROR_TEXT) {
                        // Message arrived without encryption (e.g. CTWA ads messages).
                        // Check if this is eligible for placeholder resend (matching WA Web filters).
                        if (unavailableType === 'bot_unavailable_fanout' ||
                            unavailableType === 'hosted_unavailable_fanout' ||
                            unavailableType === 'view_once_unavailable_fanout') {
                            logger.debug({ msgId: msg.key.id, unavailableType }, 'skipping placeholder resend for excluded unavailable type');
                            acked = true;
                            return sendMessageAck(node);
                        }
                        const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp);
                        if (messageAge > PLACEHOLDER_MAX_AGE_SECONDS) {
                            logger.debug({ msgId: msg.key.id, messageAge }, 'skipping placeholder resend for old message');
                            acked = true;
                            return sendMessageAck(node);
                        }
                        // Request the real content from the phone via placeholder resend PDO.
                        // Upsert the CIPHERTEXT stub as a placeholder (like WA Web's processPlaceholderMsg),
                        // and store the requestId in stubParameters[1] so users can correlate
                        // with the incoming PDO response event.
                        const cleanKey = {
                            remoteJid: msg.key.remoteJid,
                            fromMe: msg.key.fromMe,
                            id: msg.key.id,
                            participant: msg.key.participant
                        };
                        // Cache the original message metadata so the PDO response handler
                        // can preserve key fields (LID details etc.) that the phone may omit
                        const msgData = {
                            key: msg.key,
                            messageTimestamp: msg.messageTimestamp,
                            pushName: msg.pushName,
                            participant: msg.participant,
                            verifiedBizName: msg.verifiedBizName,
                            statusKind: msg.statusKind
                        };
                        requestPlaceholderResend(cleanKey, msgData)
                            .then(requestId => {
                            if (requestId && requestId !== 'RESOLVED') {
                                logger.debug({ msgId: msg.key.id, requestId }, 'requested placeholder resend for unavailable message');
                                ev.emit('messages.update', [
                                    {
                                        key: msg.key,
                                        update: { messageStubParameters: [NO_MESSAGE_FOUND_ERROR_TEXT, requestId] }
                                    }
                                ]);
                            }
                        })
                            .catch(err => {
                            logger.warn({ err, msgId: msg.key.id }, 'failed to request placeholder resend for unavailable message');
                        });
                        acked = true;
                        await sendMessageAck(node);
                        // Don't return — fall through to upsertMessage so the stub is emitted
                    }
                    else {
                        // A retry receipt only makes sense for a message from SOMEONE ELSE.
                        // An undecryptable `fromMe` message is the echo of our own account
                        // synced from another of our devices (sender fanout / deviceSentMessage),
                        // encrypted under the ORIGINATING device's session — not under a session
                        // this client holds. Asking for a resend is asking ourselves; the server
                        // answers with `<stream:error><ack/>` and tears the stream down (surfaces
                        // as a 500 "bad session" close, which it is not). Measured 26/08/2026 on a
                        // 6.7.x production client: a burst of 28 `SessionError: No matching
                        // sessions`, all fromMe, and the `<ack>` id inside the stream:error was one
                        // of them. Ack and move on: a retry for our own message cannot bring the
                        // content back, and keeping the connection alive is what matters.
                        if (msg.key.fromMe) {
                            logger.debug({ key: msg.key }, 'undecryptable fromMe message: acking without a retry receipt');
                            acked = true;
                            return sendMessageAck(node);
                        }
                        // Skip retry for expired status messages (>24h old), group status addons included
                        if (msg.statusKind === 'personal' || msg.statusKind === 'group' || msg.isGroupStatus) {
                            const messageAge = unixTimestampSeconds() - toNumber(msg.messageTimestamp);
                            if (messageAge > STATUS_EXPIRY_SECONDS) {
                                logger.debug({ msgId: msg.key.id, messageAge, remoteJid: msg.key.remoteJid }, 'skipping retry for expired status message');
                                acked = true;
                                return sendMessageAck(node);
                            }
                        }
                        logger.debug('[handleMessage] Attempting retry request for failed decryption');
                        // WAWeb only retry-receipts here; server emits PreKeyLow if prekeys run low.
                        await retryMutex.mutex(async () => {
                            try {
                                if (!ws.isOpen) {
                                    logger.debug({ node }, 'Connection closed, skipping retry');
                                    return;
                                }
                                const encNode = getBinaryNodeChild(node, 'enc');
                                await sendRetryRequest(node, !encNode, msg.statusKind);
                                if (retryRequestDelayMs) {
                                    await delay(retryRequestDelayMs);
                                }
                            }
                            catch (err) {
                                logger.error({ err }, 'Failed to send retry');
                            }
                            acked = true;
                            await sendMessageAck(node, NACK_REASONS.UnhandledError);
                        });
                    }
                }
                else {
                    if (messageRetryManager && msg.key.id) {
                        messageRetryManager.cancelPendingPhoneRequest(msg.key.id);
                    }
                    const isNewsletter = isJidNewsletter(msg.key.remoteJid);
                    if (!isNewsletter) {
                        // no type in the receipt => message delivered
                        let type = undefined;
                        let participant = msg.key.participant;
                        if (category === 'peer') {
                            // special peer message
                            type = 'peer_msg';
                        }
                        else if (msg.key.fromMe) {
                            // message was sent by us from a different device
                            type = 'sender';
                            // need to specially handle this case
                            if (isLidUser(msg.key.remoteJid) || isLidUser(msg.key.remoteJidAlt)) {
                                participant = author; // TODO: investigate sending receipts to LIDs and not PNs
                            }
                        }
                        else if (!sendActiveReceipts) {
                            type = 'inactive';
                        }
                        acked = true;
                        await sendReceipt(msg.key.remoteJid, participant, [msg.key.id], type, msg.statusKind === 'personal' || msg.statusKind === 'channel' || isGroupStatusStanza(node) ? 'status' : undefined);
                        // send ack for history message
                        const isAnyHistoryMsg = getHistoryMsg(msg.message);
                        if (isAnyHistoryMsg) {
                            const jid = jidNormalizedUser(msg.key.remoteJid);
                            await sendReceipt(jid, undefined, [msg.key.id], 'hist_sync'); // TODO: investigate
                        }
                    }
                    else {
                        acked = true;
                        await sendMessageAck(node);
                        logger.debug({ key: msg.key }, 'processed newsletter message without receipts');
                    }
                }
                learnUsernames(getMessageKeyUsernames(msg.key));
                if (msg.message?.conditionalRevealMessage) {
                    await preProcessScheduledMessage(node, msg);
                }
                else if (msg.message?.protocolMessage?.type === proto.Message.ProtocolMessage.Type.MESSAGE_UNSCHEDULE) {
                    // the message will not be revealed; processMessage removes it like a revoke
                    const revealKeyId = parseScheduledMessageMeta(node)?.revealKeyId;
                    if (revealKeyId) {
                        await scheduledMessageLocks.mutex(revealKeyId, async () => {
                            const pendingKey = pendingScheduledMessageCacheKey(revealKeyId);
                            if (await scheduledMessageCache.get(pendingKey)) {
                                await scheduledMessageCache.del(pendingKey);
                            }
                            else {
                                // a reveal may have claimed it already; it checks this mark before it emits
                                await scheduledMessageCache.set(cancelledScheduledMessageCacheKey(revealKeyId), true);
                            }
                        });
                    }
                }
                cleanMessage(msg, authState.creds.me.id, authState.creds.me.lid);
                await upsertMessage(msg, isOfflineNode(node) ? 'append' : 'notify');
            });
        }
        catch (error) {
            logger.error({ error, node: binaryNodeToString(node) }, 'error in handling message');
            if (!acked) {
                await sendMessageAck(node, NACK_REASONS.UnhandledError).catch(ackErr => logger.error({ ackErr }, 'failed to ack message after error'));
            }
        }
    };
    let callStanzaHandler;
    /**
     * Registers a handler that sees every `<call>` stanza before LlamaBaileys processes it and may
     * take over the stanza's ack. Replaces any handler set before; pass `undefined` to remove it.
     */
    const setCallStanzaHandler = (handler) => {
        callStanzaHandler = handler;
    };
    /** Handler decisions for call stanzas that processNode passed on to handleCall */
    const callHandlerAcks = new WeakMap();
    /** Runs the registered handler, if any; resolves with true when the handler owns the ack. */
    const runCallStanzaHandler = (node) => {
        const handler = callStanzaHandler;
        if (!handler) {
            return undefined;
        }
        const handled = (decision) => !!decision && typeof decision === 'object' && decision.ack === 'handled';
        const failed = (err) => {
            logger.error({ err, node: binaryNodeToString(node) }, 'call stanza handler failed');
            return false;
        };
        try {
            return Promise.resolve(handler(node)).then(handled, failed);
        }
        catch (err) {
            return Promise.resolve(failed(err));
        }
    };
    const handleCall = async (node) => {
        // processNode runs the handler on arrival, before a stanza can wait in the offline queue
        const handlerAck = callHandlerAcks.has(node) ? callHandlerAcks.get(node) : runCallStanzaHandler(node);
        callHandlerAcks.delete(node);
        try {
            const { attrs } = node;
            const [infoChild] = getAllBinaryNodeChildren(node);
            if (!infoChild) {
                throw new HttpError('Missing call info in call node');
            }
            const status = getCallStatusFromNode(infoChild);
            const callId = infoChild.attrs['call-id'];
            const from = infoChild.attrs.from || infoChild.attrs['call-creator'];
            const creator = infoChild.attrs['call-creator'] || from;
            const creatorLidUser = isLidUser(creator) || isHostedLidUser(creator) ? jidDecode(creator)?.user : undefined;
            const call = {
                chatId: attrs.from,
                from,
                callerPn: infoChild.attrs['caller_pn'],
                id: callId,
                date: attrs.t === undefined ? new Date() : new Date(+attrs.t * 1000),
                offline: isOfflineNode(node),
                status
            };
            if (status === 'relaylatency') {
                const latencyValue = infoChild.attrs.latency || infoChild.attrs['latency_ms'] || infoChild.attrs['latency-ms'];
                const latencyMs = latencyValue ? Number(latencyValue) : undefined;
                if (Number.isFinite(latencyMs)) {
                    call.latencyMs = latencyMs;
                }
            }
            await callLocks.mutex(callId, async () => {
                if (status === 'offer') {
                    call.isVideo = !!getBinaryNodeChild(infoChild, 'video');
                    call.isGroup = infoChild.attrs.type === 'group' || !!infoChild.attrs['group-jid'];
                    call.groupJid = infoChild.attrs['group-jid'];
                    await callOfferCache.set(call.id, call);
                }
                else {
                    const existingCall = await callOfferCache.get(call.id);
                    // use existing call info to populate this event
                    mergeCallEvent(call, existingCall);
                    // the offer carries the caller's LID; resolve (and remember) its PN when the event does not
                    if (!call.callerPn && creatorLidUser) {
                        const lidJid = `${creatorLidUser}@lid`;
                        const pn = await signalRepository.lidMapping.getPNForLID(lidJid).catch(err => {
                            logger.debug({ err }, 'failed to resolve call caller PN from LID');
                            return null;
                        });
                        if (pn) {
                            call.callerPn = jidNormalizedUser(pn);
                            await signalRepository.lidMapping.storeLIDPNMappings([{ lid: lidJid, pn: call.callerPn }]).catch(err => {
                                logger.debug({ err }, 'failed to store call caller LID-PN mapping');
                            });
                        }
                    }
                }
                // delete data once call has ended
                if (status === 'reject' || status === 'accept' || status === 'timeout' || status === 'terminate') {
                    await callOfferCache.del(call.id);
                }
                ev.emit('call', [call]);
            });
        }
        catch (error) {
            logger.error({ error, node: binaryNodeToString(node) }, 'error in handling call');
        }
        finally {
            if (!handlerAck || !(await handlerAck)) {
                await sendMessageAck(node).catch(ackErr => logger.error({ ackErr }, 'failed to ack call'));
            }
        }
    };
    const handleBadAck = async ({ attrs }) => {
        const key = { remoteJid: attrs.from, fromMe: true, id: attrs.id };
        // current hypothesis is that if pash is sent in the ack
        // it means -- the message hasn't reached all devices yet
        // we'll retry sending the message here
        if (attrs.phash) {
            await recoverPHashMismatch(key);
        }
        // error in acknowledgement,
        // device could not display the message
        if (attrs.error) {
            const isReachoutTimelocked = attrs.error === String(NACK_REASONS.SenderReachoutTimelocked);
            if (attrs.error === SERVER_ERROR_CODES.MessageAccountRestriction) {
                // 463 = 1:1 message missing privacy token (tctoken). Usually means the
                // account is restricted: WhatsApp blocks starting new chats but preserves
                // existing ones, since established chats already carry a tctoken.
                // WA Web prevents this client-side (disables the compose bar).
                // No retry — retrying counts as another "reach out" and worsens the restriction.
                logger.warn({ msgId: attrs.id, from: attrs.from }, 'error 463: account restricted or missing tctoken for contact');
                const ackFrom = attrs.from;
                if (ackFrom && !inFlight463Recoveries.has(ackFrom)) {
                    inFlight463Recoveries.add(ackFrom);
                    void (async () => {
                        try {
                            const getPNForLID = signalRepository.lidMapping.getPNForLID.bind(signalRepository.lidMapping);
                            const tcStorageJid = await resolveTcTokenJid(ackFrom, getLIDForPN);
                            const issueJid = await resolveIssuanceJid(ackFrom, sock.serverProps.lidTrustedTokenIssueToLid, getLIDForPN, getPNForLID);
                            const result = await issuePrivacyTokens([issueJid], unixTimestampSeconds());
                            await storeTcTokensFromIqResult({
                                result,
                                fallbackJid: tcStorageJid,
                                keys: authState.keys,
                                getLIDForPN,
                                onNewJidStored: trackTcTokenJid
                            });
                            logger.debug({ from: ackFrom }, 'completed 463 token recovery issuance');
                        }
                        catch (err) {
                            logger.debug({ from: ackFrom, err: err?.message }, 'failed 463 token recovery issuance');
                        }
                        finally {
                            inFlight463Recoveries.delete(ackFrom);
                        }
                    })();
                }
            }
            else if (attrs.error === SERVER_ERROR_CODES.SmaxInvalid) {
                logger.warn({ msgId: attrs.id, from: attrs.from }, 'smax-invalid (479): stanza rejected by server — likely stale device session or malformed addressing');
            }
            else if (isReachoutTimelocked) {
                // user is temporarily restricted, fetch current restriction details
                await fetchAccountReachoutTimelock().catch(err => logger.warn({ err }, 'failed to fetch reachout timelock'));
                logger.warn({ attrs }, 'received error in ack');
            }
            else {
                logger.warn({ attrs }, 'received error in ack');
            }
            ev.emit('messages.update', [
                {
                    key,
                    update: {
                        status: WAMessageStatus.ERROR,
                        messageStubParameters: isReachoutTimelocked ? [attrs.error, ACCOUNT_RESTRICTED_TEXT] : [attrs.error]
                    }
                }
            ]);
        }
    };
    /// processes a node with the given function
    /// and adds the task to the existing buffer if we're buffering events
    const processNodeWithBuffer = async (node, identifier, exec) => {
        ev.buffer();
        await execTask();
        ev.flush();
        function execTask() {
            return exec(node, false).catch(err => onUnexpectedError(err, identifier));
        }
    };
    const offlineNodeProcessor = makeOfflineNodeProcessor(new Map([
        ['message', handleMessage],
        ['call', handleCall],
        ['receipt', handleReceipt],
        ['notification', handleNotification]
    ]), {
        isWsOpen: () => ws.isOpen,
        onUnexpectedError,
        yieldToEventLoop: () => new Promise(resolve => setImmediate(resolve))
    });
    const processNode = async (type, node, identifier, exec) => {
        // Fast path: ack and drop ignored JIDs before entering the buffer/queue
        const from = node.attrs.from;
        let ignoreJid = from;
        if (type === 'receipt' && from) {
            const attrs = node.attrs;
            const isLid = attrs.from.includes('lid');
            const isNodeFromMe = areJidsSameUser(attrs.participant || attrs.from, isLid ? authState.creds.me?.lid : authState.creds.me?.id);
            ignoreJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient;
        }
        if (ignoreJid && ignoreJid !== S_WHATSAPP_NET && shouldIgnoreJid(ignoreJid)) {
            await sendMessageAck(node, type === 'message' ? NACK_REASONS.UnhandledError : undefined);
            return;
        }
        if (type === 'call') {
            callHandlerAcks.set(node, runCallStanzaHandler(node));
        }
        const isOffline = isOfflineNode(node);
        if (isOffline) {
            offlineNodeProcessor.enqueue(type, node);
        }
        else {
            await processNodeWithBuffer(node, identifier, exec);
        }
    };
    // recv a message
    ws.on('CB:message', async (node) => {
        await processNode('message', node, 'processing message', handleMessage);
    });
    ws.on('CB:call', async (node) => {
        await processNode('call', node, 'handling call', handleCall);
    });
    ws.on('CB:receipt', async (node) => {
        await processNode('receipt', node, 'handling receipt', handleReceipt);
    });
    ws.on('CB:notification', async (node) => {
        await processNode('notification', node, 'handling notification', handleNotification);
    });
    // Some accounts now get contacts' statuses as a top-level <status> stanza
    // instead of <message from="status@broadcast">. It isn't decoded here, but it
    // must be acked: the server ends the stream about 50 minutes later otherwise.
    ws.on('CB:status', (node) => {
        sendMessageAck(node).catch(error => onUnexpectedError(error, 'acking status'));
    });
    ws.on('CB:ack,class:message', (node) => {
        handleBadAck(node).catch(error => onUnexpectedError(error, 'handling bad ack'));
    });
    ev.on('call', async ([call]) => {
        if (!call) {
            return;
        }
        // missed call + group call notification message generation
        if (call.status === 'timeout' || (call.status === 'offer' && call.isGroup)) {
            const msg = {
                key: {
                    remoteJid: call.chatId,
                    id: call.id,
                    fromMe: false
                },
                messageTimestamp: unixTimestampSeconds(call.date)
            };
            if (call.status === 'timeout') {
                if (call.isGroup) {
                    msg.messageStubType = call.isVideo
                        ? WAMessageStubType.CALL_MISSED_GROUP_VIDEO
                        : WAMessageStubType.CALL_MISSED_GROUP_VOICE;
                }
                else {
                    msg.messageStubType = call.isVideo ? WAMessageStubType.CALL_MISSED_VIDEO : WAMessageStubType.CALL_MISSED_VOICE;
                }
            }
            else {
                msg.message = { call: { callKey: Buffer.from(call.id) } };
            }
            const protoMsg = proto.WebMessageInfo.fromObject(msg);
            await upsertMessage(protoMsg, call.offline ? 'append' : 'notify');
        }
    });
    /** timestamp of last tctoken prune run — throttles to once per 24h */
    let lastTcTokenPruneTs = 0;
    /** dedupe in-flight 463 recovery token issuance by target JID */
    const inFlight463Recoveries = new Set();
    ev.on('connection.update', ({ isOnline, connection }) => {
        if (typeof isOnline !== 'undefined') {
            sendActiveReceipts = isOnline;
            logger.trace(`sendActiveReceipts set to "${sendActiveReceipts}"`);
        }
        // Flush pending tctoken index save on disconnect to avoid writing after close
        if (connection === 'close' && tcTokenIndexTimer) {
            clearTimeout(tcTokenIndexTimer);
            tcTokenIndexTimer = undefined;
            // Best-effort flush — may fail if store is already closed
            try {
                void Promise.resolve(flushTcTokenIndex()).catch(() => { });
            }
            catch {
                /* ignore sync errors */
            }
        }
        // Prune expired tctokens when coming online, at most once per 24 hours
        // Matches WA Web's CLEAN_TC_TOKENS task
        // Note: don't gate on tcTokenKnownJids.size — the index may still be loading
        if (isOnline) {
            const now = Date.now();
            const DAY_MS = 24 * 60 * 60 * 1000;
            if (now - lastTcTokenPruneTs >= DAY_MS) {
                lastTcTokenPruneTs = now;
                void pruneExpiredTcTokens();
            }
        }
    });
    registerSocketEndHandler(() => {
        if (!config.msgRetryCounterCache && msgRetryCache.close) {
            msgRetryCache.close();
        }
        if (!config.callOfferCache && callOfferCache.close) {
            callOfferCache.close();
        }
        identityAssertDebounce.flushAll();
        sendActiveReceipts = false;
    });
    async function pruneExpiredTcTokens() {
        try {
            await tcTokenIndexLoaded;
            // Union with the persisted index picks up JIDs added by other layers
            // (history sync) without needing inter-module wiring.
            const persisted = await readTcTokenIndex(authState.keys);
            const allJids = new Set(tcTokenKnownJids);
            for (const jid of persisted)
                allJids.add(jid);
            if (!allJids.size)
                return;
            const jids = [...allJids];
            const allTokens = await authState.keys.get('tctoken', jids);
            const writes = {};
            const survivors = new Set();
            let mutated = 0;
            for (const jid of jids) {
                const entry = allTokens[jid];
                if (!entry) {
                    // Tracked but nothing in store — drop from index.
                    mutated++;
                    continue;
                }
                const hasPeerToken = !!entry.token?.length;
                const peerTokenExpired = hasPeerToken && isTcTokenExpired(entry.timestamp);
                const hasSenderTs = entry.senderTimestamp !== undefined;
                const senderTsExpired = hasSenderTs && isTcTokenExpired(entry.senderTimestamp);
                const keepPeerToken = hasPeerToken && !peerTokenExpired;
                const keepSenderTs = hasSenderTs && !senderTsExpired;
                if (!keepPeerToken && !keepSenderTs) {
                    writes[jid] = null;
                    mutated++;
                }
                else if (peerTokenExpired && keepSenderTs) {
                    writes[jid] = { token: Buffer.alloc(0), senderTimestamp: entry.senderTimestamp };
                    survivors.add(jid);
                    mutated++;
                }
                else {
                    survivors.add(jid);
                }
            }
            if (mutated === 0)
                return;
            await authState.keys.set({
                tctoken: {
                    ...writes,
                    [TC_TOKEN_INDEX_KEY]: {
                        token: Buffer.from(JSON.stringify([...survivors]))
                    }
                }
            });
            tcTokenKnownJids.clear();
            for (const jid of survivors)
                tcTokenKnownJids.add(jid);
            logger.debug({ mutated, remaining: survivors.size }, 'pruned expired tctokens');
        }
        catch (err) {
            logger.warn({ err: err?.message }, 'failed to prune expired tctokens');
        }
    }
    return {
        ...sock,
        sendMessageAck,
        sendRetryRequest,
        rejectCall,
        fetchMessageHistory,
        requestPlaceholderResend,
        setCallStanzaHandler,
        messageRetryManager,
        getCachedMessage
    };
};
