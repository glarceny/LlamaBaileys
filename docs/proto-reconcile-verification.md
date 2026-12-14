# WAProto reconciliation verification

Branch `feat/proto-reconcile`, based on `d20216c` (main). The merged schema is
upstream `packages/proto/WAProto.proto` (WhatsApp Web revision `1058448691`,
version `2.3000.1058448691`) plus the fork-only messages, enums and fields. The
fork ships no `.proto` source, so its schema was recovered from the bundled
runtime (field names/types from `WAProto/index.d.ts`, field numbers and wire
types by encoding every field through the bundled encoder).

Generation tools (`protobufjs` 8.8.1, `protobufjs-cli` 2.7.1, `long` 5.3.2,
`esbuild` 0.28.2) were installed outside the repository; `package.json` is
unchanged and the new `WAProto/index.js` has no imports.

## Resulting schema

| | fork (old) | upstream | merged (new) |
| --- | ---: | ---: | ---: |
| messages | 648 | 642 | 665 |
| enums | 223 | 229 | 233 |

Merged = 625 shared + 23 fork-only + 17 upstream-only messages;
219 shared + 4 fork-only + 10 upstream-only enums.
No shared field number, wire type or enum value had to change.

## Gates

### 1. Library loads

```
$ node -e "import('./lib/index.js').then(m => console.log(Object.keys(m).length))"
405
```

### 2. Test suite

```
$ npm test
1..51
# tests 51
# pass 51
# fail 0
```

### 3. Superset check (old schema ⊆ merged schema)

Parses the merged `.proto`, compares every old message/field/enum value:

```
{"checkedMessages":648,"checkedFields":3197,"checkedEnumValues":1609,"errors":0}
SUPERSET OK
```

The same check against the regenerated runtime (re-probed from the new bundle)
also passes:

```
messages: 665 enums: 233
failures: 0
{"messages":648,"fields":3197,"enumValues":1609,"errors":0}
RUNTIME SUPERSET OK
```

Upstream preservation (every upstream message/field/enum still present at the
same number):

```
{"msgs":642,"fields":3211,"enums":229,"ev":1653,"errors":0}
UPSTREAM PRESERVED
```

### 4. Reference check (`lib/**/*.js` and `lib/**/*.d.ts`)

Every `proto.*` / `WAProto.*` chain used by the library resolves in the new
schema:

```
{"references":268,"uniqueUnresolved":0}
REFERENCES OK
```

The only name absent from any proto build is `LIDMigrationMappingSyncPayload`,
which `lib/Utils/process-message.js` already reads through `?.` and guards; it
was absent from the old build too.

### 5. Roundtrip check (messages the fork uses)

For each of the 52 message types referenced by `lib`, every field is encoded,
decoded and re-encoded; the bytes must be identical:

```
{"usedMessages":52,"fieldChecks":550,"problems":0}
ROUNDTRIP OK
```

### 6. Old/new runtime equivalence (all 648 messages)

Every field of every old message is encoded with a battery of values through
both the old and new bundle, byte-compared, and each byte stream is decoded with
both runtimes:

```
{"messages":648,"fields":3197,"encodes":6460,"problems":0}
EQUIVALENCE OK
```

### 7. Targeted tests

```
test-addon               # tests 1  # pass 1  # fail 0
test-group-status        # tests 1  # pass 1  # fail 0   (0 FAIL lines)
test-enc-mediatype       # tests 1  # pass 1  # fail 0
test-media-message-fixes # tests 6  # pass 6  # fail 0   (video metadata cases)
```

There is no dedicated group-history test file on this branch; `GroupHistory`,
`GroupHistoryWithMessageBytes`, `UnCountedAssociatedMessageList` and
`UnCountedAssociatedMessageListWithMessageBytes` are covered by the deep
roundtrip below (nested messages, comments, pinned messages, association type)
and by the equivalence gate:

```
{"pass":14,"fails":0}
FORK-ONLY ROUNDTRIP OK
```

### 8. Decode robustness

Random bytes and truncated fixtures decoded against every message:

```
{"cases":8086,"ok":910,"rangeError":4068,"otherError":3108,"parityMismatch":0,"hardCrash":0}
ROBUSTNESS OK
```

Every failure is a normal `Error`/`RangeError`; no case where the old runtime
decoded and the new one threw.

### 9. TypeScript

`lib/index.d.ts` compiled with `tsc --noEmit` (TypeScript 5.9.3):

- before: 13 pre-existing errors (none in WAProto)
- after: the same 13 errors, 0 new

The generated d.ts keeps `$Properties`/`$Shape` for every message (pbts emits
them) and is self-contained: no `protobufjs` or `long` import remains.
