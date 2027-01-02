import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { DisconnectReason } from '../lib/Types/index.js';
import { defaultReconnectPolicy } from '../lib/Utils/reconnect.js';
import { LIDMappingStore } from '../lib/Signal/lid-mapping.js';
import { useSqliteAuthState } from '../lib/Utils/use-sqlite-auth-state.js';

test('defaultReconnectPolicy checks fatal/local before 515 and backs off repeated 515s', () => {
    assert.equal(defaultReconnectPolicy({ statusCode: DisconnectReason.restartRequired, initiatedBy: 'local', attempt: 1, isLoggedIn: true }), false);
    assert.equal(defaultReconnectPolicy({ statusCode: DisconnectReason.loggedOut, initiatedBy: 'remote', attempt: 1, isLoggedIn: true }), false);
    assert.equal(defaultReconnectPolicy({ statusCode: DisconnectReason.restartRequired, initiatedBy: 'remote', attempt: 1, isLoggedIn: true }), 0);
    const second515 = defaultReconnectPolicy({ statusCode: DisconnectReason.restartRequired, initiatedBy: 'remote', attempt: 2, isLoggedIn: true });
    assert.ok(typeof second515 === 'number' && second515 >= 1500 && second515 <= 2500, `expected 1500..2500, got ${second515}`);
});

test('defaultReconnectPolicy applies immediate jitter after stable drop and proportional jitter otherwise', () => {
    const stableDrop = defaultReconnectPolicy({ statusCode: DisconnectReason.connectionLost, initiatedBy: 'remote', attempt: 1, isLoggedIn: true, openForMs: 15000 });
    assert.ok(typeof stableDrop === 'number' && stableDrop >= 0 && stableDrop < 250, `expected 0..249, got ${stableDrop}`);
    const capped = defaultReconnectPolicy({ statusCode: DisconnectReason.connectionLost, initiatedBy: 'remote', attempt: 10, isLoggedIn: true });
    assert.ok(typeof capped === 'number' && capped >= 22500 && capped <= 30000, `expected 22500..30000, got ${capped}`);
});

test('LIDMappingStore only accepts saved mappings when both directions agree', async () => {
    const db = {
        '628111': '111',
        '111_reverse': '628111', // consistent
        '628222': '222',
        '222_reverse': '628999' // conflicting!
    };
    const keys = {
        get: async (_type, ids) => {
            const out = {};
            for (const id of ids) if (id in db) out[id] = db[id];
            return out;
        },
        set: async () => {},
        transaction: async (fn) => fn()
    };
    const store = new LIDMappingStore(keys, { trace() {}, debug() {}, warn() {}, error() {} }, async () => []);
    const res1 = await store.getLIDsForPNs(['628111@s.whatsapp.net', '628222@s.whatsapp.net'], { useUSync: false });
    assert.equal(res1?.length, 1);
    assert.equal(res1[0].lid, '111@lid');
    const rev = await store.getPNsForLIDs(['222@lid']);
    assert.equal(rev, null);
    store.close();
});

test('messages-recv keys retry counters and phone requests by retryKey and drops paired device cache', () => {
    const src = readFileSync(new URL('../lib/Socket/messages-recv.js', import.meta.url), 'utf8');
    assert.match(src, /messageRetryManager\.restoreRetryCount\(retryKey,/);
    assert.match(src, /messageRetryManager\.tryIncrement\(retryKey\)/);
    assert.match(src, /messageRetryManager\.markRetryFailed\(retryKey\)/);
    assert.match(src, /messageRetryManager\.schedulePhoneRequest\(retryKey,/);
    assert.match(src, /dropPairedDeviceCache/);
    assert.match(src, /failed to persist retry count, still sending retry receipt/);
    assert.match(src, /Check and increment atomically under the same per-\(id, participant\) lock/);
});

test('useSqliteAuthState batches multi-ID keys.get() reads accurately', async () => {
    const auth = await useSqliteAuthState(':memory:', undefined, { driver: 'node:sqlite' });
    try {
        await auth.state.keys.set({
            'lid-mapping': { a: '1', b: '2', c: '3', d: '4' }
        });
        const single = auth.state.keys.get('lid-mapping', ['b']);
        assert.deepEqual(single, { b: '2' });
        const batch = auth.state.keys.get('lid-mapping', ['a', 'c', 'missing', 'd']);
        assert.deepEqual(batch, { a: '1', c: '3', d: '4' });
        const empty = auth.state.keys.get('lid-mapping', []);
        assert.deepEqual(empty, {});
    } finally {
        auth.close();
    }
});
