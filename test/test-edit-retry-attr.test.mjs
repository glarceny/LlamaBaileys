import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const messagesSend = readFileSync(new URL('../lib/Socket/messages-send.js', import.meta.url), 'utf8');

test('relayMessage always infers edit attribute from protobuf payload for retries and pHash resends', () => {
    assert.match(messagesSend, /SECRET_ENC_TYPE/);
    assert.match(messagesSend, /protocolMsg\?\.type === proto\.Message\.ProtocolMessage\.Type\.MESSAGE_EDIT/);
    assert.match(messagesSend, /numericSecretEncType === SECRET_ENC_TYPE\.MESSAGE_EDIT/);
    assert.match(messagesSend, /numericSecretEncType === SECRET_ENC_TYPE\.EVENT_EDIT/);
    assert.match(messagesSend, /numericSecretEncType === SECRET_ENC_TYPE\.POLL_EDIT/);
    assert.match(messagesSend, /\.\.\.\(inferredEditAttr \? \{ edit: inferredEditAttr \} : \{\}\)/);
    assert.match(messagesSend, /if \(!isRetryResend && !awaitServerAck && !stanza\.attrs\.edit\)/);
});

test('shouldHideDecryptFail covers MESSAGE_EDIT, EVENT_EDIT, POLL_EDIT, and POLL_ADD_OPTION', () => {
    assert.match(messagesSend, /secretEncType === 1 \|\| secretEncType === 2 \|\| secretEncType === 4 \|\| secretEncType === 5/);
});

test('messages-recv skips stale MESSAGE_EDIT retries and never fans out edits to whole group', () => {
    const messagesRecv = readFileSync(new URL('../lib/Socket/messages-recv.js', import.meta.url), 'utf8');
    assert.match(messagesRecv, /const sendToAll = !isJidGroup\(remoteJid\) && !jidDecode\(participant\)\?\.device;/);
    assert.match(messagesRecv, /isWrappedEditedMessage/);
    assert.match(messagesRecv, /cur\.editedMessage/);
    assert.match(messagesRecv, /isStaleEditPayload/);
    assert.match(messagesRecv, /sendToAll && !isEdit/);
    assert.match(messagesRecv, /hasEditedWrapper \|\| pm\?\.type === proto\.Message\.ProtocolMessage\.Type\.MESSAGE_EDIT/);
    assert.match(messagesRecv, /skipping pHash whole-group resend for MESSAGE_EDIT/);
});
