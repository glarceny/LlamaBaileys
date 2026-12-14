import { chmod, mkdir, open, readdir, readFile, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { proto } from '../../WAProto/index.js';
import { createMutex } from '../Addon/index.js';
import { initAuthCreds } from './auth-utils.js';
import { BufferJSON } from './generics.js';
// Lia@Changes 27-10-26 --- Refactored useMultiFileAuthState with atomic writes and per-file mutex for better stability and RAM consumption
const WRITE_BATCH = 32;
const locks = new Map();
const noop = () => { };
const withLock = async (path, fn) => {
    let entry = locks.get(path);
    if (!entry)
        locks.set(path, entry = { mutex: createMutex(), refs: 0 });
    entry.refs++;
    try {
        return await entry.mutex.runExclusive(fn);
    }
    finally {
        if (!--entry.refs)
            locks.delete(path);
    }
};
const writeAtomic = async (path, json, durable) => {
    const tmp = path + '.tmp';
    // session files hold Signal keys and credentials: never leave them world-readable
    const fh = await open(tmp, 'w', 0o600);
    try {
        await fh.writeFile(json);
        if (durable)
            await fh.datasync();
    }
    finally {
        await fh.close();
    }
    await rename(tmp, path);
};
const readJson = (path, quarantine) => withLock(path, async () => {
    let raw;
    try {
        raw = await readFile(path, 'utf-8');
        // repair files written by older versions with the default umask
        chmod(path, 0o600).catch(noop);
    }
    catch (err) {
        if (err.code === 'ENOENT')
            return null;
        throw err;
    }
    try {
        return JSON.parse(raw, BufferJSON.reviver);
    }
    catch {
        if (quarantine)
            await rename(path, path + '.corrupt').catch(noop);
        return null;
    }
});
const fixFileName = (file) => file.replace(/\//g, '__').replace(/:/g, '-');
// A type whose name extends another shares its file prefix (`sender-key-memory`
// files start with `sender-key-`), so enumeration must skip the longer type.
const TYPES_WITH_PREFIX_COLLISIONS = ['sender-key', 'sender-key-memory'];
/**
 * Reverse `fixFileName` for the id spaces that actually use the mangled characters:
 * - `sender-key`: ids are `${groupId}::${signalAddr}`; `--` is unambiguously `::`.
 * - `app-state-sync-key`: ids are base64; `__` is unambiguously `/`.
 * Other types' ids contain neither character, so reversal is identity.
 */
const decodeIdForType = (type, encodedId) => {
    if (type === 'sender-key') {
        return encodedId.replace(/--/g, '::');
    }
    if (type === 'app-state-sync-key') {
        return encodedId.replace(/__/g, '/');
    }
    return encodedId;
};
export const useMultiFileAuthState = async (folder) => {
    try {
        await mkdir(folder, { recursive: true, mode: 0o700 });
        // mode only applies on creation: repair a folder made by an older version
        chmod(folder, 0o700).catch(noop);
    }
    catch (err) {
        if (err.code === 'EEXIST' || err.code === 'ENOTDIR')
            throw new Error(`Found something that is not a directory at ${folder}, either delete it or specify a different location`);
        throw err;
    }
    const pathOf = (file) => join(folder, fixFileName(file));
    const credsPath = pathOf('creds.json');
    const creds = await readJson(credsPath, true) ?? initAuthCreds();
    let lastCreds;
    const iterateType = async function* (type) {
        const entries = await readdir(folder);
        const prefix = `${fixFileName(type)}-`;
        const longerPrefixes = TYPES_WITH_PREFIX_COLLISIONS.filter(other => other !== type && other.startsWith(`${type}-`))
            .map(other => `${fixFileName(other)}-`);
        for (const filename of entries) {
            if (!filename.startsWith(prefix) || !filename.endsWith('.json'))
                continue;
            if (longerPrefixes.some(p => filename.startsWith(p)))
                continue;
            const encodedId = filename.slice(prefix.length, -'.json'.length);
            yield { id: decodeIdForType(type, encodedId), filename };
        }
    };
    return {
        state: {
            creds,
            keys: {
                get: async (type, ids) => {
                    const data = {};
                    await Promise.all(ids.map(async (id) => {
                        let value = await readJson(pathOf(`${type}-${id}.json`));
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        data[id] = value;
                    }));
                    return data;
                },
                list: async function* (type) {
                    for await (const { id, filename } of iterateType(type)) {
                        let value = await readJson(join(folder, filename));
                        if (value === null || value === undefined)
                            continue;
                        if (type === 'app-state-sync-key' && value) {
                            value = proto.Message.AppStateSyncKeyData.fromObject(value);
                        }
                        yield [id, value];
                    }
                },
                listIds: async function* (type) {
                    for await (const { id } of iterateType(type)) {
                        yield id;
                    }
                },
                set: async (data) => {
                    const tasks = [];
                    for (const category in data) {
                        const items = data[category];
                        for (const id in items) {
                            const value = items[id];
                            const path = pathOf(`${category}-${id}.json`);
                            tasks.push(value
                                ? () => withLock(path, () => writeAtomic(path, JSON.stringify(value, BufferJSON.replacer), false))
                                : () => withLock(path, () => unlink(path).catch((err) => {
                                    if (err.code !== 'ENOENT')
                                        throw err;
                                })));
                        }
                    }
                    for (let i = 0; i < tasks.length; i += WRITE_BATCH) {
                        await Promise.all(tasks.slice(i, i + WRITE_BATCH).map((run) => run()));
                    }
                }
            }
        },
        saveCreds: () => {
            const json = JSON.stringify(creds, BufferJSON.replacer);
            if (json === lastCreds)
                return Promise.resolve();
            return withLock(credsPath, async () => {
                await writeAtomic(credsPath, json, true);
                lastCreds = json;
            });
        }
    };
};
