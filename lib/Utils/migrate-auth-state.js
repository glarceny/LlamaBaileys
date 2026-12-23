/**
 * Copies Signal records to a destination auth state and credentials in memory only.
 * Await the destination adapter's `saveCreds()` before reopening the store, otherwise
 * you may need to pair the device again.
 *
 * Requirements:
 * - The source store must implement `list(type)` to enumerate records.
 * - The destination's `set(data)` must apply each batch atomically. A crash between
 *   batches can leave the destination partially populated. On retry, the default
 *   `skipExisting: true` skips records the destination enumerates through `listIds`.
 *   If enumeration is unavailable or fails for a type, the retry can overwrite
 *   existing records of that type.
 *
 * Operational notes:
 * - The source is never mutated.
 * - Listing reads bypass the cache layer, so the durable content of the source is
 *   always observed.
 * - When you supply a logger, per-type counts are reported at `info` level.
 *   Verification mismatches appear in the returned `warnings` array.
 */
/** Every record type that `migrateAuthState` iterates. */
const ALL_TYPES = [
    'pre-key',
    'session',
    'sender-key',
    'sender-key-memory',
    'app-state-sync-key',
    'app-state-sync-version',
    'lid-mapping',
    'device-list',
    'tctoken',
    'identity-key',
    'message-secret'
];
const collectIds = async (state, type) => {
    const ids = new Set();
    try {
        if (state.keys.listIds) {
            for await (const id of state.keys.listIds(type)) {
                ids.add(id);
            }
        }
        else if (state.keys.list) {
            for await (const [id] of state.keys.list(type)) {
                ids.add(id);
            }
        }
        else {
            return null;
        }
        return ids;
    }
    catch {
        return null;
    }
};
const verifyMigration = async (from, to, logger, warnings) => {
    if (!from.keys.listIds && !from.keys.list)
        return false;
    if (!to.keys.listIds && !to.keys.list)
        return false;
    let ok = true;
    for (const type of ALL_TYPES) {
        const fromIds = await collectIds(from, type);
        const toIds = await collectIds(to, type);
        // A null means one side could not be enumerated at all - a verification gap,
        // not a clean pass.
        if (fromIds === null || toIds === null) {
            warnings.push(`verification skipped for ${type}: unable to enumerate one side`);
            ok = false;
            continue;
        }
        for (const id of fromIds) {
            if (!toIds.has(id)) {
                warnings.push(`destination missing ${type}:${id}`);
                ok = false;
            }
        }
        // Symmetric check: an extra id in the destination means a stale leftover from a
        // prior partial run or an unrelated write during migration - both worth surfacing.
        for (const id of toIds) {
            if (!fromIds.has(id)) {
                warnings.push(`destination has unexpected ${type}:${id}`);
                ok = false;
            }
        }
    }
    logger?.info({ ok }, 'migrateAuthState: verification complete');
    return ok;
};
/**
 * Copy Signal records and credentials between auth states.
 *
 * @param {object} options
 * @param {object} options.from source AuthenticationState
 * @param {object} options.to destination AuthenticationState
 * @param {number} [options.batchSize] maximum records buffered between a list pull and a set push
 * @param {boolean} [options.skipExisting] skip records already present in the destination
 * @param {object} [options.logger] logger
 * @param {boolean} [options.verify] verify id sets after copying
 * @returns {Promise<{creds: {copied: boolean}, counts: object, verified: boolean, warnings: string[]}>}
 */
export async function migrateAuthState({ from, to, batchSize = 100, skipExisting = true, logger, verify = true }) {
    if (!from.keys.list) {
        throw new Error('migrateAuthState: source store does not implement `list(type)`. Upgrade the source adapter or supply the records manually.');
    }
    const result = {
        creds: { copied: false },
        counts: {},
        verified: false,
        warnings: []
    };
    // 1. Copy creds. The destination's saveCreds-style API is expected to persist.
    Object.assign(to.creds, from.creds);
    result.creds.copied = true;
    logger?.info('migrateAuthState: creds copied');
    const buildSetPayload = (type, batch) => ({ [type]: batch });
    // 2. Per-type record migration.
    for (const type of ALL_TYPES) {
        let batch = {};
        let batchCount = 0;
        let total = 0;
        // `flush` is intentionally not wrapped in the listing try/catch below: a
        // destination write failure must propagate so the migration rejects and the
        // operator notices instead of it being logged as a source enumeration warning.
        const flush = async () => {
            if (batchCount === 0)
                return;
            await to.keys.set(buildSetPayload(type, batch));
            total += batchCount;
            batch = {};
            batchCount = 0;
        };
        // Optional: pre-fetch destination ids so records already there are skipped.
        let existingIds = null;
        if (skipExisting && to.keys.listIds) {
            existingIds = new Set();
            try {
                for await (const id of to.keys.listIds(type)) {
                    existingIds.add(id);
                }
            }
            catch (error) {
                result.warnings.push(`failed to enumerate existing destination ids for ${type}: ${String(error)}`);
                existingIds = null;
            }
        }
        // Source-side errors are recoverable (a warning per type, then continue to the
        // next type). Destination-side errors are not - `flush` propagates them.
        let isFlushing = false;
        try {
            for await (const [id, value] of from.keys.list(type)) {
                if (existingIds?.has(id))
                    continue;
                batch[id] = value;
                batchCount++;
                if (batchCount >= batchSize) {
                    isFlushing = true;
                    await flush();
                    isFlushing = false;
                }
            }
        }
        catch (error) {
            if (isFlushing)
                throw error;
            result.warnings.push(`failed to enumerate source records for ${type}: ${String(error)}`);
        }
        // Final flush: outside the listing try/catch so a destination failure aborts.
        await flush();
        result.counts[type] = total;
        logger?.info({ type, count: total }, 'migrateAuthState: copied type');
    }
    // 3. Verify (best-effort).
    if (verify) {
        result.verified = await verifyMigration(from, to, logger, result.warnings);
    }
    logger?.info({ counts: result.counts, verified: result.verified, warnings: result.warnings.length }, 'migrateAuthState: done');
    return result;
}
