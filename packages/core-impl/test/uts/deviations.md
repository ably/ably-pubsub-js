# UTS Test Deviations

Tracks confirmed ably-js non-compliance with the Ably spec. Each entry corresponds to a test that fails because ably-js behavior differs from the spec requirement. Tests assert spec behavior and are allowed to fail — the failures document genuine deviations.

Tests marked with `if (!process.env.RUN_DEVIATIONS) this.skip()` are skipped by default but can be run with `RUN_DEVIATIONS=1 npm run test:uts`.

## Skipped Deviations (RUN_DEVIATIONS=1 to run)

These tests assert spec behavior but are skipped by default because they are known to fail. Run with `RUN_DEVIATIONS=1` to execute them.

### realtime_client: RTC1a - echoMessages default does not send echo=true

**Spec (RTC1a)**: The `echoMessages` option (default true) should be sent as `echo=true` query parameter.

**ably-js behavior**: ably-js only sends `echo=false` when `echoMessages` is explicitly false. When `echoMessages` is true (default), no `echo` parameter is sent — the server defaults to echoing.

**Test**: `RTC1a - echoMessages default sends echo=true` — asserts `echo=true` per spec.

---

### connection_ping: RTN13d - ping does not defer in non-connected states

**Spec (RTN13d)**: Ping should be deferred until the connection reaches a resolvable state.

**ably-js behavior**: `ping()` immediately rejects with "not connected".

**Test**: `RTN13d - ping deferred from CONNECTING until CONNECTED`.

**Issue**: [#2203](https://github.com/ably/ably-js/issues/2203)

---

### client_id: RSA7b - auth.clientId not derived from TokenDetails (REST)

**Spec (RSA7b)**: The clientId attribute of the Auth object should be derived from tokenDetails returned from auth requests.

**ably-js behavior**: `auth.clientId` is only set from `ClientOptions.clientId`, not extracted from tokenDetails.

**Tests**: `RSA7b - clientId from TokenDetails`, `RSA7b - clientId from authCallback TokenDetails`, `RSA7 - clientId updated after authorize()`, `RSA12 - Wildcard clientId`, `RSA7 - case 5: clientId inherited from token`.

**Issue**: [#2192](https://github.com/ably/ably-js/issues/2192)

---

### rest_client: RSC7c - addRequestIds not implemented

**Spec (RSC7c)**: The `addRequestIds` option should add a `request_id` query parameter to all REST requests.

**ably-js behavior**: The option is accepted but has no effect.

**Tests**: `RSC7c - request_id query param when addRequestIds is true`, `RSC22_Headers2 - request_id included when addRequestIds enabled`.

**Issue**: [#2196](https://github.com/ably/ably-js/issues/2196)

---

### fallback: RSC15l4 - CloudFront Server header does not trigger fallback

**Spec (RSC15l4)**: A response with a `Server: CloudFront` header and HTTP status `>= 400` should trigger fallback.

**ably-js behavior**: `shouldFallback` only receives the error object, not response headers. The `Server` header is not inspected anywhere in the fallback decision path.

**Tests**: `RSC15l4 - CloudFront Server header triggers fallback` (unit, `rest/unit/fallback.test.ts`; also skipped at integration tier in `rest/integration/proxy/rest_fallback.test.ts`).

**Issue**: [#2197](https://github.com/ably/ably-js/issues/2197)

---

### channels: RTL4c - errorReason not cleared on successful re-attach

**Spec (RTL4c, proposed)**: When a confirmation ATTACHED is received, the channel's errorReason should be set to null.

**ably-js behavior**: After a channel enters FAILED state, a subsequent successful `attach()` does not clear `errorReason`.

**Note**: This is a proposed spec change (see [specification#459](https://github.com/ably/specification/issues/459)).

**Tests**: `RTL4g - errorReason cleared on re-attach from FAILED`, `RTL4g - errorReason cleared on re-attach and detach`.

---

### presence_sync: RTP18a - new sync does not discard in-flight sync

**Spec (RTP18a)**: If a new SYNC sequence begins while one is in progress, the previous sync should be discarded.

**ably-js behavior**: Does not discard the previous sync.

**Test**: `RTP18a - new sync discards previous in-flight sync`.

---

### integration/push_admin: RSH1b2 - push device list pagination missing Link headers

**Spec (RSH1b2)**: `deviceRegistrations.list` with `limit` should support pagination via `hasNext()`.

**Server behavior**: The push admin `GET /push/deviceRegistrations` endpoint does not return `Link` headers when `limit` is used, even when more results exist. With 3 devices registered and `limit=2`, the response returns 2 items but `hasNext()` is false because there is no `Link: rel="next"` header.

**Test**: `RSH1b2 - list supports pagination with limit` in `rest/integration/push_admin.test.ts`.

**Issue**: [ably/realtime#8380](https://github.com/ably/realtime/issues/8380)

---

## Adapted Deviations (tests modified to match ably-js behavior)

These tests have been adapted from the UTS spec to account for ably-js API differences. The test still validates the underlying behavior but uses ably-js's actual API surface.

### fallback: REC1c/REC1d - the legacy `environment`, `restHost` and `realtimeHost` options are not implemented

**Spec (REC1c, REC1c1, REC1c2, REC1d, REC1d1, REC1d2, REC2c5, REC2c6)**: a client may set the primary domain through the `environment`, `restHost` or `realtimeHost` options, which conflict with `endpoint` (error 40106) and among themselves, and suppress fallback domains.

**ably-js behavior**: these options were deprecated in favour of `endpoint` and have been removed, so no combination of them is expressible and the conflict errors are unreachable. `endpoint` covers both forms: a routing policy id (`endpoint: 'main'` — REC1b4) replaces `environment`, and an explicit hostname (`endpoint: 'test.org'` — REC1b2) replaces `restHost`/`realtimeHost`, suppressing fallback domains as those options did (REC2c2).

**Tests**: the tests for the removed options are not derived. The `endpoint` equivalents are covered by `REC1b2 - endpoint as explicit hostname`, `REC1b4 - endpoint as routing policy` and `REC2c2 - explicit hostname endpoint has no fallbacks` (`rest/unit/fallback.test.ts`).

---

### objects/value_types: RTLMV4b - key-type validation untranslatable to JavaScript

**Spec (RTLMV4b)**: `objects/unit/RTLMV4b/evaluate-validates-keys-0` — LiveMap value type consumption validates that entry keys are strings.

**ably-js behavior**: JavaScript object keys are always coerced to strings, so a non-string key cannot reach the validation (the check itself exists at `livemap.ts` `validateKeyValue`). The test is omitted (the only spec Test ID without a derived test); the sibling RTLMV4a/RTLMV4c validation tests cover the reachable cases. The spec test now carries a language-applicability note sanctioning this omission (see the pseudocode conventions in the spec's `uts/README.md`).

---

### objects/internal_live_counter_api: RTLC12e1 - null increment amount defaults to 1 in JS (failure row not applicable)

**Spec (RTLC12e1)**: `increment(null)` is one of the invalid-amount table rows and must fail with 40003 — in languages where `null` is passable and distinguishable from an omitted argument.

**ably-js behavior**: `increment(null)` is runtime-reachable in JS, but the public API defines a nullish amount as equivalent to an omitted argument (`amount ?? 1` at the PathObject/Instance layer), so it increments by 1. What is unreachable is the 40003 failure path for the null row — not the input itself. The spec table carries a language-applicability note sanctioning this and directing such SDKs to assert the default-of-1 behavior instead.

**Test**: `RTLC12e1 - table-driven invalid increment amounts` (`test/uts/objects/unit/live_counter_api.test.ts`) — the null row asserts the increment-by-1 default, pinning the null-means-omitted contract; the remaining rows (NaN, ±Infinity, string, boolean, array, object) assert 40003.

---

### objects: harness and wire-format conventions (not behavioral deviations)

The wire protocol uses numeric operation actions and JSON-stringified `json`/`initialValue` payloads (OM/OD/TM definitions) — the UTS pseudo-code's string action names and parsed objects are readable renderings, and derived tests assert the real wire shapes. Internal-state tests (`objects_pool.test.ts`) observe private fields via `(channel as any)._object._state` etc., since internal-state observation is inherently SDK-specific.

---

### channel_pool/pool_logging: RCP12c - the realtime client logs credentials at micro level, so only the pool's own lines are checked

**Spec (RCP12c)**: the pool must not include an API key, a token or a connection key in a line it logs itself. The UTS (`channel_pool/unit/RCP12c/no-credentials-in-logs-0`) checks every captured line, and allows an SDK whose `RealtimeClient` itself logs these to check the pool's own lines instead, recording the client's leak here.

**ably-js behavior**: the pool's own lines are clean. The realtime client, at `logLevel` 4, logs the key in `BaseClient()` (the client options), in `WebSocketTransport.connect()` (auth params) and in the transport URI of several `ConnectionManager` lines, and logs the connection key in `Connection.close()` and `ConnectionManager.activateTransport()`. This is a deviation of the core client, not of the pool, and was already noted as out of scope in PR #2346.

**Test**: `RCP12a, RCP12c - the pool logs through the log handler, without credentials` (`channel_pool/unit/pool_logging.test.ts`) asserts on the lines that contain `RealtimeChannelPool`.

**Status**: open, in the core client.

---

### channel_pool: harness and timer conventions (not behavioral deviations)

The UTS harness constructs the pool through an SDK-internal client factory; in ably-js that is the `DefaultRealtimeChannelPool` constructor. The pool's failed-client reconnect uses the global `setTimeout`, which the suite's fake clock (it patches `Platform.Config`) does not reach, so the tests that the UTS writes with `ADVANCE_TIME(failedRetryTimeout)` use a short real `failedRetryTimeout` and `pollUntil`, the "short timeouts" fallback of `docs/writing-test-specs.md`. For the same reason, `pendingReconnects` (the harness's `pending_reconnects`) reads the pool's own per-client `failedRetryTimer` rather than a fake clock's pending timers. `RCP10b/reconnect-skipped-1` uses a longer `failedRetryTimeout` (300 ms) than the other timer tests, so that the reconnect cannot fall due before the test reads its baseline attempt count; at 50 ms it did, and the test then passed for a pool that skipped RCP10b's state check.

---

## Spec Points Under Review (compliant, but questioned)

### objects/realtime_object: RTO18d - additive listener registration is a questioned spec point

**Spec (RTO18d / RTE4)**: registering the same listener instance twice for a sync-state event makes it fire twice per emission (additive registration).

**ably-js behavior**: **compliant** — ably-js's `EventEmitter` is list-backed, so the same listener registered twice fires twice; `RTO18d - Duplicate listener registered twice fires twice` passes.

**Why it's here**: the spec point itself is considered questionable — a listener registered twice runs identical logic, so invoking it twice for one event has no practical purpose. ably-java intentionally deviates (its core `EventEmitter` deduplicates by listener instance, firing once) and documents this as a deliberate deviation. Recorded here as a flag for spec reconsideration; ably-js is **not** changed (its behavior currently follows the spec). If the spec point is removed/relaxed, or if alignment on de-duplication is agreed, this becomes a no-op.

---

## Mock Infrastructure Limitations

### MsgPack encoding/decoding not supported

The UTS mock HTTP infrastructure operates at the JSON level. It has no mechanism to encode/decode msgpack binary format.

**Tests affected (10 skipped)**:

- `RSL4c` — binary data with msgpack protocol
- `RSL6` — msgpack bin/str type decoding (2 tests)
- `RSC8a` — default msgpack protocol Content-Type
- `RSC8d` — mismatched Content-Type response
- `RSC8e` — unsupported Content-Type response
- `RSC8` — msgpack error response decoding
- `RSC19c` — msgpack request headers/body/response (3 tests)
