# Security

## Auth file permissions

- `useMultiFileAuthState` creates the auth folder with mode `0700` and writes
  every file with mode `0600` (tmp file opened with that mode, then renamed).
- Files written by older versions are `chmod`-repaired to `0600` when they are
  read.
- `useSingleFileAuthState` and `useSqliteAuthState` do not set file modes
  themselves; they inherit your umask. If the filesystem is shared, set the
  permissions yourself (for example `chmod 600 auth_info.json` and the SQLite
  file plus its `-wal`/`-shm` companions).

Auth files contain Signal keys, credentials and tokens. Treat them like
passwords: never commit them, encrypt backups, and restrict who can read them.

## Token handling

- `creds.advSecretKey`, `creds.pairingEphemeralKeyPair`, `creds.noiseKey`,
  `creds.signedIdentityKey` and `creds.me` are secrets.
- Trusted-contact tokens (`tctoken` key type) are stored in the auth key store
  and pruned when expired (at most once per 24 hours).
- Pairing codes are short lived: `requestPairingCode` derives a wrapping key
  from the code and your `pairingEphemeralKeyPair`, and restores the previous
  credentials if WhatsApp refuses the request.
- Media upload/download URLs carry short-lived auth tokens from `media_conn`;
  do not log full media URLs or share them.
- Never log the auth state or full stanzas containing keys - that part is up to
  your own logging.

## decrypt-fail="hide"

WhatsApp Web hides an add-on it cannot decrypt instead of showing a placeholder
bubble. LlamaBaileys does the same: for secret-encrypted edits, event responses,
poll votes, encrypted reactions, comments, member-label and media-notify
protocol messages, the outgoing stanza carries `decrypt-fail="hide"` (see
`relayMessage` in `lib/Socket/messages-send.js`).

On receive, an add-on that fails to decrypt is dropped with a logged reason
(`parent-missing`, `secret-missing`, `decrypt-failed`, `outside-edit-window`,
...); nothing is injected into the chat as a broken message.

Additional integrity checks in the add-on pipeline:

- Edits are only accepted from the parent message's author
  (`sender-mismatch` otherwise).
- Poll votes must be 32-byte option hashes; reactions need a timestamp.
- Edits older than 20 minutes are rejected.
- Group history bundles are only imported when addressed to you, from another member, at most 14 days old, and within size/count limits.

## Responsible use

- This is an unofficial library. It is not affiliated with, endorsed by or
  connected to WhatsApp or Meta, and using it may violate WhatsApp's Terms of
  Service. Accounts can be limited or banned - use a number you can afford to lose.
- Do not use it for spam, bulk unsolicited messaging, scraping people's data,
  or evading blocks. Respect rate limits and the people you message.
- Only process messages and media you have a right to process. You are
  responsible for what your bot stores (message secrets, media, history).
- Keep dependencies updated; `npm audit` your install.
- Report security issues privately to the maintainer rather than opening a
  public issue with reproduce details.
