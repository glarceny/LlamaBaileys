import { chmodSync } from 'node:fs';
import { proto } from '../../WAProto/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';
// Lia@Changes 27-10-26 --- Refactored useSqliteAuthState to use bun:sqlite, node:sqlite and better-sqlite3 with synchronous prepared statements
const CREDS_KEY = '__creds__';
/** The database holds credentials and Signal keys: keep it, its WAL and its SHM private */
const secureDbFiles = (dbPath) => {
    if (typeof dbPath !== 'string' || dbPath === ':memory:')
        return;
    for (const suffix of ['', '-wal', '-shm']) {
        try {
            chmodSync(dbPath + suffix, 0o600);
        }
        catch {
            // the WAL/SHM file may not exist yet
        }
    }
};
const SCHEMA = `
PRAGMA busy_timeout = 5000;
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
CREATE TABLE IF NOT EXISTS creds (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS signal_keys (
    type TEXT NOT NULL,
    id TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (type, id)
) WITHOUT ROWID;
DROP INDEX IF EXISTS signal_keys_type_idx;
`;
const isBetterSqliteDatabase = (db) => typeof db?.pragma === 'function' && typeof db?.transaction === 'function';
// Bun handles carry `inTransaction`; `node:sqlite` handles do not.
const isBunSqliteDatabase = (db) => typeof db?.inTransaction === 'boolean';
const wrapBetterSqlite = (db) => ({
    driver: 'better-sqlite3',
    exec: sql => {
        db.exec(sql);
    },
    prepare: sql => db.prepare(sql),
    // better-sqlite3's `transaction()` defaults to DEFERRED: the write lock
    // is only taken on the first writing statement, which under concurrency
    // can produce `SQLITE_BUSY` when two callers race to upgrade. The
    // `.immediate` flavour takes the write lock up front.
    immediateTransaction: fn => {
        const tx = db.transaction(fn);
        return arg => tx.immediate(arg);
    },
    close: () => {
        db.close();
    }
});
/**
 * Starts a `BEGIN IMMEDIATE` transaction. Returns false when a transaction is
 * already open on the handle. `isTransaction` exists from Node 22.16; older
 * versions are detected by SQLite's nested-transaction error.
 */
const beginImmediate = (db) => {
    if (db.isTransaction === true)
        return false;
    if (db.inTransaction === true)
        return false;
    try {
        db.exec('BEGIN IMMEDIATE');
        return true;
    }
    catch (err) {
        if (db.isTransaction === undefined && /within a transaction/i.test(err?.message ?? '')) {
            return false;
        }
        throw err;
    }
};
const SAVEPOINT = 'baileys_auth_state';
/** Runs `fn` in a savepoint of the caller's transaction; a throw undoes only this call. */
const runInSavepoint = (db, fn) => {
    db.exec(`SAVEPOINT ${SAVEPOINT}`);
    try {
        fn();
        db.exec(`RELEASE ${SAVEPOINT}`);
    }
    catch (err) {
        try {
            db.exec(`ROLLBACK TO ${SAVEPOINT}`);
            db.exec(`RELEASE ${SAVEPOINT}`);
        }
        catch {
            // the caller's transaction may already be gone; the original error wins.
        }
        throw err;
    }
};
const wrapBuiltinSqlite = (db, driver) => ({
    driver,
    exec: sql => {
        db.exec(sql);
    },
    prepare: sql => {
        const stmt = db.prepare(sql);
        return {
            get: (...params) => stmt.get(...params),
            run: (...params) => stmt.run(...params),
            iterate: (...params) => ({ [Symbol.iterator]: () => stmt.iterate(...params) })
        };
    },
    // `DatabaseSync` has no transaction helper, so do what better-sqlite3's
    // `.immediate` does: take the write lock up front and commit or roll
    // back the whole call. Inside a transaction the caller opened, nest
    // through a savepoint like better-sqlite3 does.
    immediateTransaction: fn => arg => {
        if (!beginImmediate(db)) {
            runInSavepoint(db, () => fn(arg));
            return;
        }
        try {
            fn(arg);
            db.exec('COMMIT');
        }
        catch (err) {
            try {
                db.exec('ROLLBACK');
            }
            catch {
                // SQLite may already have rolled back; the original error wins.
            }
            throw err;
        }
    },
    close: () => {
        // Bun's plain close leaves retained prepared statements (and their
        // native connection) alive. `close(true)` - Bun's `throwOnError`
        // flag - finalizes them in current Bun, though Bun's docs only
        // promise "throw if in use". Node has no such flag and does not need one.
        if (driver === 'bun:sqlite') {
            db.close(true);
        }
        else {
            db.close();
        }
    }
});
/**
 * Module loaders, kept in one object so the fallback order can be tested
 * without uninstalling packages.
 *
 * @internal
 */
export const sqliteDriverLoaders = {
    'better-sqlite3': async () => {
        // the inline catch tells bundlers that this optional package may be missing at build time
        const mod = (await import('better-sqlite3').catch(err => {
            throw err;
        }));
        return mod.default ?? mod;
    },
    'node:sqlite': async () => {
        // A variable specifier keeps bundlers from resolving it at build time.
        const specifier = 'node:sqlite';
        const mod = (await import(specifier));
        const DatabaseSync = mod.DatabaseSync ?? mod.default?.DatabaseSync;
        if (typeof DatabaseSync !== 'function') {
            throw new Error('`node:sqlite` does not export `DatabaseSync`');
        }
        return DatabaseSync;
    },
    'bun:sqlite': async () => {
        // Same variable-specifier trick as `node:sqlite`: only Bun resolves
        // this specifier, and bundlers must not try at build time.
        const specifier = 'bun:sqlite';
        const mod = (await import(specifier));
        const Database = mod.Database ?? mod.default?.Database;
        if (typeof Database !== 'function') {
            throw new Error('`bun:sqlite` does not export `Database`');
        }
        return Database;
    }
};
const BETTER_SQLITE_HINT = 'install `better-sqlite3` (`npm install better-sqlite3`)';
const NODE_SQLITE_HINT = "use Node's built-in `node:sqlite` (Node 22.13+ or 23.4+, no flag needed)";
const errorMessage = (err) => (err instanceof Error ? err.message : String(err));
const withCause = (message, cause) => Object.assign(new Error(message), { cause });
/**
 * Open `dbPath` with the requested driver, or pick one: the built-in on Bun,
 * where better-sqlite3 cannot run; elsewhere better-sqlite3 if it imports,
 * else `node:sqlite`; else throw an error naming the options.
 */
const openSqlite = async (dbPath, driver) => {
    const openBuiltinSqlite = (Database, builtinDriver) => {
        const db = wrapBuiltinSqlite(new Database(dbPath), builtinDriver);
        // better-sqlite3 waits up to 5s on a locked database by default;
        // the built-in drivers do not wait at all unless told to.
        try {
            db.exec('PRAGMA busy_timeout = 5000');
        }
        catch (err) {
            db.close();
            throw err;
        }
        return db;
    };
    if (driver === 'better-sqlite3') {
        let Database;
        try {
            Database = await sqliteDriverLoaders['better-sqlite3']();
        }
        catch (err) {
            throw withCause(`\`better-sqlite3\` could not be loaded for \`useSqliteAuthState\`. Either ${BETTER_SQLITE_HINT}, or ${NODE_SQLITE_HINT} by passing \`driver: 'node:sqlite'\`.`, err);
        }
        return wrapBetterSqlite(new Database(dbPath));
    }
    if (driver === 'node:sqlite') {
        let DatabaseSync;
        try {
            DatabaseSync = await sqliteDriverLoaders['node:sqlite']();
        }
        catch (err) {
            throw withCause(`\`node:sqlite\` is not available in this Node.js runtime (${process.version}). Either ${NODE_SQLITE_HINT}, or ${BETTER_SQLITE_HINT} and pass \`driver: 'better-sqlite3'\`.`, err);
        }
        return openBuiltinSqlite(DatabaseSync, 'node:sqlite');
    }
    if (driver === 'bun:sqlite') {
        let Database;
        try {
            Database = await sqliteDriverLoaders['bun:sqlite']();
        }
        catch (err) {
            throw withCause(`\`bun:sqlite\` is not available in this runtime; it only exists on Bun. Either run on Bun, or ${BETTER_SQLITE_HINT} and pass \`driver: 'better-sqlite3'\`, or ${NODE_SQLITE_HINT} by passing \`driver: 'node:sqlite'\`.`, err);
        }
        return openBuiltinSqlite(Database, 'bun:sqlite');
    }
    if (driver !== undefined) {
        throw new Error(`Unknown \`useSqliteAuthState\` driver: ${String(driver)}. Use 'better-sqlite3', 'node:sqlite' or 'bun:sqlite'.`);
    }
    // Bun refuses to load better-sqlite3's native addon, and some versions crash on it.
    if (process.versions.bun) {
        let bunSqliteError;
        try {
            const Database = await sqliteDriverLoaders['bun:sqlite']();
            return openBuiltinSqlite(Database, 'bun:sqlite');
        }
        catch (err) {
            bunSqliteError = err;
        }
        try {
            const DatabaseSync = await sqliteDriverLoaders['node:sqlite']();
            return openBuiltinSqlite(DatabaseSync, 'node:sqlite');
        }
        catch (nodeSqliteError) {
            throw withCause("`useSqliteAuthState` could not open Bun's built-in SQLite. " +
                `(bun:sqlite: ${errorMessage(bunSqliteError)}; node:sqlite: ${errorMessage(nodeSqliteError)})`, [bunSqliteError, nodeSqliteError]);
        }
    }
    // Constructing the handle is inside the try because better-sqlite3 only
    // loads its native addon there; a missing or mismatched build fails at
    // that point, not at import.
    let betterSqliteError;
    try {
        const Database = await sqliteDriverLoaders['better-sqlite3']();
        return wrapBetterSqlite(new Database(dbPath));
    }
    catch (err) {
        betterSqliteError = err;
    }
    let DatabaseSync;
    try {
        DatabaseSync = await sqliteDriverLoaders['node:sqlite']();
    }
    catch (nodeSqliteError) {
        throw withCause(`\`useSqliteAuthState\` needs a SQLite driver. Either ${BETTER_SQLITE_HINT}, or ${NODE_SQLITE_HINT}. ` +
            `(better-sqlite3: ${errorMessage(betterSqliteError)}; node:sqlite: ${errorMessage(nodeSqliteError)})`, [betterSqliteError, nodeSqliteError]);
    }
    return openBuiltinSqlite(DatabaseSync, 'node:sqlite');
};
/** Opens a SQLite handle for `useSqliteAuthState`, keeping the historical helper name. */
const loadDriver = (dbPath, driver) => openSqlite(dbPath, driver);
/**
 * SQLite-backed auth state.
 *
 * @param {string} dbPath path of the database file (`':memory:'` for an ephemeral store)
 * @param {object} [ownedDatabase] a pre-opened handle (better-sqlite3, node:sqlite or bun:sqlite)
 * @param {object} [options]
 * @param {'better-sqlite3'|'node:sqlite'|'bun:sqlite'} [options.driver] which driver opens `dbPath`
 */
export async function useSqliteAuthState(dbPath, ownedDatabase, options = {}) {
    const owned = !ownedDatabase;
    let db;
    if (ownedDatabase) {
        // Order matters: better-sqlite3 handles also carry `inTransaction`,
        // so they must be claimed before isBunSqliteDatabase sees them.
        db = isBetterSqliteDatabase(ownedDatabase)
            ? wrapBetterSqlite(ownedDatabase)
            : wrapBuiltinSqlite(ownedDatabase, isBunSqliteDatabase(ownedDatabase) ? 'bun:sqlite' : 'node:sqlite');
    }
    else {
        db = await loadDriver(dbPath, options.driver);
    }
    db.exec(SCHEMA);
    secureDbFiles(dbPath);
    const acts = {
        credsGet: db.prepare('SELECT value FROM creds WHERE key = ?'),
        credsSet: db.prepare('INSERT OR REPLACE INTO creds (key, value) VALUES (?, ?)'),
        keyGet: db.prepare('SELECT value FROM signal_keys WHERE type = ? AND id = ?'),
        keySet: db.prepare('INSERT OR REPLACE INTO signal_keys (type, id, value) VALUES (?, ?, ?)'),
        keyDel: db.prepare('DELETE FROM signal_keys WHERE type = ? AND id = ?'),
        keyList: db.prepare('SELECT id, value FROM signal_keys WHERE type = ?'),
        keyListIds: db.prepare('SELECT id FROM signal_keys WHERE type = ?')
    };
    // One BEGIN IMMEDIATE transaction per `set` call covers every type +
    // every id at once. The write lock is taken up front, so the whole
    // call either gets the lock or fails fast, without leaving the
    // caller mid-write.
    const applySetTx = db.immediateTransaction((data) => {
        for (const type in data) {
            const items = data[type];
            for (const id in items) {
                const value = items[id];
                if (value)
                    acts.keySet.run(type, id, JSON.stringify(value, BufferJSON.replacer));
                else
                    acts.keyDel.run(type, id);
            }
        }
    });
    const isInTransaction = (conn) => {
        try {
            conn.exec('BEGIN');
        }
        catch (err) {
            return /within a transaction/i.test(err?.message ?? '');
        }
        try {
            conn.exec('ROLLBACK');
            return false;
        }
        catch {
            return 'ours';
        }
    };
    let hasFailed = false;
    let failure;
    const assertUsable = () => {
        if (hasFailed) {
            throw withCause('A change could not be saved, and SQLite could not undo it. Close this auth state and open the file again.', failure);
        }
    };
    const change = (run) => {
        assertUsable();
        const isCallers = ownedDatabase && (ownedDatabase.inTransaction ?? ownedDatabase.isTransaction ?? isInTransaction(db));
        if (isCallers === 'ours') {
            hasFailed = true;
            assertUsable();
        }
        try {
            return run();
        }
        catch (err) {
            if (!isCallers && isInTransaction(db)) {
                hasFailed = true;
                failure = err;
                try {
                    if (owned)
                        db.close();
                }
                catch {
                    // the first error wins
                }
            }
            throw err;
        }
    };
    const row = acts.credsGet.get(CREDS_KEY);
    const creds = row ? JSON.parse(row.value, BufferJSON.reviver) : initAuthCreds();
    let lastCreds = row?.value;
    return {
        state: {
            creds,
            keys: {
                get: (type, ids) => {
                    assertUsable();
                    const data = {};
                    if (ids.length === 0) {
                        return data;
                    }
                    const decodeRow = (r) => {
                        const value = JSON.parse(r.value, BufferJSON.reviver);
                        return type === 'app-state-sync-key'
                            ? proto.Message.AppStateSyncKeyData.fromObject(value)
                            : value;
                    };
                    if (ids.length === 1) {
                        const id = ids[0];
                        const r = acts.keyGet.get(type, id);
                        if (r) {
                            data[id] = decodeRow(r);
                        }
                        return data;
                    }
                    const CHUNK_SIZE = 900;
                    for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
                        const chunk = ids.slice(i, i + CHUNK_SIZE);
                        const placeholders = chunk.map(() => '?').join(',');
                        const stmt = db.prepare(`SELECT id, value FROM signal_keys WHERE type = ? AND id IN (${placeholders})`);
                        for (const r of stmt.iterate(type, ...chunk)) {
                            data[r.id] = decodeRow(r);
                        }
                    }
                    return data;
                },
                set: (data) => {
                    change(() => applySetTx(data));
                },
                list: async function* (type) {
                    assertUsable();
                    for (const row of acts.keyList.iterate(type)) {
                        // a change made since the last row may have failed
                        assertUsable();
                        let value = JSON.parse(row.value, BufferJSON.reviver);
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        yield [row.id, value];
                    }
                },
                listIds: async function* (type) {
                    assertUsable();
                    for (const row of acts.keyListIds.iterate(type)) {
                        assertUsable();
                        yield row.id;
                    }
                }
            }
        },
        saveCreds: () => {
            const json = JSON.stringify(creds, BufferJSON.replacer);
            if (json === lastCreds)
                return;
            change(() => acts.credsSet.run(CREDS_KEY, json));
            lastCreds = json;
            secureDbFiles(dbPath);
        },
        close: () => owned && !hasFailed && db.close()
    };
}
