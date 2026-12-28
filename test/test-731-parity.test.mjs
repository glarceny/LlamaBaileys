import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { proto } from '../WAProto/index.js';
import { QueryIds, XWAPaths } from '../lib/Types/Mex.js';
import { FORM_NATIVE_FLOW, buildFormNativeFlow, parseFormAnswers, getAggregateVotesInPollMessage } from '../lib/Utils/index.js';

test('WAProto encodes scanLengths unpacked (field 22, wire type 0)', () => {
    const encoded = proto.Message.ImageMessage.encode({ scanLengths: [100, 200] }).finish();
    // Unpacked field 22 wire type 0 -> tag = (22 << 3) | 0 = 176 (0xb0 0x01)
    assert.equal(encoded[0], 0xb0);
    assert.equal(encoded[1], 0x01);
    const decoded = proto.Message.ImageMessage.decode(encoded);
    assert.deepEqual(Array.from(decoded.scanLengths), [100, 200]);
});

test('getAggregateVotesInPollMessage counts IMAGE poll votes via optionHash', () => {
    const optHashA = createHash('sha256').update('A').digest('hex');
    const optHashB = createHash('sha256').update('B').digest('hex');
    const res = getAggregateVotesInPollMessage({
        message: {
            pollCreationMessage: {
                pollContentType: proto.Message.PollContentType.IMAGE,
                options: [
                    { optionName: 'Alpha', optionHash: optHashA },
                    { optionName: 'Beta', optionHash: optHashB }
                ]
            }
        },
        pollUpdates: [
            {
                pollUpdateMessageKey: { remoteJid: '123@g.us', fromMe: false, participant: 'alice@s.whatsapp.net' },
                vote: { selectedOptions: [Buffer.from(optHashB, 'hex')] }
            }
        ]
    }, 'me@s.whatsapp.net');
    const beta = res.find(r => r.name === 'Beta');
    const alpha = res.find(r => r.name === 'Alpha');
    assert.deepEqual(beta.voters, ['alice@s.whatsapp.net']);
    assert.deepEqual(alpha.voters, []);
});

test('form-message builds valid native flow and parses both WA Web and mobile answers', () => {
    const flow = buildFormNativeFlow({
        button: 'Isi Form',
        steps: [
            {
                type: 'choice',
                id: 'rating',
                label: 'Nilai',
                options: [
                    { id: 'good', title: 'Bagus' },
                    { id: 'bad', title: 'Kurang' }
                ]
            },
            {
                type: 'text',
                label: 'Catatan',
                fields: [{ id: 'note', label: 'Tulis catatan', required: false }]
            }
        ]
    });
    assert.equal(flow.buttons[0].name, FORM_NATIVE_FLOW);
    const params = JSON.parse(flow.messageParamsJson);
    assert.equal(params.version, '2');
    assert.equal(params.payload.type, 'a2ui_form');
    assert.throws(() => buildFormNativeFlow({
        button: 'Isi',
        steps: [{ type: 'text', label: 'L', fields: [{ id: 'response', label: 'Bad' }] }]
    }));
    assert.deepEqual(parseFormAnswers({ rating: 'good' }), { rating: 'good' });
    assert.deepEqual(parseFormAnswers({ response: JSON.stringify({ rating: 'good' }) }), { rating: 'good' });
    assert.equal(parseFormAnswers(['invalid']), undefined);
});

test('Mex QueryIds and XWAPaths retain deprecated IDs and expose 7.3.1 IDs', () => {
    assert.equal(QueryIds.NEWSLETTER_CREATE, '25149874324715067');
    assert.equal(QueryIds.CREATE, '8823471724422422');
    assert.equal(QueryIds.NEWSLETTER_USER_SETTING, '24350482511214957');
    assert.equal(QueryIds.NEWSLETTER_ADMIN_INFO, '26278439461859188');
    assert.equal(QueryIds.NEWSLETTER_CHANGE_OWNER, '9546742745432473');
    assert.equal(QueryIds.NEWSLETTER_DEMOTE, '9880997548630971');
    assert.equal(XWAPaths.xwa2_newsletter_admin_demote, 'xwa2_newsletter_admin_demote');
    assert.equal(XWAPaths.xwa2_newsletter_update_user_setting, 'xwa2_newsletter_update_user_setting');
    const nl = readFileSync(new URL('../lib/Socket/newsletter.js', import.meta.url), 'utf8');
    assert.match(nl, /MUTE_ADMIN_ACTIVITY/);
    assert.match(nl, /Number\.isNaN\(subscribers\)/);
});

test('use-sqlite-auth-state guards failed rollback transactions', () => {
    const src = readFileSync(new URL('../lib/Utils/use-sqlite-auth-state.js', import.meta.url), 'utf8');
    assert.match(src, /const assertUsable =/);
    assert.match(src, /const isInTransaction =/);
    assert.match(src, /change\(\(\) => applySetTx\(data\)\)/);
});
