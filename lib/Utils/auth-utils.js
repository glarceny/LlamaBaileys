import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { HttpError, createCache, createMutex } from '../Addon/index.js';
import { DEFAULT_CACHE_TTLS } from '../Defaults/index.js';
import { Curve, signedKeyPair } from './crypto.js';
import { delay, generateRegistrationId } from './generics.js';
import { PreKeyManager } from './pre-key-manager.js';
// One AsyncLocalStorage for the whole process, holding each store's transaction context
// keyed by its owner token. On Node versions where AsyncLocalStorage is built on async_hooks,
// an instance that has run once stays registered for the life of the process, so creating one
// per socket made every later async operation pay for every socket ever created.
const sharedTxStorage = new AsyncLocalStorage();
// Stores that can still open transactions. `disposeTransactionStorage` only disables the
// shared storage once every store is gone, so closing one socket cannot break another.
const txOwners = new Set();
const LEGACY_NAMESPACE = '__legacy__';
// NUL cannot appear in a SignalDataType or id, so the encoding is unambiguous where a
// space separator would collide (`{namespace:'session', id:'a b'}` vs
// `{namespace:'session a', id:'b'}`).
const lockKeyForRef = (namespace, id) => `${namespace}\0${id}`;
const lockKeyForRecord = (record) => lockKeyForRef(record.type, record.id);
/**
 * Minimal keyed lock manager. Locks for the same key queue in call order; `withLocks`
 * acquires a sorted, de-duplicated set so two overlapping multi-record scopes cannot
 * deadlock against each other.
 */
const makeLockManager = () => {
    const tails = new Map();
    const withLock = async (key, work) => {
        const previous = tails.get(key) ?? Promise.resolve();
        let release;
        const current = new Promise((resolve) => {
            release = resolve;
        });
        const tail = previous.then(() => current);
        tails.set(key, tail);
        await previous;
        try {
            return await work();
        }
        finally {
            release();
            if (tails.get(key) === tail) {
                tails.delete(key);
            }
        }
    };
    const withLocks = async (refs, work) => {
        const keys = [...new Set(refs.map((ref) => lockKeyForRef(ref.namespace, ref.id)))].sort();
        const acquire = (index) => (index === keys.length ? work() : withLock(keys[index], () => acquire(index + 1)));
        return acquire(0);
    };
    return { withLock, withLocks };
};
/**
 * Adds caching capability to a SignalKeyStore
 * @param store the store to add caching to
 * @param logger to log trace events
 * @param _cache cache store to use
 */
export function makeCacheableSignalKeyStore(store, logger, _cache) {
    const cache = _cache ||
        createCache({
            ttl: DEFAULT_CACHE_TTLS.SIGNAL_STORE // 5 minutes
        });
    // Serializes cache operations; the backing store is the source of truth.
    const cacheMutex = createMutex();
    function getUniqueId(type, id) {
        return `${type}.${id}`;
    }
    return {
        async get(type, ids) {
            return cacheMutex.runExclusive(async () => {
                const data = {};
                const idsToFetch = [];
                for (const id of ids) {
                    const item = (await cache.get(getUniqueId(type, id)));
                    if (typeof item !== 'undefined') {
                        data[id] = item;
                    }
                    else {
                        idsToFetch.push(id);
                    }
                }
                if (idsToFetch.length) {
                    logger?.trace({ items: idsToFetch.length }, 'loading from store');
                    const fetched = await store.get(type, idsToFetch);
                    for (const id of idsToFetch) {
                        const item = fetched[id];
                        if (item) {
                            data[id] = item;
                            await cache.set(getUniqueId(type, id), item);
                        }
                    }
                }
                return data;
            });
        },
        async set(data) {
            return cacheMutex.runExclusive(async () => {
                let keys = 0;
                for (const type in data) {
                    for (const id in data[type]) {
                        await cache.set(getUniqueId(type, id), data[type][id]);
                        keys += 1;
                    }
                }
                logger?.trace({ keys }, 'updated cache');
                await store.set(data);
            });
        },
        async clear() {
            await cache.flushAll();
            await store.clear?.();
        },
        // Enumeration cannot be served from the sparse in-memory cache - pass through.
        ...(store.list
            ? {
                list: (type) => store.list(type)
            }
            : {}),
        ...(store.listIds
            ? {
                listIds: (type) => store.listIds(type)
            }
            : {})
    };
}
/**
 * Adds DB-like transaction capability to the SignalKeyStore
 * Uses AsyncLocalStorage for automatic context management
 * @param state the key store to apply this capability to
 * @param logger logger to log events
 * @returns SignalKeyStore with transaction capability
 */
export const addTransactionCapability = (state, logger, { maxCommitRetries, delayBetweenTriesMs }) => {
    // Token identifying this store inside the shared transaction storage.
    const owner = {};
    txOwners.add(owner);
    const locks = makeLockManager();
    const preKeyManager = new PreKeyManager(state, logger);
    const txStorage = {
        getStore: () => sharedTxStorage.getStore()?.get(owner),
        run: (ctx, work) => {
            const contexts = new Map(sharedTxStorage.getStore());
            contexts.set(owner, ctx);
            return sharedTxStorage.run(contexts, work);
        }
    };
    /**
     * Check if currently in a transaction
     */
    function isInTransaction() {
        return !!txStorage.getStore();
    }
    /**
     * Commit transaction with retries
     */
    async function commitWithRetry(mutations) {
        if (Object.keys(mutations).length === 0) {
            logger.trace('no mutations in transaction');
            return;
        }
        logger.trace('committing transaction');
        for (let attempt = 0; attempt < maxCommitRetries; attempt++) {
            try {
                await state.set(mutations);
                logger.trace({ mutationCount: Object.keys(mutations).length }, 'committed transaction');
                return;
            }
            catch (error) {
                const retriesLeft = maxCommitRetries - attempt - 1;
                logger.warn(`failed to commit mutations, retries left=${retriesLeft}`);
                if (retriesLeft === 0) {
                    throw error;
                }
                await delay(delayBetweenTriesMs);
            }
        }
    }
    return {
        get: async (type, ids) => {
            const ctx = txStorage.getStore();
            if (!ctx) {
                // No transaction - direct read without exclusive lock for concurrency
                return state.get(type, ids);
            }
            // In transaction - check cache first
            const cached = ctx.cache[type] || {};
            const missing = ids.filter(id => !(id in cached));
            if (missing.length > 0) {
                ctx.dbQueries++;
                logger.trace({ type, count: missing.length }, 'fetching missing keys in transaction');
                const fetched = await locks.withLock({ namespace: '__type__', id: type }, () => state.get(type, missing));
                // Update cache
                ctx.cache[type] = ctx.cache[type] || {};
                Object.assign(ctx.cache[type], fetched);
            }
            // Return requested ids from cache
            const result = {};
            for (const id of ids) {
                const value = ctx.cache[type]?.[id];
                if (value !== undefined && value !== null) {
                    result[id] = value;
                }
            }
            return result;
        },
        set: async (data) => {
            const ctx = txStorage.getStore();
            if (!ctx) {
                // No transaction - hold per-record locks across pre-key validation and the
                // durable write so validation and write see the same store snapshot and a
                // reader never observes torn cross-type state.
                const types = Object.keys(data);
                const lockRefs = [];
                for (const type of types) {
                    const bucket = data[type];
                    if (!bucket)
                        continue;
                    for (const id of Object.keys(bucket)) {
                        lockRefs.push({ namespace: type, id });
                    }
                }
                await locks.withLocks(lockRefs, async () => {
                    if ('pre-key' in data) {
                        await preKeyManager.validateDeletions(data, 'pre-key');
                    }
                    let hasAny = false;
                    for (const type of types) {
                        const bucket = data[type];
                        if (bucket && Object.keys(bucket).length > 0) {
                            hasAny = true;
                            break;
                        }
                    }
                    if (hasAny) {
                        await state.set(data);
                    }
                });
                return;
            }
            // Detached async callbacks inherit the transaction context. Once the outer
            // work() resolved the context is sealed, so late writes become no-ops instead
            // of silently mutating already-committed state.
            if (ctx.sealed) {
                logger.warn({ types: Object.keys(data) }, 'transaction context is sealed; ignoring detached write');
                return;
            }
            // In transaction - update cache and mutations
            logger.trace({ types: Object.keys(data) }, 'caching in transaction');
            for (const key_ in data) {
                const key = key_;
                // Ensure structures exist
                ctx.cache[key] = ctx.cache[key] || {};
                ctx.mutations[key] = ctx.mutations[key] || {};
                // Special handling for pre-keys
                if (key === 'pre-key') {
                    await preKeyManager.processOperations(data, key, ctx.cache, ctx.mutations, true);
                }
                else {
                    // Normal key types
                    Object.assign(ctx.cache[key], data[key]);
                    Object.assign(ctx.mutations[key], data[key]);
                }
            }
        },
        isInTransaction,
        transaction: async (work, key) => {
            const lockKey = lockKeyForRef(LEGACY_NAMESPACE, key);
            const existing = txStorage.getStore();
            // Re-entry on a lock the outer scope already holds: bypass to avoid
            // self-deadlock. A different key must still acquire its own lock.
            if (existing?.heldLocks.has(lockKey)) {
                logger.trace({ key }, 'reusing held legacy lock');
                return work();
            }
            return locks.withLock({ namespace: LEGACY_NAMESPACE, id: key }, async () => {
                if (existing) {
                    // Nested under an outer transaction we are now locked against.
                    // Share its mutation accumulator so all writes commit together.
                    existing.heldLocks.add(lockKey);
                    try {
                        return await work();
                    }
                    finally {
                        existing.heldLocks.delete(lockKey);
                    }
                }
                const ctx = {
                    cache: {},
                    mutations: {},
                    dbQueries: 0,
                    heldLocks: new Set([lockKey]),
                    sealed: false
                };
                logger.trace('entering transaction');
                try {
                    const result = await txStorage.run(ctx, work);
                    ctx.sealed = true;
                    await commitWithRetry(ctx.mutations);
                    logger.trace({ dbQueries: ctx.dbQueries }, 'transaction completed');
                    return result;
                }
                catch (error) {
                    ctx.sealed = true;
                    logger.error({ error }, 'transaction failed, rolling back');
                    throw error;
                }
            });
        },
        transactWith: async (scope, work) => {
            const existing = txStorage.getStore();
            // The outer scope may already hold some records; re-acquiring those would
            // self-deadlock, so only lock the ones it does not hold.
            const needsAcquire = scope.records.filter(record => !existing?.heldLocks.has(lockKeyForRecord(record)));
            const newLockKeys = needsAcquire.map(lockKeyForRecord);
            const lockRefs = needsAcquire.map(record => ({ namespace: record.type, id: record.id }));
            return locks.withLocks(lockRefs, async () => {
                if (existing) {
                    // Nested transaction - share the outer context.
                    for (const lockKey of newLockKeys) {
                        existing.heldLocks.add(lockKey);
                    }
                    try {
                        return await work();
                    }
                    finally {
                        for (const lockKey of newLockKeys) {
                            existing.heldLocks.delete(lockKey);
                        }
                    }
                }
                const ctx = {
                    cache: {},
                    mutations: {},
                    dbQueries: 0,
                    heldLocks: new Set(newLockKeys),
                    sealed: false
                };
                logger.trace({ records: scope.records.length }, 'entering transactWith');
                try {
                    const result = await txStorage.run(ctx, work);
                    ctx.sealed = true;
                    await commitWithRetry(ctx.mutations);
                    logger.trace({ dbQueries: ctx.dbQueries }, 'transactWith completed');
                    return result;
                }
                catch (error) {
                    ctx.sealed = true;
                    logger.error({ error }, 'transactWith failed, rolling back');
                    throw error;
                }
            });
        },
        // Enumeration reads bypass the per-key transaction cache by design.
        ...(state.list
            ? {
                list: (type) => state.list(type)
            }
            : {}),
        ...(state.listIds
            ? {
                listIds: (type) => state.listIds(type)
            }
            : {}),
        disposeTransactionStorage: () => {
            // The first txStorage.run() enables the storage, which registers it in a
            // module-global list inside node:async_hooks holding a STRONG reference.
            // On Node < 24 every enabled storage also stamps one symbol-keyed property
            // onto every async resource created anywhere in the process, so the cost of
            // never disabling grows with sockets-ever-created x live async resources.
            // Only .disable() releases it - GC alone never collects an enabled storage.
            // With one shared storage, disable only when no other store still needs it.
            txOwners.delete(owner);
            if (txOwners.size > 0) {
                return;
            }
            try {
                sharedTxStorage.disable();
            }
            catch (err) {
                logger.warn({ err }, 'failed to disable transaction storage');
            }
        }
    };
};
/**
 * Returns the authenticated user's JID, or throws a Boom-401 if creds are not yet authenticated.
 * Use this anywhere we'd otherwise reach for `creds.me!.id` to fail fast with a descriptive error.
 */
export const assertMeId = (creds) => {
    const id = creds.me?.id;
    if (!id) {
        throw new HttpError('Cannot proceed: socket is not authenticated yet (creds.me.id is missing)', { statusCode: 401 });
    }
    return id;
};
export const initAuthCreds = () => {
    const identityKey = Curve.generateKeyPair();
    return {
        noiseKey: Curve.generateKeyPair(),
        pairingEphemeralKeyPair: Curve.generateKeyPair(),
        signedIdentityKey: identityKey,
        signedPreKey: signedKeyPair(identityKey, 1),
        registrationId: generateRegistrationId(),
        advSecretKey: randomBytes(32).toString('base64'),
        processedHistoryMessages: [],
        nextPreKeyId: 1,
        firstUnuploadedPreKeyId: 1,
        accountSyncCounter: 0,
        accountSettings: {
            unarchiveChats: false
        },
        registered: false,
        pairingCode: undefined,
        lastPropHash: undefined,
        routingInfo: undefined,
        additionalData: undefined
    };
};
