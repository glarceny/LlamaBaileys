import { expandAppStateKeys } from 'baileys-core';
import { proto } from '../../WAProto/index.js';
import { HttpError } from '../Addon/index.js';
import { LabelAssociationType } from '../Types/LabelAssociation.js';
import { getBinaryNodeChild, getBinaryNodeChildren, isJidGroup, jidNormalizedUser } from '../WABinary/index.js';
import { aesDecrypt, aesEncrypt, hmacSign } from './crypto.js';
import { toNumber } from './generics.js';
import { GROUP_HISTORY_TOGGLE_ACTION, GroupHistoryToggleMode } from './group-history.js';
import { LT_HASH_ANTI_TAMPERING } from './lt-hash.js';
import { downloadContentFromMessage } from './messages-media.js';
import { emitSyncActionResults, processContactAction } from './sync-action-utils.js';
const mutationKeys = (keydata) => {
    const keys = expandAppStateKeys(keydata);
    return {
        indexKey: keys.indexKey,
        valueEncryptionKey: keys.valueEncryptionKey,
        valueMacKey: keys.valueMacKey,
        snapshotMacKey: keys.snapshotMacKey,
        patchMacKey: keys.patchMacKey
    };
};
const generateMac = (operation, data, keyId, key) => {
    const opByte = operation === proto.SyncdMutation.SyncdOperation.SET ? 0x01 : 0x02;
    const keyIdBuffer = typeof keyId === 'string' ? Buffer.from(keyId, 'base64') : keyId;
    const keyData = new Uint8Array(1 + keyIdBuffer.length);
    keyData[0] = opByte;
    keyData.set(keyIdBuffer, 1);
    const last = new Uint8Array(8);
    last[7] = keyData.length;
    const total = new Uint8Array(keyData.length + data.length + last.length);
    total.set(keyData, 0);
    total.set(data, keyData.length);
    total.set(last, keyData.length + data.length);
    const hmac = hmacSign(total, key, 'sha512');
    return hmac.subarray(0, 32);
};
const to64BitNetworkOrder = (e) => {
    const buff = Buffer.alloc(8);
    buff.writeUint32BE(e, 4);
    return buff;
};
/**
 * How many versions of one app-state sync key id are kept.
 *
 * A key id is only the sharing device id and an epoch, and WhatsApp can share
 * two different keys under the same id. Records encrypted with either key can
 * stay live in a collection, so overwriting the older key makes those records
 * undecryptable and the whole snapshot fails with "decryption failed".
 * The key received last stays under the plain id; the key it replaced is kept
 * under `${id}.1`, `${id}.2`, ...
 */
export const MAX_APP_STATE_SYNC_KEY_VERSIONS = 4;
export const getAppStateSyncKeyVersionIds = (keyId) => {
    const ids = [keyId];
    for (let i = 1; i < MAX_APP_STATE_SYNC_KEY_VERSIONS; i++)
        ids.push(`${keyId}.${i}`);
    return ids;
};
const sameBytes = (a, b) => !!a?.length && !!b?.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
/**
 * Stores a shared app-state sync key without losing a different key that was
 * stored earlier under the same id. Earlier keys go to `${id}.1` (replaced
 * most recently) through `${id}.3`; when all are used, the oldest is dropped.
 * Returns true when the key it replaced was kept.
 */
export const storeAppStateSyncKey = async (keyStore, keyId, keyData) => {
    const ids = getAppStateSyncKeyVersionIds(keyId);
    const stored = await keyStore.get('app-state-sync-key', ids);
    const current = stored[keyId];
    const write = { [keyId]: keyData };
    const keep = !!current?.keyData?.length && !sameBytes(current.keyData, keyData.keyData);
    if (keep) {
        const earlier = [current];
        for (const id of ids.slice(1)) {
            const data = stored[id];
            if (data?.keyData?.length &&
                !sameBytes(data.keyData, keyData.keyData) &&
                !earlier.some(key => sameBytes(key.keyData, data.keyData))) {
                earlier.push(data);
            }
        }
        ids.slice(1).forEach((id, i) => {
            if (earlier[i] || stored[id])
                write[id] = earlier[i] ?? null;
        });
    }
    await keyStore.set({ 'app-state-sync-key': write });
    return keep;
};
/**
 * Every stored version of an app-state sync key id, the key received last
 * first and deduplicated by key bytes. Empty when no version is stored.
 */
const getAppStateSyncKeyCandidates = async (getAppStateSyncKey, keyId) => {
    const base64Key = Buffer.from(keyId).toString('base64');
    const candidates = [];
    for (const versionId of getAppStateSyncKeyVersionIds(base64Key)) {
        const keyEnc = await getAppStateSyncKey(versionId);
        if (!keyEnc?.keyData?.length)
            continue;
        if (candidates.some(candidate => sameBytes(candidate.keyData, keyEnc.keyData)))
            continue;
        candidates.push({ keyData: keyEnc.keyData, keys: mutationKeys(keyEnc.keyData) });
    }
    return candidates;
};
export const makeLtHashGenerator = ({ indexValueMap, hash }) => {
    indexValueMap = { ...indexValueMap };
    const addBuffs = [];
    const subBuffs = [];
    return {
        mix: ({ indexMac, valueMac, operation }) => {
            const indexMacBase64 = Buffer.from(indexMac).toString('base64');
            const prevOp = indexValueMap[indexMacBase64];
            if (operation === proto.SyncdMutation.SyncdOperation.REMOVE) {
                if (!prevOp) {
                    // WA Web does not throw here — it logs a warning and skips the subtract.
                    // The missing REMOVE will cause an LTHash mismatch, which is handled
                    // by the MAC validation layer (snapshot recovery or retry).
                    return;
                }
                // remove from index value mac, since this mutation is erased
                delete indexValueMap[indexMacBase64];
            }
            else {
                addBuffs.push(valueMac);
                // add this index into the history map
                indexValueMap[indexMacBase64] = { valueMac };
            }
            if (prevOp) {
                subBuffs.push(prevOp.valueMac);
            }
        },
        finish: () => {
            const result = LT_HASH_ANTI_TAMPERING.subtractThenAdd(hash, subBuffs, addBuffs);
            return {
                hash: Buffer.from(result),
                indexValueMap
            };
        }
    };
};
const generateSnapshotMac = (lthash, version, name, key) => {
    const total = Buffer.concat([lthash, to64BitNetworkOrder(version), Buffer.from(name, 'utf-8')]);
    return hmacSign(total, key, 'sha256');
};
const generatePatchMac = (snapshotMac, valueMacs, version, type, key) => {
    const total = Buffer.concat([snapshotMac, ...valueMacs, to64BitNetworkOrder(version), Buffer.from(type, 'utf-8')]);
    return hmacSign(total, key);
};
export const newLTHashState = () => ({ version: 0, hash: Buffer.alloc(128), indexValueMap: {} });
export const ensureLTHashStateVersion = (state) => {
    if (typeof state.version !== 'number' || isNaN(state.version)) {
        state.version = 0;
    }
    return state;
};
export const MAX_SYNC_ATTEMPTS = 2;
/**
 * Check if an error is a missing app state sync key.
 * WA Web treats these as "Blocked" (waits for key arrival), not fatal.
 * In Baileys we retry with a snapshot which may use a different key.
 */
export const isMissingKeyError = (error) => {
    return error?.data?.isMissingKey === true;
};
/**
 * Determines if an app state sync error is unrecoverable.
 * TypeError indicates a WASM crash; otherwise we give up after MAX_SYNC_ATTEMPTS.
 * Missing keys are NOT checked here — they are handled separately as "Blocked".
 */
export const isAppStateSyncIrrecoverable = (error, attempts) => {
    return attempts >= MAX_SYNC_ATTEMPTS || error?.name === 'TypeError';
};
export const encodeSyncdPatch = async ({ type, index, syncAction, apiVersion, operation }, myAppStateKeyId, state, getAppStateSyncKey) => {
    const key = !!myAppStateKeyId ? await getAppStateSyncKey(myAppStateKeyId) : undefined;
    if (!key) {
        throw new HttpError(`myAppStateKey ("${myAppStateKeyId}") not present`, { data: { isMissingKey: true } });
    }
    const encKeyId = Buffer.from(myAppStateKeyId, 'base64');
    state = { ...state, indexValueMap: { ...state.indexValueMap } };
    const indexBuffer = Buffer.from(JSON.stringify(index));
    const dataProto = proto.SyncActionData.fromObject({
        index: indexBuffer,
        value: syncAction,
        padding: new Uint8Array(0),
        version: apiVersion
    });
    const encoded = proto.SyncActionData.encode(dataProto).finish();
    const keyValue = mutationKeys(key.keyData);
    const encValue = aesEncrypt(encoded, keyValue.valueEncryptionKey);
    const valueMac = generateMac(operation, encValue, encKeyId, keyValue.valueMacKey);
    const indexMac = hmacSign(indexBuffer, keyValue.indexKey);
    // update LT hash
    const generator = makeLtHashGenerator(state);
    generator.mix({ indexMac, valueMac, operation });
    Object.assign(state, generator.finish());
    state.version += 1;
    const snapshotMac = generateSnapshotMac(state.hash, state.version, type, keyValue.snapshotMacKey);
    const patch = {
        patchMac: generatePatchMac(snapshotMac, [valueMac], state.version, type, keyValue.patchMacKey),
        snapshotMac: snapshotMac,
        keyId: { id: encKeyId },
        mutations: [
            {
                operation: operation,
                record: {
                    index: {
                        blob: indexMac
                    },
                    value: {
                        blob: Buffer.concat([encValue, valueMac])
                    },
                    keyId: { id: encKeyId }
                }
            }
        ]
    };
    const base64Index = indexMac.toString('base64');
    state.indexValueMap[base64Index] = { valueMac };
    return { patch, state };
};
export const decodeSyncdMutations = async (msgMutations, initialState, getAppStateSyncKey, onMutation, validateMacs) => {
    const ltGenerator = makeLtHashGenerator(initialState);
    const keyCandidatesCache = new Map();
    // indexKey used to HMAC sign record.index.blob
    // valueEncryptionKey used to AES-256-CBC encrypt record.value.blob[0:-32]
    // the remaining record.value.blob[0:-32] is the mac, it the HMAC sign of key.keyId + decoded proto data + length of bytes in keyId
    for (const msgMutation of msgMutations) {
        // if it's a syncdmutation, get the operation property
        // otherwise, if it's only a record -- it'll be a SET mutation
        const operation = 'operation' in msgMutation ? msgMutation.operation : proto.SyncdMutation.SyncdOperation.SET;
        const record = 'record' in msgMutation && !!msgMutation.record ? msgMutation.record : msgMutation;
        let candidates;
        try {
            candidates = await getKeyCandidates(record.keyId.id);
        }
        catch (err) {
            // Missing-key errors must propagate so the orchestrator can park the
            // collection (Blocked) and retry when APP_STATE_SYNC_KEY_SHARE arrives.
            // Other errors → individual record corruption, skip and keep going.
            if (isMissingKeyError(err))
                throw err;
            continue;
        }
        const content = record.value.blob;
        const encContent = content.subarray(0, -32);
        const ogValueMac = content.subarray(-32);
        // A key id can have several stored versions. Give the record the version
        // whose value MAC matches it; the first candidate is the key received last.
        let key = candidates[0].keys;
        if (validateMacs) {
            if (candidates.length > 1) {
                const match = candidates.find(candidate => Buffer.compare(generateMac(operation, encContent, record.keyId.id, candidate.keys.valueMacKey), ogValueMac) === 0);
                if (match)
                    key = match.keys;
            }
            const contentHmac = generateMac(operation, encContent, record.keyId.id, key.valueMacKey);
            if (Buffer.compare(contentHmac, ogValueMac) !== 0) {
                // HMAC verification failed — skip this record
                continue;
            }
        }
        let result;
        try {
            result = aesDecrypt(encContent, key.valueEncryptionKey);
        }
        catch {
            // decrypt failed — skip this record instead of aborting
            continue;
        }
        let syncAction;
        try {
            syncAction = proto.SyncActionData.decode(result);
        }
        catch {
            // Decrypted but not a SyncActionData - skip this record like a decrypt failure
            // instead of losing every other record in the collection. Its value MAC checked
            // out, so the server's LTHash includes it: mix it in anyway, or verifying the
            // collection's LTHash would fail and force a resync.
            ltGenerator.mix({
                indexMac: record.index.blob,
                valueMac: ogValueMac,
                operation: operation
            });
            continue;
        }
        if (validateMacs) {
            const hmac = hmacSign(syncAction.index, key.indexKey);
            if (Buffer.compare(hmac, record.index.blob) !== 0) {
                throw new HttpError('HMAC index verification failed');
            }
        }
        const indexStr = Buffer.from(syncAction.index).toString();
        onMutation({ syncAction, index: JSON.parse(indexStr), operation });
        ltGenerator.mix({
            indexMac: record.index.blob,
            valueMac: ogValueMac,
            operation: operation
        });
    }
    return ltGenerator.finish();
    async function getKeyCandidates(keyId) {
        const base64Key = Buffer.from(keyId).toString('base64');
        const cached = keyCandidatesCache.get(base64Key);
        if (cached) {
            return cached;
        }
        const candidates = await getAppStateSyncKeyCandidates(getAppStateSyncKey, keyId);
        if (!candidates.length) {
            throw new HttpError(`failed to find key "${base64Key}" to decode mutation`, {
                data: { isMissingKey: true, msgMutations }
            });
        }
        keyCandidatesCache.set(base64Key, candidates);
        return candidates;
    }
};
export const decodeSyncdPatch = async (msg, name, initialState, getAppStateSyncKey, onMutation, validateMacs) => {
    if (validateMacs) {
        const base64Key = Buffer.from(msg.keyId.id).toString('base64');
        const mainKeys = await getAppStateSyncKeyCandidates(getAppStateSyncKey, msg.keyId.id);
        if (!mainKeys.length) {
            throw new HttpError(`failed to find key "${base64Key}" to decode patch`, { data: { isMissingKey: true, msg } });
        }
        const mutationmacs = msg.mutations.map(mutation => mutation.record.value.blob.slice(-32));
        // A patch is signed with one version of the key id; accept the patch if any stored version matches.
        const patchMacMatches = mainKeys.some(mainKey => Buffer.compare(generatePatchMac(msg.snapshotMac, mutationmacs, toNumber(msg.version.version), name, mainKey.keys.patchMacKey), msg.patchMac) === 0);
        if (!patchMacMatches) {
            throw new HttpError('Invalid patch mac');
        }
    }
    const result = await decodeSyncdMutations(msg.mutations, initialState, getAppStateSyncKey, onMutation, validateMacs);
    return result;
};
export const extractSyncdPatches = async (result, options) => {
    const syncNode = getBinaryNodeChild(result, 'sync');
    const collectionNodes = getBinaryNodeChildren(syncNode, 'collection');
    const final = {};
    await Promise.all(collectionNodes.map(async (collectionNode) => {
        const patchesNode = getBinaryNodeChild(collectionNode, 'patches');
        const patches = getBinaryNodeChildren(patchesNode || collectionNode, 'patch');
        const snapshotNode = getBinaryNodeChild(collectionNode, 'snapshot');
        const syncds = [];
        const name = collectionNode.attrs.name;
        const hasMorePatches = collectionNode.attrs.has_more_patches === 'true';
        let snapshot = undefined;
        if (snapshotNode && !!snapshotNode.content) {
            if (!Buffer.isBuffer(snapshotNode)) {
                snapshotNode.content = Buffer.from(Object.values(snapshotNode.content));
            }
            const blobRef = proto.ExternalBlobReference.decode(snapshotNode.content);
            const data = await downloadExternalBlob(blobRef, options);
            snapshot = proto.SyncdSnapshot.decode(data);
        }
        for (let { content } of patches) {
            if (content) {
                if (!Buffer.isBuffer(content)) {
                    content = Buffer.from(Object.values(content));
                }
                const syncd = proto.SyncdPatch.decode(content);
                if (!syncd.version) {
                    syncd.version = { version: +collectionNode.attrs.version + 1 };
                }
                syncds.push(syncd);
            }
        }
        final[name] = { patches: syncds, hasMorePatches, snapshot };
    }));
    return final;
};
export const downloadExternalBlob = async (blob, options) => {
    const stream = await downloadContentFromMessage(blob, 'md-app-state', { options });
    const bufferArray = [];
    for await (const chunk of stream) {
        bufferArray.push(chunk);
    }
    return Buffer.concat(bufferArray);
};
export const downloadExternalPatch = async (blob, options) => {
    const buffer = await downloadExternalBlob(blob, options);
    const syncData = proto.SyncdMutations.decode(buffer);
    return syncData;
};
export const decodeSyncdSnapshot = async (name, snapshot, getAppStateSyncKey, minimumVersionNumber, validateMacs = true, logger) => {
    const newState = newLTHashState();
    newState.version = toNumber(snapshot.version.version);
    const mutationMap = {};
    const areMutationsRequired = typeof minimumVersionNumber === 'undefined' || newState.version > minimumVersionNumber;
    const { hash, indexValueMap } = await decodeSyncdMutations(snapshot.records, newState, getAppStateSyncKey, areMutationsRequired
        ? mutation => {
            const index = mutation.syncAction.index?.toString();
            mutationMap[index] = mutation;
        }
        : () => { }, validateMacs);
    newState.hash = hash;
    newState.indexValueMap = indexValueMap;
    if (validateMacs) {
        const base64Key = Buffer.from(snapshot.keyId.id).toString('base64');
        const keyCandidates = await getAppStateSyncKeyCandidates(getAppStateSyncKey, snapshot.keyId.id);
        if (!keyCandidates.length) {
            throw new HttpError(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } });
        }
        const computedSnapshotMacMatches = keyCandidates.some(result => Buffer.compare(snapshot.mac, generateSnapshotMac(newState.hash, newState.version, name, result.keys.snapshotMacKey)) === 0);
        if (!computedSnapshotMacMatches) {
            // LTHash verification may fail when decodeSyncdMutations skipped undecryptable
            // records (poisoned server-side snapshot); the aggregate client hash diverges
            // from the server-computed mac. Fall through with a warning so the session stays
            // alive with partial state, symmetric to how decodePatches handles its own
            // LTHash mismatch a few lines below.
            logger?.warn({ name, version: newState.version }, 'LTHash verification failed on snapshot, continuing with partial state');
        }
    }
    return {
        state: newState,
        mutationMap
    };
};
export const decodePatches = async (name, syncds, initial, getAppStateSyncKey, options, minimumVersionNumber, logger, validateMacs = true) => {
    const newState = {
        ...initial,
        indexValueMap: { ...initial.indexValueMap }
    };
    const mutationMap = {};
    for (const syncd of syncds) {
        const { version, keyId, snapshotMac } = syncd;
        if (syncd.externalMutations) {
            logger?.trace({ name, version }, 'downloading external patch');
            const ref = await downloadExternalPatch(syncd.externalMutations, options);
            logger?.debug({ name, version, mutations: ref.mutations.length }, 'downloaded external patch');
            syncd.mutations?.push(...ref.mutations);
        }
        const patchVersion = toNumber(version.version);
        newState.version = patchVersion;
        const shouldMutate = typeof minimumVersionNumber === 'undefined' || patchVersion > minimumVersionNumber;
        let decodeResult;
        try {
            decodeResult = await decodeSyncdPatch(syncd, name, newState, getAppStateSyncKey, shouldMutate
                ? mutation => {
                    const index = mutation.syncAction.index?.toString();
                    mutationMap[index] = mutation;
                }
                : () => { }, validateMacs);
        }
        catch (err) {
            if (isMissingKeyError(err))
                throw err;
            logger?.warn({ name, version: patchVersion, error: err.message }, 'failed to decode patch, skipping');
            continue;
        }
        newState.hash = decodeResult.hash;
        newState.indexValueMap = decodeResult.indexValueMap;
        if (validateMacs) {
            const base64Key = Buffer.from(keyId.id).toString('base64');
            const keyCandidates = await getAppStateSyncKeyCandidates(getAppStateSyncKey, keyId.id);
            if (!keyCandidates.length) {
                throw new HttpError(`failed to find key "${base64Key}" to decode mutation`, { data: { isMissingKey: true } });
            }
            const snapshotMacMatches = keyCandidates.some(result => Buffer.compare(snapshotMac, generateSnapshotMac(newState.hash, newState.version, name, result.keys.snapshotMacKey)) === 0);
            if (!snapshotMacMatches) {
                logger?.warn({ name, version: newState.version }, 'LTHash verification failed, skipping remaining patches');
                break;
            }
        }
        // clear memory used up by the mutations
        syncd.mutations = [];
    }
    return { state: newState, mutationMap };
};
export const chatModificationToAppPatch = (mod, jid) => {
    const OP = proto.SyncdMutation.SyncdOperation;
    const getMessageRange = (lastMessages) => {
        let messageRange;
        if (Array.isArray(lastMessages)) {
            const lastMsg = lastMessages[lastMessages.length - 1];
            messageRange = {
                lastMessageTimestamp: lastMsg?.messageTimestamp,
                messages: lastMessages?.length
                    ? lastMessages.map(m => {
                        if (!m.key?.id || !m.key?.remoteJid) {
                            throw new HttpError('Incomplete key', { statusCode: 400, data: m });
                        }
                        if (isJidGroup(m.key.remoteJid) && !m.key.fromMe && !m.key.participant) {
                            throw new HttpError('Expected not from me message to have participant', { statusCode: 400, data: m });
                        }
                        if (!m.messageTimestamp || !toNumber(m.messageTimestamp)) {
                            throw new HttpError('Missing timestamp in last message list', { statusCode: 400, data: m });
                        }
                        if (m.key.participant) {
                            m.key.participant = jidNormalizedUser(m.key.participant);
                        }
                        return m;
                    })
                    : undefined
            };
        }
        else {
            messageRange = lastMessages;
        }
        return messageRange;
    };
    let patch;
    if ('mute' in mod) {
        patch = {
            syncAction: {
                muteAction: {
                    muted: !!mod.mute,
                    muteEndTimestamp: mod.mute || undefined
                }
            },
            index: ['mute', jid],
            type: 'regular_high',
            apiVersion: 2,
            operation: OP.SET
        };
    }
    else if ('archive' in mod) {
        patch = {
            syncAction: {
                archiveChatAction: {
                    archived: !!mod.archive,
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            index: ['archive', jid],
            type: 'regular_low',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('markRead' in mod) {
        patch = {
            syncAction: {
                markChatAsReadAction: {
                    read: mod.markRead,
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            index: ['markChatAsRead', jid],
            type: 'regular_low',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('deleteForMe' in mod) {
        const { timestamp, key, deleteMedia } = mod.deleteForMe;
        patch = {
            syncAction: {
                deleteMessageForMeAction: {
                    deleteMedia,
                    messageTimestamp: timestamp
                }
            },
            index: ['deleteMessageForMe', jid, key.id, key.fromMe ? '1' : '0', '0'],
            type: 'regular_high',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('clear' in mod) {
        patch = {
            syncAction: {
                clearChatAction: {
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            index: ['clearChat', jid, '1' /*the option here is 0 when keep starred messages is enabled*/, '0'],
            type: 'regular_high',
            apiVersion: 6,
            operation: OP.SET
        };
    }
    else if ('pin' in mod) {
        patch = {
            syncAction: {
                pinAction: {
                    pinned: !!mod.pin
                }
            },
            index: ['pin_v1', jid],
            type: 'regular_low',
            apiVersion: 5,
            operation: OP.SET
        };
    }
    else if ('contact' in mod) {
        patch = {
            syncAction: {
                contactAction: mod.contact || {}
            },
            index: ['contact', jid],
            type: 'critical_unblock_low',
            apiVersion: 2,
            operation: mod.contact ? OP.SET : OP.REMOVE
        };
    }
    else if ('disableLinkPreviews' in mod) {
        patch = {
            syncAction: {
                privacySettingDisableLinkPreviewsAction: mod.disableLinkPreviews || {}
            },
            index: ['setting_disableLinkPreviews'],
            type: 'regular',
            apiVersion: 8,
            operation: OP.SET
        };
    }
    else if ('star' in mod) {
        const key = mod.star.messages[0];
        patch = {
            syncAction: {
                starAction: {
                    starred: !!mod.star.star
                }
            },
            index: ['star', jid, key.id, key.fromMe ? '1' : '0', '0'],
            type: 'regular_low',
            apiVersion: 2,
            operation: OP.SET
        };
    }
    else if ('delete' in mod) {
        patch = {
            syncAction: {
                deleteChatAction: {
                    messageRange: getMessageRange(mod.lastMessages)
                }
            },
            index: ['deleteChat', jid, '1'],
            type: 'regular_high',
            apiVersion: 6,
            operation: OP.SET
        };
    }
    else if ('pushNameSetting' in mod) {
        patch = {
            syncAction: {
                pushNameSetting: {
                    name: mod.pushNameSetting
                }
            },
            index: ['setting_pushName'],
            type: 'critical_block',
            apiVersion: 1,
            operation: OP.SET
        };
    }
    else if ('quickReply' in mod) {
        patch = {
            syncAction: {
                quickReplyAction: {
                    count: 0,
                    deleted: mod.quickReply.deleted || false,
                    keywords: [],
                    message: mod.quickReply.message || '',
                    shortcut: mod.quickReply.shortcut || ''
                }
            },
            index: ['quick_reply', mod.quickReply.timestamp || String(Math.floor(Date.now() / 1000))],
            type: 'regular',
            apiVersion: 2,
            operation: OP.SET
        };
    }
    else if ('chatAssignment' in mod) {
        // WAWebChatAssignmentSync clears with SET and an explicitly present empty ID.
        patch = {
            syncAction: { chatAssignment: { deviceAgentId: mod.chatAssignment.agentId } },
            index: ['agentChatAssignment', jidNormalizedUser(jid)],
            type: 'regular',
            apiVersion: 7,
            operation: OP.SET
        };
    }
    else if ('addLabel' in mod) {
        patch = {
            syncAction: {
                labelEditAction: {
                    name: mod.addLabel.name,
                    color: mod.addLabel.color,
                    predefinedId: mod.addLabel.predefinedId,
                    deleted: mod.addLabel.deleted
                }
            },
            index: ['label_edit', mod.addLabel.id],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('addChatLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: true
                }
            },
            index: [LabelAssociationType.Chat, mod.addChatLabel.labelId, jid],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('removeChatLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: false
                }
            },
            index: [LabelAssociationType.Chat, mod.removeChatLabel.labelId, jid],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('addMessageLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: true
                }
            },
            index: [LabelAssociationType.Message, mod.addMessageLabel.labelId, jid, mod.addMessageLabel.messageId, '0', '0'],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('removeMessageLabel' in mod) {
        patch = {
            syncAction: {
                labelAssociationAction: {
                    labeled: false
                }
            },
            index: [
                LabelAssociationType.Message,
                mod.removeMessageLabel.labelId,
                jid,
                mod.removeMessageLabel.messageId,
                '0',
                '0'
            ],
            type: 'regular',
            apiVersion: 3,
            operation: OP.SET
        };
    }
    else if ('groupHistoryToggle' in mod) {
        // WAWebGroupHistoryToggleSync.getGroupHistoryToggleMutation
        patch = {
            syncAction: {
                groupHistoryToggleAction: {
                    groupHistoryToggleMode: mod.groupHistoryToggle ? GroupHistoryToggleMode.ON : GroupHistoryToggleMode.OFF
                }
            },
            index: [GROUP_HISTORY_TOGGLE_ACTION, jid],
            type: 'regular_low',
            apiVersion: 1,
            operation: OP.SET
        };
    }
    else {
        throw new HttpError('not supported');
    }
    patch.syncAction.timestamp = Date.now();
    return patch;
};
export const processSyncAction = (syncAction, ev, me, initialSyncOpts, logger) => {
    const isInitialSync = !!initialSyncOpts;
    const accountSettings = initialSyncOpts?.accountSettings;
    logger?.trace({ syncAction, initialSync: !!initialSyncOpts }, 'processing sync action');
    const { syncAction: { value: action }, index: [type, id, msgId, fromMe] } = syncAction;
    // A REMOVE retracts the mutation at this index, so the retracted action must
    // not be applied again here. WA Web acts on contact removals and reports the
    // others as unsupported; a label is unassigned with a SET whose `labeled` is false.
    if (syncAction.operation === proto.SyncdMutation.SyncdOperation.REMOVE &&
        type !== 'deviceAgent' &&
        type !== 'agentChatAssignment') {
        if (type === 'contact' && id) {
            ev.emit('contacts.update', [{ id, name: undefined, notify: undefined }]);
        }
        return;
    }
    if (action?.muteAction) {
        ev.emit('chats.update', [
            {
                id,
                muteEndTime: action.muteAction?.muted ? toNumber(action.muteAction.muteEndTimestamp) : null,
                conditional: getChatUpdateConditional(id, undefined)
            }
        ]);
    }
    else if (action?.archiveChatAction || type === 'archive' || type === 'unarchive') {
        // okay so we've to do some annoying computation here
        // when we're initially syncing the app state
        // there are a few cases we need to handle
        // 1. if the account unarchiveChats setting is true
        //   a. if the chat is archived, and no further messages have been received -- simple, keep archived
        //   b. if the chat was archived, and the user received messages from the other person afterwards
        //		then the chat should be marked unarchved --
        //		we compare the timestamp of latest message from the other person to determine this
        // 2. if the account unarchiveChats setting is false -- then it doesn't matter,
        //	it'll always take an app state action to mark in unarchived -- which we'll get anyway
        const archiveAction = action?.archiveChatAction;
        const isArchived = archiveAction ? archiveAction.archived : type === 'archive';
        // // basically we don't need to fire an "archive" update if the chat is being marked unarchvied
        // // this only applies for the initial sync
        // if(isInitialSync && !isArchived) {
        // 	isArchived = false
        // }
        const msgRange = !accountSettings?.unarchiveChats ? undefined : archiveAction?.messageRange;
        // logger?.debug({ chat: id, syncAction }, 'message range archive')
        ev.emit('chats.update', [
            {
                id,
                archived: isArchived,
                conditional: getChatUpdateConditional(id, msgRange)
            }
        ]);
    }
    else if (action?.markChatAsReadAction) {
        const markReadAction = action.markChatAsReadAction;
        // basically we don't need to fire an "read" update if the chat is being marked as read
        // because the chat is read by default
        // this only applies for the initial sync
        const isNullUpdate = isInitialSync && markReadAction.read;
        ev.emit('chats.update', [
            {
                id,
                unreadCount: isNullUpdate ? null : !!markReadAction?.read ? 0 : -1,
                conditional: getChatUpdateConditional(id, markReadAction?.messageRange)
            }
        ]);
    }
    else if (action?.deleteMessageForMeAction || type === 'deleteMessageForMe') {
        ev.emit('messages.delete', {
            keys: [
                {
                    remoteJid: id,
                    id: msgId,
                    fromMe: fromMe === '1'
                }
            ]
        });
    }
    else if (action?.contactAction) {
        const results = processContactAction(action.contactAction, id, logger);
        emitSyncActionResults(ev, results);
    }
    else if (action?.pushNameSetting) {
        const name = action?.pushNameSetting?.name;
        if (name && me?.name !== name) {
            ev.emit('creds.update', { me: { ...me, name } });
        }
    }
    else if (action?.pinAction) {
        ev.emit('chats.update', [
            {
                id,
                pinned: action.pinAction?.pinned ? toNumber(action.timestamp) : null,
                conditional: getChatUpdateConditional(id, undefined)
            }
        ]);
    }
    else if (action?.unarchiveChatsSetting) {
        const unarchiveChats = !!action.unarchiveChatsSetting.unarchiveChats;
        ev.emit('creds.update', { accountSettings: { unarchiveChats } });
        logger?.info(`archive setting updated => '${action.unarchiveChatsSetting.unarchiveChats}'`);
        if (accountSettings) {
            accountSettings.unarchiveChats = unarchiveChats;
        }
    }
    else if (action?.starAction || type === 'star') {
        let starred = action?.starAction?.starred;
        if (typeof starred !== 'boolean') {
            starred = syncAction.index[syncAction.index.length - 1] === '1';
        }
        ev.emit('messages.update', [
            {
                key: { remoteJid: id, id: msgId, fromMe: fromMe === '1' },
                update: { starred }
            }
        ]);
    }
    else if (action?.deleteChatAction || type === 'deleteChat') {
        if (!isInitialSync) {
            ev.emit('chats.delete', [id]);
        }
    }
    else if (action?.labelEditAction) {
        const { name, color, deleted, predefinedId, type: listType, isActive, isImmutable, orderIndex } = action.labelEditAction;
        ev.emit('labels.edit', {
            id: id,
            name: name,
            color: color,
            deleted: deleted,
            predefinedId: predefinedId ? String(predefinedId) : undefined,
            type: listType ?? undefined,
            isActive: isActive ?? undefined,
            isImmutable: isImmutable ?? undefined,
            orderIndex: orderIndex ?? undefined
        });
    }
    else if (action?.labelAssociationAction) {
        ev.emit('labels.association', {
            type: action.labelAssociationAction.labeled ? 'add' : 'remove',
            association: type === LabelAssociationType.Chat
                ? {
                    type: LabelAssociationType.Chat,
                    chatId: syncAction.index[2],
                    labelId: syncAction.index[1]
                }
                : {
                    type: LabelAssociationType.Message,
                    chatId: syncAction.index[2],
                    messageId: syncAction.index[3],
                    labelId: syncAction.index[1]
                }
        });
    }
    else if (action?.localeSetting?.locale) {
        ev.emit('settings.update', { setting: 'locale', value: action.localeSetting.locale });
    }
    else if (action?.timeFormatAction) {
        ev.emit('settings.update', { setting: 'timeFormat', value: action.timeFormatAction });
    }
    else if (action?.pnForLidChatAction) {
        if (action.pnForLidChatAction.pnJid) {
            ev.emit('lid-mapping.update', { lid: id, pn: action.pnForLidChatAction.pnJid });
        }
    }
    else if (action?.privacySettingRelayAllCalls) {
        ev.emit('settings.update', {
            setting: 'privacySettingRelayAllCalls',
            value: action.privacySettingRelayAllCalls
        });
    }
    else if (action?.statusPrivacy) {
        ev.emit('settings.update', { setting: 'statusPrivacy', value: action.statusPrivacy });
    }
    else if (type === GROUP_HISTORY_TOGGLE_ACTION) {
        // WAWebGroupHistoryToggleSync: only set mutations with an ON/OFF mode on a group are applied
        const toggleValue = action;
        const mode = toggleValue?.groupHistoryToggleAction?.groupHistoryToggleMode;
        if (id && isJidGroup(id) && (mode === GroupHistoryToggleMode.ON || mode === GroupHistoryToggleMode.OFF)) {
            ev.emit('chats.update', [
                {
                    id,
                    groupHistoryToggle: mode === GroupHistoryToggleMode.ON,
                    conditional: getChatUpdateConditional(id, undefined)
                }
            ]);
        }
        else {
            logger?.debug({ id, mode }, 'ignoring malformed group history toggle');
        }
    }
    else if (action?.lockChatAction) {
        ev.emit('chats.lock', { id: id, locked: !!action.lockChatAction.locked });
    }
    else if (action?.privacySettingDisableLinkPreviewsAction) {
        ev.emit('settings.update', {
            setting: 'disableLinkPreviews',
            value: action.privacySettingDisableLinkPreviewsAction
        });
    }
    else if (action?.notificationActivitySettingAction?.notificationActivitySetting) {
        ev.emit('settings.update', {
            setting: 'notificationActivitySetting',
            value: action.notificationActivitySettingAction.notificationActivitySetting
        });
    }
    else if (action?.lidContactAction) {
        ev.emit('contacts.upsert', [
            {
                id: id,
                name: action.lidContactAction.fullName ||
                    action.lidContactAction.firstName ||
                    action.lidContactAction.username ||
                    undefined,
                username: action.lidContactAction.username || undefined,
                lid: id,
                phoneNumber: undefined
            }
        ]);
    }
    else if (action?.privacySettingChannelsPersonalisedRecommendationAction) {
        ev.emit('settings.update', {
            setting: 'channelsPersonalisedRecommendation',
            value: action.privacySettingChannelsPersonalisedRecommendationAction
        });
    }
    else {
        logger?.debug({ syncAction, id }, 'unprocessable update');
    }
    function getChatUpdateConditional(id, msgRange) {
        return isInitialSync
            ? data => {
                const chat = data.historySets.chats[id] || data.chatUpserts[id];
                if (chat) {
                    return msgRange ? isValidPatchBasedOnMessageRange(chat, msgRange) : true;
                }
            }
            : undefined;
    }
    function isValidPatchBasedOnMessageRange(chat, msgRange) {
        const lastMsgTimestamp = Number(msgRange?.lastMessageTimestamp || msgRange?.lastSystemMessageTimestamp || 0);
        const chatLastMsgTimestamp = Number(chat?.lastMessageRecvTimestamp || 0);
        return lastMsgTimestamp >= chatLastMsgTimestamp;
    }
};
