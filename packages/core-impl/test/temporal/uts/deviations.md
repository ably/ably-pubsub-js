# Temporal UTS deviations

The tests in this directory are derived from the Temporal Universal Test Spec, `uts/temporal/` in the [specification repository](https://github.com/ably/specification), for the spec `specifications/temporal-features.md`. Each test carries a `// UTS: <test ID>` comment.

## Spec points the implementation does not meet

None known. Any test that fails because ably-js differs from the spec is skipped unless `RUN_DEVIATIONS` is set, and listed here.

## Adapted tests

These tests check the spec requirement in a different way from the UTS, because of a limit of the test environment rather than of the implementation.

- **Log assertions in workflow code** (`relay_workflow` TMPRW5c, `relay_start` TMPR7a and TMPR8d): the UTS asserts the warnings that the relay workflow and `complete()` log. Workflow code logs through the Temporal runtime's logger, which these tests do not capture, so the log assertions are omitted. The behaviour around them is still asserted.
- **Fake timers** (`worker_failures` TMPW5, `relay_activity` TMPRA6b and TMPRA6c): the repository has no fake timer library, so these tests use real time with short timeouts, as the UTS notes allow. TMPW5 asserts a lower bound on the heartbeat count rather than an exact count.
- **Error response without an Ably code** (`worker_failures` TMPF2a): the UTS mock HTTP client gives an error response without an Ably error body the code `status * 100`. ably-js's Node HTTP client reports `NaN` for a response without an `X-Ably-Errorcode` header, so the test resolves the request with the error that client produces.
- **Cancelled request** (`worker_plugin` TMPW1d): the plugin creates its client with the built `@ably/pubsub-server`, which the UTS mock HTTP client does not reach, so the test points the client at a local HTTP server that never responds.
- **Relay source** (`relay_activity`): the fake source is passed to `createRelayActivities` through its internal `openSource` parameter.
- **Channel map** (`worker_activities` TMPW3): ably-js has no `Channels#exists` (RSN2), so the test reads the client's channel map, as the UTS note allows.
- **Absent values** (`failures` TMPF4b, TMPF4c, TMPF4d): `getAblyErrorDetails` returns `undefined`, which the spec allows in JavaScript where it says `null`.
