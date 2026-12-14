# Testing

## Running the suite

```bash
npm test
```

which is:

```bash
node --test test/*.test.mjs
```

The suite runs offline: it imports library modules and asserts on pure functions,
no WhatsApp connection is made. Node's built-in test runner is used, so there is
nothing else to install.

Run one file:

```bash
node --test test/test-addon.test.mjs
```

## What the suite covers

| File | Coverage |
|---|---|
| `test-addon.test.mjs` | Message-secret crypto round trip; end-to-end edit add-on decryption; the 20 minute edit window; `MessageSecretStore` persistence and decryption through it |
| `test-enc-mediatype.test.mjs` | `getEncMediaType` for plain, wrapped and container media types, plus the recursion depth bound |
| `test-group-status.test.mjs` | Group status wrapping (text, view once, addons, future-proof wrappers), stanza detection, status mention generation/reading, max mention count |
| `test-media-message-fixes.test.mjs` | Media preparation fixes (thumbnails, MIME detection, temp-file cleanup, ...) |
| `test-reported-bugs.test.mjs` | Regressions for reported bugs: `MessageRetryManager.flushAll`, media temp-file cleanup |
| `test-retry-session-ports.test.mjs` | Retry budget, session/LID mapping ports, community metadata fallback, USync bot profile |
| `test-store-hardening.test.mjs` | Corrupt store file quarantine and `maxMessagesPerChat` |

Some files are script-style (they `console.log` PASS/FAIL lines), others use
`node:test` and `node:assert`. Both are executed by the runner; a thrown
assertion fails the run.

The last full run on this branch: **22 tests, 22 pass, 0 fail**.

## Writing a test

1. Create `test/<name>.test.mjs`.
2. Import what you test from `../lib/...` (never from the package name, so the
   test runs against the working tree).
3. Either write a plain script with assertions that throw, or use `node:test`:

```js
import assert from 'node:assert/strict'
import test from 'node:test'
import { getInteractiveResponse } from '../lib/Utils/interactive-response.js'

test('reads a native flow reply', () => {
  const response = getInteractiveResponse({
    message: {
      interactiveResponseMessage: {
        nativeFlowResponseMessage: { name: 'quick_reply', paramsJson: '{"id":"a"}', version: 1 },
        body: { text: 'ok' }
      }
    }
  })
  assert.equal(response.type, 'native_flow')
  assert.equal(response.id, 'a')
})
```

4. Keep tests deterministic and offline. Provide a silent logger object
   (`{ debug(){}, info(){}, trace(){}, warn(){}, error(){} }`) instead of the real one.
5. Run `node --test test/<name>.test.mjs` before committing.

There is no lint script in `package.json`; `node --check` is a quick syntax check
for standalone scripts.
