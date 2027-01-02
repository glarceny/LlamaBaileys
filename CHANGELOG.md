# Changelog

## 0.9.1 - 2027-01-02

- fix(retry): make `acceptRetryIds()` check and increment `msgRetryCache` atomically under the same per-`(id, participant)` lock so concurrent retry receipts can never exceed `maxMsgRetryCount` (ports upstream `a30a91b4`).
- fix(retry): keep sending `retry_receipt` in `sendRetryRequest()` even if reading/writing `msgRetryCache` throws (ports upstream `5ae646bb`).

## 0.9.0 - 2027-01-02

Comprehensive Baileys `v7.4.0` hardening & performance wave (preserving all `0.6.16`–`0.8.0` fixes).

- fix(retry): key `messageRetryManager` retry counters, failure markers, and scheduled phone requests by `id:sender` (`retryKey`) instead of `msgId` alone so two senders sharing a message ID never collide or cancel each other (ports upstream `f6a8881e`).
- fix(devices): invalidate the paired PN/LID entry in `userDevicesCache` alongside the notified address during `handleDeviceNotification()` so device adds/removes/updates never leave stale caches on the other namespace (ports upstream `7118f99c`).
- perf(sqlite): batch multi-ID `keys.get()` reads in `useSqliteAuthState()` using chunked `IN (...)` queries (up to 900 IDs per query) while keeping the single-ID fast path on the cached prepared statement (ports upstream `3c067619`).

## 0.8.0 - 2027-01-02

Baileys `v7.4.0` stability, Signal/LID, reconnect, and security wave (while preserving all `0.6.16`–`0.7.1` edit/retry/pHash fixes and `0.7.0` `7.3.1` parity wave).

- fix(signal): validate saved LID ↔ PN mappings bidirectionally in `LIDMappingStore.readValidatedRows()` so conflicting one-way rows are ignored and resolved cleanly via USync (ports upstream `e639c90a`).
- fix(reconnect): check local close and fatal status codes before `restartRequired` (515), only reconnect immediately on the first 515 in a row (`attempt <= 1`), replace fixed jitter with proportional `±25%` jitter capped at `30s`, and keep immediate reconnect (`0–249ms`) after stable connections drop with `408`/`428` (ports upstream `c5e6af91`).
- security(deps): upgrade `ws` to `^8.23.4` (ports upstream `5d49752d`).

## 0.7.1 - 2026-12-28

- fix(messages-recv): never fan out `sendToAll` retry resends to an entire group when a primary device (JID without `:N` suffix) sends a `retry_receipt`. Previously, a single offline member returning and requesting old streaming placeholders (`> *_Sabar.. Lagi mikir..._*`) caused `sendMessagesAgain()` to re-broadcast them to everyone in the group, surfacing stale placeholder bubbles as fresh messages and triggering `pHash` acks. Group retries now always target only the requesting `participant`.

## 0.7.0 - 2026-12-28

Baileys 7.3.1 parity wave (while keeping all `0.6.16`–`0.6.18` edit/retry/pHash fixes).

- feat(messages): add `buildFormNativeFlow()`, `parseFormAnswers()`, and `FORM_NATIVE_FLOW` in `lib/Utils/form-message.js` for sending multi-step WhatsApp forms (`choice` and `text` steps) and reading answers from both WA Web and mobile apps.
- fix(messages): count votes of image polls in `getAggregateVotesInPollMessage()` using `optionHash` (hex) when `pollContentType === IMAGE`.
- fix(newsletter): update `newsletterCreate`, `newsletterMute`/`newsletterUnmute` (`MUTE_ADMIN_ACTIVITY`), `newsletterAdminCount`, `newsletterChangeOwner`, and `newsletterDemote` to use WhatsApp Web's current `QueryIds` and `XWAPaths` (keeping deprecated IDs exported for compatibility).
- fix(newsletter): make `newsletterSubscribers()` read subscriber count from channel metadata and throw a 400 `HttpError` if missing or `NaN`.
- fix(proto): encode 8 repeated numeric fields (`capabilities`, `mode`, `overrideMode`, `shards`, `enabledProducts`, `scanLengths`, `sortedLabelIds`, `modes`) unpacked (`[packed=false]`) to match WhatsApp Web's parser (fixes progressive JPEG `scanLengths` rejection).
- perf(login): skip separate `verifyCurrentPreKeyExists()` lookup in `uploadPreKeysToServerIfRequired()` when the server count is already low.
- fix(auth): harden `useSqliteAuthState()` against failed SQLite rollbacks so subsequent `get`/`set`/`list`/`listIds`/`saveCreds` calls fail loudly instead of silently writing inside a broken transaction.

## 0.6.18 - 2026-12-26

- fix(messages-recv): detect wrapped `editedMessage` payloads *before* `normalizeMessageContent()` unwraps them in both `sendMessagesAgain()` and `recoverPHashMismatch()`. Previously, when a parent message fell out of `messageRetryManager` and was loaded from `makeInMemoryStore` (which stores `{ editedMessage: { message } }` after `messages.update`), `normalizeMessageContent()` stripped the `editedMessage` wrapper so the retry/pHash guards treated it as a normal message and re-broadcasted it to the entire group, causing WhatsApp Android to render *"You received an edited message"* placeholder spam hours later.

## 0.6.17 - 2026-12-26

- fix(messages-recv): skip retry resends in `sendMessagesAgain()` for stale `MESSAGE_EDIT` / `secretEncryptedMessage` edit payloads (`>= 15` minutes old) so delayed retries outside WhatsApp's ~20-minute edit window never surface as *"You received an edited message"* placeholder bubbles.
- fix(messages-recv): never fan out `MESSAGE_EDIT` retries to the entire group via `sendToAll`; always target only the requesting `participant`.
- fix(messages-recv): skip whole-group re-broadcast for `MESSAGE_EDIT` / `secretEncryptedMessage` edit payloads in `recoverPHashMismatch()` while still invalidating `sender-key-memory`, stopping infinite `pHash` mismatch loops on edited messages.

## 0.6.16 - 2026-12-26

- fix(messages-send): always infer and preserve stanza `edit` attribute (`"1"`, `"2"`, `"7"`, `"8"`) inside `relayMessage()` from the protobuf payload (`MESSAGE_EDIT`, `REVOKE`, `pinInChatMessage`, `UNDO_KEEP_FOR_ALL`, and `secretEncryptedMessage` edit types). Previously, retry resends (both single-device and group `sendToAll`) and `pHash` resends called `relayMessage()` without `additionalAttributes.edit`, causing WhatsApp Android clients to render edited streaming messages as separate *"You received an edited message"* placeholder bubbles. Ports the root fix from upstream Baileys (`07b3532`, `873dbb7`) and extends it to `sendToAll` / `pHash` resends.
- fix(messages-send): include `decrypt-fail="hide"` for `POLL_EDIT` (4) and `POLL_ADD_OPTION` (5) as well.

## 0.6.15 - 2026-12-23

One release for the Baileys 7.3.0 parity wave.

- feat: WhatsApp usernames (get/set/remove/check/resolve/learn, MEX queries, USync protocol).
- feat: scheduled messages (`scheduledTimestamp`, `unscheduleMessage`, reveal-key handling, cache and retention).
- feat: sticker packs (`stickerPack` option with the 7.3 encoder) and sticker-pack downloads.
- feat: media transport helpers (`http-request`, `headers`, `map-yielding`), streaming sidecar for audio/video, audio mimetype detection, undici dispatcher uploads.
- feat: `message-addon-send` builders (poll vote, event answer) with stanza meta attributes.
- feat: interactive messages expanded (hosted biz node, copy-button offer adaptation, grouping checks).
- fix: app-state key versioning and per-record key selection, event buffer ordering, binary encode/decode losslessness, SQLite auth store, group history, Mex/business ids and many small fixes.

## 0.6.14 - 2026-12-15

- fix(messages): a sticker with sound keeps its quoted reply: the quote context is attached to the inner stickerMessage, since the audioStickerMessage wrapper has no contextInfo field.

## 0.6.13 - 2026-12-15

- feat: `lateEditFallback: 'warn' | 'send' | 'reject'` decides what a send does when the parent is older than the WhatsApp edit window; `'send'` delivers the content as a new message so the recipient sees no placeholder.

## 0.6.12 - 2026-12-15

- feat: `editOutsideWindow()` is shared by the receive path and a new send-time check: editing a parent older than the WhatsApp edit window logs a warning with its age, and `rejectLateEdits: true` turns it into a 400 error.
- docs: the edit window and placeholder rotation are documented in `docs/modifying-messages.md`.

## 0.6.11 - 2026-12-15

- fix(security): the SQLite auth database, its `-wal` and `-shm` files are chmodded to `0600`, and an existing auth folder is repaired to `0700`.
- fix(store): `writeToFile` writes a temp file and renames it, so a crash cannot leave a corrupt store.
- fix(mex): a malformed GraphQL response throws a clear `HttpError` instead of a raw `SyntaxError`.

## 0.6.10 - 2026-12-15

- fix(store): `loadMessages(jid, count, { after })` returned nothing because the branch was never implemented; it now returns the messages that follow the cursor.
- test: cursor checks for `before`, `after` and an unknown cursor.

## 0.6.9 - 2026-12-15

- fix(security): `useSingleFileAuthState` writes its session file with mode `0600` and repairs existing files on read, like the multi-file store.

## 0.6.8 - 2026-12-15

- fix(recv): `recoverPHashMismatch` passed a string to `keys.set`, which threw `TypeError: Cannot use 'in' operator to search for 'pre-key'` in the auth layer and broke the phash-mismatch recovery path. It now passes `{ 'sender-key-memory': { [remoteJid]: null } }`.
- test: source guard that every `keys.set` call uses an object as its first argument.

## 0.6.7 - 2026-12-15

- feat(debug): `captureUnknownMessages` hook receives unknown message types with the raw decrypted payload, so new WhatsApp types can be researched without changing the proto.
- fix(signal): `migrateSession` also moves the `_status` session row when a PN is migrated to its LID.
- test: unit checks for the capture hook.

## 0.6.6 - 2026-12-15

- feat(proto): WAProto reconciled with the latest upstream schema (WhatsApp Web 2.3000.1058448691) while keeping every existing message, field, field number and enum value.
- The runtime schema is now 665 messages / 233 enums and the bundle stays self-contained (no new dependency).
- Verified: the old schema is a strict subset, all 268 lib references resolve, 52 used message types roundtrip, 51/51 tests pass.

## 0.6.5 - 2026-12-15

One release for the last Baileys 7.2 parity wave.

- feat(auth): `transactWith`, `list`/`listIds` on every auth store, and `migrateAuthState`.
- fix(app-state): a record that decrypts but does not decode is skipped, and `server_sync` is acked immediately with every listed collection resynced.
- feat(status): `statusKind`, status-scoped Signal sessions, `supportsStatusSessions`, status expiry/retry and `class="status"` receipts.
- perf(auth): one process-wide `AsyncLocalStorage` shared by all key stores.
- feat(stickers): send stickers with sound (Ogg Opus or MP4/M4A, max 1 MB / 30 s).
- fix(calls): keep `callerPn`, `groupJid`, `isGroup` and `isVideo` on later call events.
- feat(interactive): legacy buttons and lists are sent like a Meta-hosted business so Android renders them.
- feat(connection): `defaultReconnectPolicy` for sockets created with `autoConnect: false`.
- feat(business): catalog and collections via MEX, product create/update/delete via GraphQL.
- feat(channels): channel edit/delete mutations.
- docs: every ported feature is documented under docs/.

## 0.6.4 - 2026-12-15

- fix(retry): the retry budget is charged once per accepted message id (batched receipts included) and survives a reconnect through `msgRetryCounterCache`.
- fix(send): a refused pre-key no longer fails the send to the other devices, and sender-key fan-out survives a partial refusal.
- fix(session): LID sessions are force-refreshed only for newly mapped LIDs.
- fix(usync): the bot profile protocol reads `<profile>` under `<bot>` and tolerates an empty `<bot/>`.
- fix(communities): `communityMetadata()` falls back to the `<group><parent/>` parser and `communityFetchAllParticipating()` reads `<groups><group>`.
- fix(newsletter): `newsletterCreate()` tolerates a channel without picture, description or name and throws when the reply has no id.
- feat(groups): `groupParticipantsUpdate()` also returns the participant phone number.

## 0.6.3 - 2026-12-14

- fix(media): ranged downloads return the rest of the file for `startByte` without `endByte`, and a first network chunk shorter than the AES block no longer breaks decryption.
- fix(messages): polls with an end time or hidden voter names (`pollCreationMessageV6`) are counted against their options like the older poll versions.
- fix(messages): a quoted reply in a 1:1 chat no longer marks the quote as another chat when the quoted key has a device suffix or a LID/PN alias.
- fix(newsletter): only channel image and video uploads request a server-generated thumbnail, and it is kept on the message.
- fix(recv): Restricted chat placeholders (`<unavailable type="sender_drop">`) are emitted with the reason instead of asking the phone for a resend.

## 0.6.2 - 2026-12-14

- fix(security): auth session files are created with mode `0600` and existing files are repaired on read.
- fix(store): a corrupt store file is quarantined instead of crashing startup, and `maxMessagesPerChat` bounds the in-memory store.
- fix(recv): notification handlers ignore nodes without attrs.
- fix(process-message): malformed `messageStubParameters` no longer throw.
- feat(pkg): `exports` map (deep `lib/` imports keep working) and an `npm test` suite.

## 0.6.1 - 2026-12-14

- chore(core): upgrade the Rust/WASM core from `whatsapp-rust-bridge` 0.5.5 to `baileys-core` 0.6.1 (Signal encryption/decryption faster, lighter app-state reads).

## 0.6.0 - 2026-12-14

- feat: port the Baileys 7.2 message-add-on pipeline (`message-addon`, `message-secret-crypto`, `message-secret-store`).
- feat: persist message secrets in the auth key store so edits, poll votes, reactions, comments, event responses and bot replies decrypt without relying on `getMessage`.
- feat: enforce the 20 minute message-edit window and try every LID/PN identity candidate.
- fix: normalise message-secret add-on target keys in `cleanMessage`.
- fix: set `decrypt-fail="hide"` for every addon WA Web hides (secret-encrypted edits, event responses, poll votes, encrypted reactions).
- chore: remember the secret of every sent message and forget it on revoke.
- chore: brand the project as LlamaBaileys in the README (attribution unchanged).
- feat: `KeyedMutex.exclusive()` and the Baileys 7.2 keyed-mutex semantics.
- feat: `getInteractiveResponse()` helper for buttons, list, template and native flow replies.
- feat: `recentMessageCache: { maxMessages, ttlMs }` option; the default is now 256 messages without a time limit, so late retries still find their message.
- feat: group-status helpers (`wrapGroupStatusMessage`, `isGroupStatusStanza`, `generateStatusMentionMessage`, `getStatusMention`, ...) and a `statusMentions` option on `sendMessage` for status posts.
- feat: `setCallStanzaHandler()` hook so calling plugins can take over call-stanza acks.
- fix: stream errors map like WhatsApp Web (`connectionLost` 408 instead of `badSession` 500 when no code is sent; `516`/`<conflict>` map to `loggedOut`).
- fix: `requestPairingCode()` waits for the `companion_hello` RPC and restores credentials when WhatsApp refuses.
- fix: the offline catch-up keeps requesting batches until the offline end marker.
- feat: MP4 video duration and display size are read from the file when the caller does not pass `seconds`, `width` or `height` (bounded box parser, rotation-aware).
- feat: `newsletterSubscriberOnly` option marks a channel post as subscriber-only (`is_wamo_sub` meta), like WhatsApp Web.
- fix: `MessageRetryManager.flushAll()` exists again as an alias of `clear()`, and the socket end handler calls `clear()`.
- fix: an `encrypt` notification without `<count>` no longer throws; pre-keys are refilled with a full batch whenever `<count>` is present.
- fix: media temp files are removed independently after a send; a missing file is ignored and real errors are logged with the path.
- fix: the `<enc mediatype>` attribute is picked like WhatsApp Web, unwrapping view once, ephemeral, document-with-caption and other containers, and covering every media type (14 unit checks).
- fix: delivery receipts for group statuses carry `class="status"`, like WhatsApp Web.

## 0.5.6 - 2026-11-14

- fix: don't build downloads on the `a.whatsapp.net` placeholder host.
- fix: encrypt a retry resend once, also for groups.
- chore: update WAProto and socket version to `2.3000.1054623785`.

## 0.5.5 - 2026-11-13

- chore: update WAProto and socket version to `2.3000.1054357583`.

## 0.5.4 - 2026-11-12

- chore: update WAProto and socket version to `2.3000.1054241206`.

## 0.5.3 - 2026-11-11

- fix: treat offline zero node as online.
- fix: include the WebSocket close code and reason in the connection closed error.
- fix: do not announce presence on a partial `creds.update`.
- chore: update WAProto and socket version to `2.3000.1053984976`.

## 0.5.2 - 2026-11-10

- fix: add the missing `payment_key_info` stanza attributes when sending `buttons` with `interactiveMessage`.
- fix: only record `sender-key-memory` for devices that received an SKDM.
- fix: do not send retry receipts for undecryptable `fromMe` messages.
- fix: add view once meta tag when sending view once messages.
- chore: update WAProto to `2.3000.1053755068`.
- chore: update default socket version to `2.3000.1053853618`.

## 0.5.1 - 2026-11-06

- fix: fix a typo in `prepareWAMessageMedia()` affecting MIME type detection.

## 0.5.0 - 2026-11-06

- feat: add the missing `genai_sticker` media type when sending `stickerMessage` with the `isAiSticker` attribute.
- feat: automatically detect the MIME type when `mimetype` is empty in the media payload.
- feat: include additional metadata when sending media to newsletters.
- chore: reduce the use of protobuf `.create()` and `.fromObject()` methods when sending messages.
- fix: sticker pack metadata could not be accessed when sending sticker pack messages to newsletter, preventing stickers from being downloaded.
- chore: update WAProto to `2.3000.1053278567`.
- chore: update default socket version to `2.3000.1053373443`.

## 0.4.4 - 2026-11-04

- fix: correctly detect the exact media type in `prepareWAMessageMedia()`.
- chore: update WAProto to `2.3000.1052812464`.
- chore: update default socket version to `2.3000.1052983891`.

## 0.4.3 - 2026-11-01

- chore: update WAProto and socket version to `2.3000.1052238679`.
- fix: prevent `form_message` send failures.
- fix: prevent errors when marking messages as successful in `messageRetryManager`.
- chore: add the missing `server_transcode` parameter to newsletter media uploads.
- chore: expand media upload path and HKDF key mappings.
- chore: add `isBoom` for `HttpError`.
- feat: add debounced phash mismatch recovery on bad ACK.

## 0.4.2 - 2026-10-27

- refactor: Refactor `useMultiFileAuthState()`, `useSingleFileAuthState()`, and `useSqliteAuthState()`.
- chore: Add the `form_message` node attribute when sending A2UI forms via `interactiveMessage`.

## 0.4.1 - 2026-10-26

- refactor: reduce transitive dependencies from 13 to just 2.
- refactor: migrate signal transport to a Rust-based WASM implementation.
- refactor: make `ws` optional for Node.js 22 and above. For older Node.js versions, `ws` must be installed manually.
- chore: reintroduce `printQRInTerminal` in `makeWASocket()`.
- fix: resolve `peerDependencies` conflicts.
- fix: ACK `<status>` stanzas.
- fix: release the per-socket `AsyncLocalStorage` on socket end.
- fix: pairing code broken by missing notification stage check and wrong nonce value.
- fix: avoid QR regression in `validateConnection` check.
- ... I forgot the rest.