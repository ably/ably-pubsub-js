# Ably Pub/Sub Temporal plugin

Call the Ably REST API from [Temporal](https://temporal.io/) workflow code with an API that mirrors the Ably HTTP client, `PubSubHttpClient`.

Temporal workflow code must be deterministic, so any I/O, including a request to Ably, has to run in an activity. The Temporal plugin does this for you: each Ably call you make from workflow code runs as a Temporal activity on your worker, which makes the request with a real Ably HTTP client. You keep the familiar `channels.get(...).publish(...)` API, and Temporal records, retries and replays each call like any other activity.

The plugin ships in the `@ably/pubsub-server` package as two entry points:

- `@ably/pubsub-server/temporal` is the worker entry point. It provides `AblyHttpPlugin`, which registers the Ably activities on a Temporal worker, and `AblyRelayPlugin`, which registers the activity that [relays a Workflow Stream](#relaying-workflow-streams) to Ably.
- `@ably/pubsub-server/temporal/workflow` is the workflow entry point. It provides `TemporalAblyHttpClient`, the client you use in workflow code, and `startAblyRelay`, which starts the relay.

> [!NOTE]
> For more information about Ably and the concepts used here, see the official [Ably documentation](https://ably.com/docs/). For Temporal concepts such as workflows, activities, retry policies and plugins, see the [Temporal TypeScript SDK documentation](https://docs.temporal.io/develop/typescript).

---

<!-- @import "[TOC]" {cmd="toc" depthFrom=2 depthTo=6 orderedList=false} -->
<!-- code_chunk_output -->

- [When to use it](#when-to-use-it)
- [Requirements](#requirements)
- [Installation](#installation)
- [Worker setup](#worker-setup)
  - [Using LiveObjects](#using-liveobjects)
  - [Using other Temporal plugins](#using-other-temporal-plugins)
- [Workflow usage](#workflow-usage)
  - [Options](#options)
  - [Activity summaries](#activity-summaries)
- [Supported API](#supported-api)
  - [Not supported](#not-supported)
- [Retries and idempotency](#retries-and-idempotency)
  - [Calls are deduplicated](#calls-are-deduplicated)
  - [Keeping retries within the deduplication window](#keeping-retries-within-the-deduplication-window)
  - [Cancellation, timeouts and heartbeats](#cancellation-timeouts-and-heartbeats)
  - [Appends are not deduplicated](#appends-are-not-deduplicated)
  - [Retried LiveObjects operations](#retried-liveobjects-operations)
  - [Push notifications](#push-notifications)
  - [Turning off idempotent publishing](#turning-off-idempotent-publishing)
- [Errors](#errors)
  - [Errors from Ably](#errors-from-ably)
  - [Which errors are retried](#which-errors-are-retried)
  - [Errors raised in workflow code](#errors-raised-in-workflow-code)
- [Logging](#logging)
  - [What the plugin logs](#what-the-plugin-logs)
  - [What the relay logs](#what-the-relay-logs)
  - [Forwarding the Ably client's logs to Temporal](#forwarding-the-ably-clients-logs-to-temporal)
- [Binary data and results](#binary-data-and-results)
- [Pagination](#pagination)
- [Registering the activities without the plugin](#registering-the-activities-without-the-plugin)
- [Relaying Workflow Streams](#relaying-workflow-streams)
  - [Relay requirements](#relay-requirements)
  - [Relay worker setup](#relay-worker-setup)
  - [Starting the relay](#starting-the-relay)
  - [Relay options](#relay-options)
  - [Completion](#completion)
  - [Delivery](#delivery)
  - [When a route fails](#when-a-route-fails)
  - [Adapters](#adapters)
  - [Upgrading](#upgrading)
- [Exports](#exports)

## <!-- /code_chunk_output -->

## When to use it

Use the plugin for the non-streamed content that an agent workflow delivers to its users, such as:

- Status updates, for example `thinking`, `searching` or `complete`.
- The final reply, once a model call has returned it in full.
- Presence checks, for example to find out whether the user is still online before notifying them.
- Reading and updating [LiveObjects](https://ably.com/docs/liveobjects) state on a channel.

The HTTP client is not designed for token streaming. Each call is a separate activity, which adds latency and a workflow history event per call. To stream tokens as a model produces them, either publish them to a Workflow Stream and [relay it to Ably](#relaying-workflow-streams), or publish from inside your own activity, for example with a realtime client from `createRealtimeClient`, in the same activity that makes the model call.

## Requirements

- **Node.js 22 or later**, which `@ably/pubsub-server` requires. See `engines` in its [package.json](../packages/server/package.json).
- **`@temporalio/*` 1.18.0 or later.** By default, the workflow derives message IDs from a named random stream (`getRandomStream`), which was added to `@temporalio/workflow` in 1.18.0. See [Retries and idempotency](#retries-and-idempotency).
  - On an earlier version, the first workflow task that publishes fails with a `TypeError` that names the required version. The workflow resumes once the worker is redeployed with 1.18.0 or later.
  - The workflow only uses named random streams for idempotent publishing, so with [`idempotentPublishing: false`](#turning-off-idempotent-publishing) it does not throw this error on earlier versions. 1.18.0 remains the supported minimum.
  - The worker entry point also requires `@temporalio/plugin`, which was first released in 1.13.2. Without it, `@ably/pubsub-server/temporal` fails to load with Node.js's module-not-found error.
- **`@temporalio/*` 1.27.0 or later, and `@temporalio/workflow-streams`, for the relay only.** See [Relay requirements](#relay-requirements).

## Installation

The Temporal packages are optional peer dependencies of `@ably/pubsub-server`, so npm does not install them for you. Install them alongside `@ably/pubsub-server`, all at the same version as each other:

```sh
npm install @ably/pubsub-server @temporalio/worker @temporalio/workflow @temporalio/activity @temporalio/common @temporalio/plugin
```

You also need `@temporalio/client` in the application that starts your workflows.

Import `@ably/pubsub-server/temporal` only in worker code, and `@ably/pubsub-server/temporal/workflow` only in workflow code. The worker entry point loads worker-only Temporal packages, which cannot be bundled into a workflow, and the plugin creates the Ably client on the worker, which cannot run in a workflow. Type-only imports from `@ably/pubsub-server` and `@ably/pubsub-server/liveobjects`, such as `import type { InboundMessage } from '@ably/pubsub-server'`, are fine in workflow code.

## Worker setup

Add an `AblyHttpPlugin` to the `plugins` of your worker, with the same `ClientOptions` as any other Ably client (see [Getting started with Pub/Sub in JavaScript](https://ably.com/docs/getting-started/javascript)):

```typescript
// worker.ts
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { AblyHttpPlugin } from '@ably/pubsub-server/temporal';

const connection = await NativeConnection.connect({ address: 'localhost:7233' });

const worker = await Worker.create({
  connection,
  namespace: 'default',
  taskQueue: 'agents',
  workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
  plugins: [new AblyHttpPlugin({ clientOptions: { key: process.env.ABLY_API_KEY } })],
});

await worker.run();
```

The plugin creates its own Ably HTTP client from the options, with `createHttpClient` from `@ably/pubsub-server`, and registers one activity per Ably operation. Every activity name starts with `ably.`, so do not give your own activities names that start with `ably.`. `Worker.create` throws a `TypeError` if the `activities` you pass to it already have an activity under one of the plugin's names, or if the worker has more than one `AblyHttpPlugin`. To use Ably with different client options, add each `AblyHttpPlugin` to a worker on its own task queue, and set `activityOptions.taskQueue` in the `TemporalAblyHttpClient` options to choose the task queue in workflow code. All workflows on the worker share the plugin's client, and the client's credentials stay on the worker: workflow code never sees them.

`AblyHttpPlugin` takes these options:

| Option          | Description                                                                    |
| --------------- | ------------------------------------------------------------------------------ |
| `clientOptions` | Required. The `ClientOptions` of the Ably HTTP client that the plugin creates. |

The constructor throws a `TypeError` if `clientOptions` is not an object.

Only the plugin's activities use its client. Use a client of your own, from `createHttpClient`, in your own activities. The activities get each channel from the plugin's client when they need it, and release it once no activity on the worker is using it, so the client does not keep a channel for every name the worker has ever used.

### Using LiveObjects

`channel.object` needs the plugin's client to have the LiveObjects plugin from `@ably/pubsub-server/liveobjects`. Pass it in `clientOptions`:

```typescript
import { LiveObjects } from '@ably/pubsub-server/liveobjects';
import { AblyHttpPlugin } from '@ably/pubsub-server/temporal';

const plugin = new AblyHttpPlugin({ clientOptions: { key: process.env.ABLY_API_KEY, plugins: { LiveObjects } } });
```

Without it, the `ably.channel.object.*` activities fail with a non-retryable Ably error, code 40019.

### Using other Temporal plugins

`AblyHttpPlugin` is a standard Temporal worker plugin, so it can be combined with others, such as `AiSdkPlugin` from [`@temporalio/ai-sdk`](https://www.npmjs.com/package/@temporalio/ai-sdk), which runs Vercel AI SDK model calls as activities:

```typescript
// worker.ts
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { AiSdkPlugin } from '@temporalio/ai-sdk';
import { gateway } from 'ai';
import { AblyHttpPlugin } from '@ably/pubsub-server/temporal';

const connection = await NativeConnection.connect({ address: 'localhost:7233' });

const worker = await Worker.create({
  connection,
  namespace: 'default',
  taskQueue: 'agents',
  workflowsPath: fileURLToPath(new URL('./workflows/agent.ts', import.meta.url)),
  plugins: [
    // Runs model calls as activities. Uses AI_GATEWAY_API_KEY from the worker environment.
    new AiSdkPlugin({ modelProvider: gateway }),
    // Runs Ably REST calls as activities.
    new AblyHttpPlugin({ clientOptions: { key: process.env.ABLY_API_KEY } }),
  ],
});

await worker.run();
```

## Workflow usage

In workflow code, construct a `TemporalAblyHttpClient` and use it as you would the Ably HTTP client. Constructing it does not run an activity, so you can create it at module scope:

```typescript
// workflows/agent.ts
import { workflowInfo } from '@temporalio/workflow';
import { TemporalProvider } from '@temporalio/ai-sdk/workflow';
import { generateText, type ModelMessage } from 'ai';
import { TemporalAblyHttpClient } from '@ably/pubsub-server/temporal/workflow';

const ably = new TemporalAblyHttpClient();

const provider = new TemporalProvider({
  languageModel: { startToCloseTimeout: '2 minutes' },
});

export async function agentWorkflow(input: { messages: ModelMessage[] }): Promise<{ text: string }> {
  const channel = ably.channels.get(`chat:${workflowInfo().workflowId}`);

  // Runs as an Ably activity.
  await channel.publish('agent.status', { status: 'thinking' });

  // Runs as an AI SDK activity.
  const { text } = await generateText({
    model: provider.languageModel('anthropic/claude-sonnet-4.5'),
    messages: input.messages,
  });

  // Each publish runs as another Ably activity.
  await channel.publish('agent.reply', { role: 'assistant', text });
  await channel.publish('agent.status', { status: 'complete' });

  return { text };
}
```

Each method resolves with the result of the matching Ably REST method, once its activity has completed. For example, `publish()` resolves with the message serials, and `presence.get()` resolves with a page of presence members:

```typescript
const members = await channel.presence.get({ clientId: userId });
const userIsOnline = members.items.length > 0;
```

### Options

`TemporalAblyHttpClient` takes these options:

| Option                 | Default                                                                  | Description                                                                                                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `activityOptions`      | `startToCloseTimeout` of 30 seconds, and Temporal's default retry policy | The `ActivityOptions` for the Ably activities, without `summary`. They are applied on top of the defaults.                                                                                                     |
| `localActivityOptions` | Not set                                                                  | When set, Ably operations run as local activities with these `LocalActivityOptions`, without `summary`, applied on top of a default `startToCloseTimeout` of 30 seconds. Cannot be set with `activityOptions`. |
| `idempotentPublishing` | `true`                                                                   | Whether the workflow derives idempotency keys for calls that have none, so that Ably deduplicates a retried call. See [Retries and idempotency](#retries-and-idempotency).                                     |

Temporal's default retry policy retries a failed activity indefinitely, with an exponential backoff that starts at 1 second and is capped at 100 seconds. Ably errors that a retry cannot fix, such as most 4xx errors, are not retried. See [Which errors are retried](#which-errors-are-retried). Ably only deduplicates a retried call within its deduplication window of 2 minutes. See [Keeping retries within the deduplication window](#keeping-retries-within-the-deduplication-window).

The options apply to every call made through a `TemporalAblyHttpClient`. To use different options for different calls, create more than one. For example, best-effort status updates can run as local activities with a few attempts, while the final reply uses durable retries:

```typescript
import { TemporalAblyHttpClient } from '@ably/pubsub-server/temporal/workflow';

// Local activities have lower latency, which suits short calls such as status updates.
const statusAbly = new TemporalAblyHttpClient({
  localActivityOptions: { retry: { maximumAttempts: 3 } },
});

const ably = new TemporalAblyHttpClient({
  activityOptions: { startToCloseTimeout: '10 seconds' },
});
```

Setting both `activityOptions` and `localActivityOptions` throws a `TypeError`. See [Errors raised in workflow code](#errors-raised-in-workflow-code).

### Activity summaries

Each activity has a summary that names the operation, which the Temporal UI shows alongside the activity:

| Call                                                    | Summary                                     |
| ------------------------------------------------------- | ------------------------------------------- |
| A channel method, such as `publish` or `presence.get`   | `publish chat:123`, `presence.get chat:123` |
| `next()`, `first()` or `current()` on a page of results | `history chat:123 (next page)`              |
| `time()`                                                | `time`                                      |
| A push admin method                                     | `push.admin.deviceRegistrations.save`       |
| `request()`                                             | `request POST /path`                        |
| `batchPublish()`, `batchPresence()`                     | `batchPublish (3 channels)`                 |

The summary of `request()` does not include the `params` you pass, so their values do not appear in the UI. The summaries cannot be changed, so `activityOptions` and `localActivityOptions` do not take a `summary`.

## Supported API

`TemporalAblyHttpClient` and the objects it returns mirror the Ably HTTP client. Each method runs one activity, registered under the name below. The names are exported as `ActivityNames` from `@ably/pubsub-server/temporal`.

| Method                                      | Activity name                                                                      |
| ------------------------------------------- | ---------------------------------------------------------------------------------- |
| `TemporalAblyHttpClient.channels.get(name)` | None. Getting a channel does not run an activity.                                  |
| `TemporalAblyHttpClient.time()`             | `ably.time`                                                                        |
| `TemporalAblyHttpClient.request()`          | `ably.request`                                                                     |
| `TemporalAblyHttpClient.batchPublish()`     | `ably.batchPublish`                                                                |
| `TemporalAblyHttpClient.batchPresence()`    | `ably.batchPresence`                                                               |
| `channel.publish()`                         | `ably.channel.publish`                                                             |
| `channel.history()`                         | `ably.channel.history`                                                             |
| `channel.status()`                          | `ably.channel.status`                                                              |
| `channel.getMessage()`                      | `ably.channel.getMessage`                                                          |
| `channel.updateMessage()`                   | `ably.channel.updateMessage`                                                       |
| `channel.deleteMessage()`                   | `ably.channel.deleteMessage`                                                       |
| `channel.appendMessage()`                   | `ably.channel.appendMessage`                                                       |
| `channel.patchMessage()`                    | `ably.channel.patchMessage`                                                        |
| `channel.getMessageVersions()`              | `ably.channel.getMessageVersions`                                                  |
| `channel.presence.get()`                    | `ably.channel.presence.get`                                                        |
| `channel.presence.history()`                | `ably.channel.presence.history`                                                    |
| `channel.annotations.publish()`             | `ably.channel.annotations.publish`                                                 |
| `channel.annotations.delete()`              | `ably.channel.annotations.delete`                                                  |
| `channel.annotations.get()`                 | `ably.channel.annotations.get`                                                     |
| `channel.object.get()`                      | `ably.channel.object.get`                                                          |
| `channel.object.publish()`                  | `ably.channel.object.publish`                                                      |
| `push.admin.<method>()`                     | `ably.push.admin.<method>`, for example `ably.push.admin.deviceRegistrations.save` |

`push.admin` has `publish()`, `createApnsBroadcast()`, `liveActivity.start()`, `update()` and `end()`, `deviceRegistrations.save()`, `get()`, `list()`, `remove()` and `removeWhere()`, and `channelSubscriptions.save()`, `list()`, `listChannels()`, `remove()` and `removeWhere()`. It does not need the Push plugin on the worker's client, which is only needed to activate a device.

`request()` reaches any Ably REST endpoint that the plugin does not wrap. An error response from Ably resolves with `success` set to `false`, as it does in the Ably HTTP client.

### Not supported

- **Encrypted channels.** The `cipher` channel option is not supported, and neither are other channel options. `channels.get()` in workflow code takes only a channel name, and throws if it is passed channel options.
- **`stats()`.** It is of little use from an agent workflow. Use `request()` if you need it.
- **`auth`.** Authentication is configured on the worker's client. Issue tokens from your application's auth server.
- **`object.generateObjectId()`.** Publish create operations without a pre-generated object ID.

## Retries and idempotency

Temporal retries an activity that fails. A retry only repeats a call when Ably accepted an earlier attempt's request but the activity did not get its response, because the response was lost, the request timed out, or the worker crashed while waiting for it. The plugin sends each call so that Ably deduplicates such a retry where Ably supports it. This section describes what a retry of each call does.

### Calls are deduplicated

When idempotent publishing is enabled, which is the default, the workflow derives an idempotency key for each call from a random stream seeded by the workflow, so the key is the same on every attempt of the activity and on every replay of the workflow. Each call gets a new key. The key is sent in the form that each endpoint deduplicates on:

- `channel.publish()`: each message gets an ID of the form `<base>:<index>`, where the base is the key.
- `batchPublish()`: as for `channel.publish()`. Each spec gets its own base.
- `channel.updateMessage()` and `channel.deleteMessage()`: the key is sent as the `idempotencyKey` option. A retry returns the `versionSerial` of the first attempt, and creates no new version.
- `channel.annotations.publish()` and `channel.annotations.delete()`: the annotation gets an ID of the form `<base>:0`.
- `channel.object.publish()`: each operation gets an ID, so a retried `counterInc` is not applied twice. A call that includes a `mapCreate` or `counterCreate`, or an operation whose `path` has a wildcard, such as `scores.*`, throws instead, because Ably cannot deduplicate a retry of it. See [Retried LiveObjects operations](#retried-liveobjects-operations).

Ably does not apply a retry with the same IDs or key again. A retried publish returns the serials of the first attempt.

IDs are only assigned when no message in the call has an `id`. For `batchPublish()` this applies to each spec separately, and for `object.publish()` to the operations. An annotation is only assigned an ID when it has none, and an update or delete is only assigned a key when its options have no `idempotencyKey`. If you set IDs or keys yourself, the call is sent with the ones you set. Ably shares one set of IDs and keys across the publishes, updates, deletes, appends, annotations and LiveObjects operations on a channel, so an ID or key you set must be unique among them. The objects you pass in are never modified.

Deduplication only holds within one channel epoch. A retry that arrives after Ably relocates the channel, or after an idle channel is disposed and later reactivated, is applied again, even within the [deduplication window](#keeping-retries-within-the-deduplication-window).

On a channel whose namespace has message updates, deletes and appends enabled, a deduplicated publish is not broadcast to subscribers, but its content replaces the stored copy of the message. Every attempt of a plugin call sends the same content, so a retry leaves the stored copy as it was. A publish from another workflow run that reuses an ID you set replaces the stored copy with that run's content.

On a namespace with server-side batching or conflation enabled, which is off by default, Ably does not deduplicate on message IDs or idempotency keys.

### Keeping retries within the deduplication window

Ably only deduplicates a retry that arrives within its deduplication window, which is 2 minutes after Ably accepted the first attempt. Temporal's default retry policy keeps retrying for much longer: the waits between attempts alone add up to 127 seconds before the eighth attempt, and to 227 seconds before the ninth. The eighth attempt therefore always arrives after the window, and an earlier attempt can too when the attempts before it ran for a long time. A retry that arrives after the window is applied again. A message is published again with the same message IDs, an update or delete creates another version of the message, an annotation is published again, and a LiveObjects operation is applied again.

To keep every attempt within the window, set `scheduleToCloseTimeout` in `activityOptions`, and leave room for the last attempt to run for its `startToCloseTimeout`:

```typescript
const ably = new TemporalAblyHttpClient({
  activityOptions: { startToCloseTimeout: '30 seconds', scheduleToCloseTimeout: '90 seconds' },
});
```

Once that time is up, the activity fails with a timeout, and the workflow cannot tell whether the last attempt reached Ably.

### Cancellation, timeouts and heartbeats

Within an attempt, the worker's Ably client sends the request to Ably's primary host, and then to a fallback host after a timeout, a connection error or a 500 to 504 response, waiting up to the client's `httpRequestTimeout` for each.

Once Temporal cancels an Ably activity, the client abandons the request in progress and tries no further host, and the activity fails as cancelled rather than with an Ably error. The activity is cancelled:

- When the workflow cancels it. The activity learns of this only in the response to a heartbeat, so only an activity with a `heartbeatTimeout` stops its request.
- When the attempt's `startToCloseTimeout` or `heartbeatTimeout` passes. The worker tracks these timeouts itself, and cancels the attempt shortly after the Temporal server times it out.

A worker on `@temporalio/worker` older than 1.19.0 tracks only the shorter of the `startToCloseTimeout` and the `heartbeatTimeout`. When the `heartbeatTimeout` is the shorter, the activity's heartbeats keep that timeout from passing, so the worker does not cancel the attempt when its `startToCloseTimeout` passes, and the request continues alongside the next attempt. Use 1.19.0 or later if you set a `heartbeatTimeout`.

The worker does not track the `scheduleToCloseTimeout`. When it passes, the attempt learns of it only in the response to a heartbeat.

A request that the client abandons may still have reached Ably. Once Temporal has timed an attempt out, it starts the next attempt, which can overlap the end of the abandoned one. A retry is deduplicated only as described in [Calls are deduplicated](#calls-are-deduplicated).

When `activityOptions` sets a `heartbeatTimeout`, each Ably activity heartbeats every half of the `heartbeatTimeout` while it waits for Ably. This keeps a request still in progress from timing out for lack of heartbeats, and lets the activity learn that the workflow has cancelled it. Without a `heartbeatTimeout`, the activities do not heartbeat.

### Appends are not deduplicated

A retried `appendMessage` appends its data again, so the message can end up with duplicated content. This happens even when the retry has the same `idempotencyKey` as the first attempt, because Ably appends the data before it detects the duplicate. The plugin therefore sends appends without a key.

A `patchMessage` can append too, so the plugin sends patches without a key as well, and a retried patch is applied again.

### Retried LiveObjects operations

Ably cannot deduplicate a retry of the operations below. When idempotent publishing is enabled and no operation in the call has an `id`, a `channel.object.publish()` call that includes one throws an `ApplicationFailure` of type `AblyError` with code 40003, before any activity runs. To publish it without deduplication, pass `{ idempotentPublishing: false }` as the second argument, which overrides the client's `idempotentPublishing` for that call:

```typescript
await channel.object.publish({ path: 'votes', counterCreate: { count: 0 } }, { idempotentPublishing: false });
```

The operations are then published as they are, without IDs. If the first attempt reached Ably, the retried activity does the following:

| Operation                                       | Retried activity                                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `mapCreate` or `counterCreate` without a `path` | Creates another object, and returns that object's ID. Nothing refers to the object that the first attempt created.   |
| `mapCreate` or `counterCreate` with a `path`    | Fails with a non-retryable Ably error, code 92007, because the path holds the object that the first attempt created. |
| Any operation whose `path` contains a wildcard  | Applies the operation again. For example, a `counterInc` at `scores.*` increments each matching counter twice.       |

Ably cannot deduplicate these operations for the following reasons:

- Ably rejects an ID on a create at a `path`, and on a wildcard `path`, with error 40031. It expands such an operation into several object messages.
- When Ably discards a retried create as a duplicate, it responds with the ID of an object that it did not create.

The other operations in the same call are published without IDs too, because Ably needs every operation in a call to have an ID, or none. Publish create operations and wildcard operations in a call of their own, so that your other operations keep their IDs.

A call in which an operation already has an `id` does not throw, and is sent with the IDs you set. This includes a `mapCreate` or `counterCreate` with an `id` of yours, which has the same problem: when Ably discards a retry of it as a duplicate, it responds with the ID of an object that it did not create. The `objectIds` in the result of the retried call can then name an object that does not exist. To create an object that a retry does not create again, publish a `mapCreateWithObjectId` or `counterCreateWithObjectId` operation instead.

`mapCreateWithObjectId` and `counterCreateWithObjectId` operations get IDs, and a retry of them is deduplicated. Their object ID comes from `channel.object.generateObjectId()`, which the plugin does not support, so call it in an activity of your own.

### Push notifications

Ably does not deduplicate the push admin calls that send a notification or create a broadcast channel. They use your retry policy, so if an attempt reached Ably before it failed, the retry repeats the call:

| Call                    | What a retry does                                                                                                                                                                                                                                                                                             |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `publish()`             | Sends the notification again. Ably responds with success once it has queued the notification for delivery. If queuing times out, Ably responds with a 500 error, which is retried, and the notification may still be sent.                                                                                    |
| `createApnsBroadcast()` | Creates another APNs broadcast channel, and nothing uses the channel that the first attempt created. Ably has no call to list broadcast channels. Apple's channel management API can list and delete them with your app's APNs credentials. Apple allows 10,000 channels per app in each environment.         |
| `liveActivity.start()`  | Sends another push-to-start notification. iOS starts a new Live Activity for each push-to-start notification it receives, so the device shows a second Live Activity and alerts the user again.                                                                                                               |
| `liveActivity.update()` | Sends the update again. A payload with an `alert` alerts again, and a repeated update counts against Apple's budget for priority 10 updates. If the payload has an `aps.timestamp`, the device shows the update with the most recent timestamp, so a retry that arrives late does not replace a newer update. |

Ably's `collapseKey` sets FCM's collapse key, which only replaces a message that has not yet been delivered, and APNs' `thread-id`, which only groups notifications. Neither makes a repeated `publish()` idempotent.

Within an attempt, the worker's Ably client can also send the request again to a fallback host after a timeout, a connection error or a 500 to 504 response, so even a single attempt can repeat a call. If a call fails with a timeout or a retryable error, it may or may not have reached Ably.

Keep `startToCloseTimeout` longer than a request can take, which is about 25 seconds across fallback hosts with the default client options, so that Temporal does not retry an attempt that is still in progress. The default of 30 seconds allows for this. If an attempt does time out, the client abandons its request shortly afterwards, as described in [Cancellation, timeouts and heartbeats](#cancellation-timeouts-and-heartbeats).

`liveActivity.end()` is idempotent. Ably responds with success for a broadcast channel that it has already deleted. If deleting the channel fails, the call fails, and a retry attempts the delete again. A retry can also resend the end notification, which devices ignore.

A device registration is saved by its device ID, and a channel subscription by its channel and device or client, so a retried save or remove has the same effect as one attempt. A retried `removeWhere()` removes everything that matches its filter when the retry runs, including devices or subscriptions added since the first attempt. `deviceRegistrations.removeWhere()` with a `clientId` responds before the devices are removed.

### Turning off idempotent publishing

Set `idempotentPublishing: false` to send every call with the IDs and keys it has, if any:

```typescript
const ably = new TemporalAblyHttpClient({ idempotentPublishing: false });
```

The plugin then adds no IDs or keys of its own, so only a retry of a call that carries IDs or keys you set is deduplicated. Ably still deduplicates such a retry, for example of a message with an `id` or an update with an `idempotencyKey`, within its [deduplication window](#keeping-retries-within-the-deduplication-window). A retried append is applied again either way, as described in [Appends are not deduplicated](#appends-are-not-deduplicated). `channel.object.publish()` takes the same option for a single call, as its second argument. A message, annotation or LiveObjects operation without an ID gets a new one on each attempt. When the worker's Ably client has the `idempotentRestPublishing` client option enabled, which is the default, it assigns the IDs for `channel.publish()`, for each `batchPublish()` spec whose `messages` is an array, and for annotations. It assigns them once for the attempt, so Ably deduplicates a request that it sends again to a fallback host within that attempt. Ably assigns the IDs in the other cases, including for `object.publish()`. A publish without IDs of your own that reached Ably before its activity failed is therefore published again with a different ID, and a retried update or delete without an `idempotencyKey` creates another version of the message.

## Errors

### Errors from Ably

When the worker's Ably client fails with an Ably `ErrorInfo`, the activity fails with a Temporal `ApplicationFailure` of type `AblyError`, whose details hold the fields of the `ErrorInfo`. In workflow code, the call rejects with Temporal's `ActivityFailure`, with that `ApplicationFailure` as its `cause`. A call that runs as a local activity rejects with the `ApplicationFailure` itself.

`getAblyErrorDetails(err)` walks the cause chain and returns the Ably error details, or `undefined` if the error was not caused by an Ably error:

```typescript
import { ActivityFailure, log } from '@temporalio/workflow';
import { getAblyErrorDetails, TemporalAblyHttpClient } from '@ably/pubsub-server/temporal/workflow';

const statusAbly = new TemporalAblyHttpClient({ activityOptions: { retry: { maximumAttempts: 3 } } });

async function publishStatus(channelName: string, status: string): Promise<void> {
  try {
    await statusAbly.channels.get(channelName).publish('agent.status', { status });
  } catch (err) {
    if (!(err instanceof ActivityFailure)) {
      throw err;
    }
    // A failed status update should not fail the workflow.
    const details = getAblyErrorDetails(err);
    log.warn('Status update failed', { code: details?.code, message: details?.message ?? err.message });
  }
}
```

The details have these fields:

| Field         | Description                                                                                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `code`        | The Ably error code, or `null` if the error response did not come from Ably, such as a 502 from a proxy.                                                           |
| `statusCode`  | The HTTP status code, if the error has one.                                                                                                                        |
| `message`     | What went wrong.                                                                                                                                                   |
| `href`        | A link to documentation for the error code, if available.                                                                                                          |
| `remediation` | How to fix the error. The Ably SDK sets it only on errors it raises itself, such as an `authUrl` response without a `Content-Type`, so errors from Ably have none. |
| `detail`      | Additional key-value details about the error, if it has any.                                                                                                       |

If you do not catch the error, the workflow fails with it, and `getAblyErrorDetails` also works on the `WorkflowFailedError` that a Temporal client receives from the workflow handle's `result()`. It is exported from both `@ably/pubsub-server/temporal` and `@ably/pubsub-server/temporal/workflow`. Importing `@ably/pubsub-server/temporal/workflow` requires `@temporalio/workflow` to be installed, and `@ably/pubsub-server/temporal` requires `@temporalio/plugin`, `@temporalio/activity` and `@temporalio/common`.

### Which errors are retried

An Ably error is retried according to your retry policy only when a retry might succeed:

| Error                                                                | Retried |
| -------------------------------------------------------------------- | ------- |
| HTTP status 500 or above                                             | Yes     |
| HTTP status 408 (timeout) or 429 (rate limit)                        | Yes     |
| No HTTP status                                                       | Yes     |
| Code 40170, a failed `authUrl` or `authCallback`                     | Yes     |
| Any other 4xx, such as an invalid request or insufficient capability | No      |

A failed `authUrl` or `authCallback` is retried because its cause is often a timeout or network error reaching your auth endpoint. If the cause is a misconfiguration instead, such as an auth endpoint that responds with the wrong `Content-Type`, the activity keeps failing until you fix it, unless your retry policy limits the attempts.

Errors that are not Ably errors, such as network errors, are passed to Temporal unchanged and retried according to the retry policy, as are activity timeouts. A non-retryable failure is never retried, whatever the retry policy.

To stop Temporal from retrying any Ably error, add the `AblyError` type to the retry policy's `nonRetryableErrorTypes`. `ABLY_ERROR_TYPE` holds the type:

```typescript
import { ABLY_ERROR_TYPE, TemporalAblyHttpClient } from '@ably/pubsub-server/temporal/workflow';

const ably = new TemporalAblyHttpClient({
  activityOptions: { retry: { nonRetryableErrorTypes: [ABLY_ERROR_TYPE] } },
});
```

### Errors raised in workflow code

Some errors are detected in workflow code, before any activity runs:

- **An invalid argument** throws an `ApplicationFailure` of type `AblyError` with code 40003 and status 400. Examples are a first argument to `publish()` that is not an event name, message or array of messages, a `null` message passed to `updateMessage()`, channel options passed to `channels.get()`, a `null` device ID passed to `push.admin.deviceRegistrations.get()`, binary data where it cannot be passed (see [Binary data and results](#binary-data-and-results)), and a `channel.object.publish()` call that Ably cannot deduplicate (see [Retried LiveObjects operations](#retried-liveobjects-operations)). It is thrown as it is, not wrapped in an `ActivityFailure`, and `getAblyErrorDetails` accepts it. If you do not catch it, the workflow fails.
- **Calling `first()` or `current()` on a page without a link to that page** throws an `ApplicationFailure` of type `AblyError` with code 40400 and status 404.
- **Setting both `activityOptions` and `localActivityOptions`** throws a `TypeError` from the `TemporalAblyHttpClient` constructor. This fails the workflow task rather than the workflow, so Temporal retries the task: fix the options and redeploy the worker, and the workflow resumes.
- **Publishing with idempotent publishing enabled on `@temporalio/workflow` earlier than 1.18.0** throws a `TypeError`, which also fails the workflow task. See [Requirements](#requirements).

## Logging

The plugin logs a warning when Temporal retries a call that Ably may apply more than once, which Temporal cannot tell for itself. Temporal already logs when each activity completes and fails, with the error and the duration, so the plugin does not log those again. Apart from [the relay](#what-the-relay-logs), the plugin logs nothing from workflow code.

The plugin logs through the logger of each activity's context, so its lines go to the worker's `Runtime.logger` and are filtered by that logger's level. Temporal adds its usual activity attributes to each line, such as `activityType`, `attempt`, `workflowId` and `workflowRunId`. Every message starts with `Ably: `, and the plugin's own fields are in the line's attributes. The messages and attributes are diagnostic, and may change in any release, so do not parse them.

`clientOptions.logLevel` and `clientOptions.logHandler` do not affect the plugin's lines. They control the Ably client's own log lines, as they do for any other Ably client, and by default the client only logs errors, to the console.

### What the plugin logs

For your Ably calls, the plugin logs two warnings, both at `WARN` and only on an attempt after the first:

| Event                                                                                                                                                                                                          | Attributes                                                                    |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A retry of a call that Ably does not deduplicate, as listed below.                                                                                                                                             | `reason`: `operation is not idempotent` or `no message IDs or idempotencyKey` |
| A retry of a call that Ably deduplicates, more than 2 minutes after the activity was first scheduled. See [Keeping retries within the deduplication window](#keeping-retries-within-the-deduplication-window). | `elapsedMs`                                                                   |

The plugin warns of a retry of these calls, with the reason `operation is not idempotent`:

- `appendMessage()`. See [Appends are not deduplicated](#appends-are-not-deduplicated).
- `patchMessage()`. See [Appends are not deduplicated](#appends-are-not-deduplicated).
- The push admin `publish()`, `createApnsBroadcast()`, `liveActivity.start()` and `liveActivity.update()`. See [Push notifications](#push-notifications).

It also warns of a retry of these calls, with the reason `no message IDs or idempotencyKey`, as happens with [`idempotentPublishing: false`](#turning-off-idempotent-publishing):

- A `publish()` or `batchPublish()` in which a message has no `id`.
- An `annotations.publish()` or `annotations.delete()` whose annotation has no `id`.
- An `object.publish()` in which an operation has no `id`.
- An `updateMessage()` or `deleteMessage()` without an `idempotencyKey`.

The plugin does not warn of a retry of `request()`, because it cannot tell whether Ably deduplicates the request.

The worker cannot see when Ably accepted the first attempt of a call, which is when Ably's deduplication window starts. The plugin measures the window from when the activity was first scheduled instead, so it can warn of a retry that Ably still deduplicates.

The plugin does not log the client options, credentials, message or presence data, extras, client IDs, message IDs, idempotency keys, push recipients or payloads, or the path, params, headers or body of a `request()`. It does not log the message of an Ably error, or channel names. Message IDs and idempotency keys are left out because a publisher that learns one can make Ably discard the workflow's call as a duplicate.

### What the relay logs

A [relay](#relaying-workflow-streams) logs from its activities, from the relay workflow, and from `relay.complete()` in your workflow. Its lines name a route by its position in `routes`, from 0, and never by its channel:

| Event                                                                        | Level   | Logged from    | Attributes                               |
| ---------------------------------------------------------------------------- | ------- | -------------- | ---------------------------------------- |
| A route's adapter rejected an event as unsupported, so the relay skipped it. | `WARN`  | Activity       | `route`, `adapter`, `topic`, `offset`    |
| An adapter threw from `abort()`.                                             | `WARN`  | Activity       | `errorType`                              |
| A route failed, so the relay stopped relaying it.                            | `WARN`  | Relay workflow | `route`, `errorType`                     |
| The relay could not signal your workflow in answer to `relay.complete()`.    | `WARN`  | Relay workflow | `sourceWorkflowId`, `error`              |
| `relay.complete()` timed out.                                                | `WARN`  | Your workflow  | `completeTimeoutMs`                      |
| `relay.complete()` found failed routes.                                      | `WARN`  | Your workflow  | `routes`                                 |
| An activity returned a checkpoint, or found the stream complete or closed.   | `DEBUG` | Activity       | `route`, `fromOffset`, `offset`, `runId` |
| An activity could not wake a read that your workflow was holding for it.     | `DEBUG` | Activity       | `error`                                  |

The relay does not log event data, channel names, or the message of an error from Ably or from an adapter, including the reason an adapter gives for rejecting an event, since that may describe the event. `error` is the message of an error from Temporal. To see why a route failed, read its `error` in the result of `relay.complete()`, or the failure of the relay workflow in Temporal.

### Forwarding the Ably client's logs to Temporal

To send the Ably client's own log lines to Temporal's logger as well, set a `logHandler` in `clientOptions`. The Ably client calls `logHandler` in the async context of the call that logged the line, so inside an activity `asyncLocalStorage.getStore()` from `@temporalio/activity` returns the activity's context, whose logger adds the activity's attributes to the line. Outside an activity, such as when the plugin creates its client, there is no activity context, so pass the logger to use there:

```typescript
// worker.ts
import { asyncLocalStorage } from '@temporalio/activity';
import type { LogLevel, Logger } from '@temporalio/common';
import { DefaultLogger, Runtime } from '@temporalio/worker';
import { AblyHttpPlugin } from '@ably/pubsub-server/temporal';

const logger = new DefaultLogger('INFO');
Runtime.install({ logger });

// The Temporal level of each Ably log level: error, major, minor and micro.
const temporalLevels: Record<number, LogLevel> = { 1: 'ERROR', 2: 'INFO', 3: 'DEBUG', 4: 'TRACE' };

function forwardAblyLogs(fallback: Logger): (msg: string, level: number) => void {
  return (msg, level) => {
    const target = asyncLocalStorage.getStore()?.log ?? fallback;
    target.log(temporalLevels[level] ?? 'DEBUG', msg);
  };
}

const plugin = new AblyHttpPlugin({
  clientOptions: { key: process.env.ABLY_API_KEY, logLevel: 2, logHandler: forwardAblyLogs(logger) },
});
```

`logLevel` still decides which lines the Ably client logs, and `Runtime.logger` then filters them by their Temporal level. Work that the client shares between activities running at the same time, such as a single token request through `authUrl` or `authCallback`, is logged with the attributes of the activity that started it.

> [!WARNING]
> At `logLevel` 4, the Ably client logs its client options, including your API key, and the body of every request, including message and presence data. Use it only while debugging, and not where the logs are stored or shared.

## Binary data and results

Temporal serialises activity arguments and results as JSON, so binary data crosses the activity boundary as Ably's JSON protocol carries it, as a base64 string. Pass binary data in workflow code as a `Uint8Array`, an `ArrayBuffer` or another typed array, in these places:

- The `data` of a message, for `publish()`, `batchPublish()`, `updateMessage()`, `deleteMessage()` and `appendMessage()`, and the `data` of an annotation. The workflow encodes it as base64 and appends `base64` to the message's `encoding`, so the activity's input in the Temporal UI shows, for example, `{ "data": "iVBORw==", "encoding": "base64" }`. The worker sends it to Ably as it is, and Ably decodes it, so a client reading the message gets the original bytes.
- The `bytes` of a LiveObjects value, in a `mapSet` or a `mapCreate` entry. The activity's input shows it as a base64 string.

```typescript
await channel.publish('thumbnail', new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
```

Binary data anywhere else, such as nested inside an object in a message's `data`, in the operations of a `patchMessage()`, in a `request()` body or in a push notification payload, throws an `ApplicationFailure` of type `AblyError` with code 40003 that names where the binary value is. Encode it as a base64 string yourself.

Results that contain messages carry binary `data` the same way, as base64 with `base64` appended to the `encoding`, and the workflow decodes it back. Binary `data` in the results of `history()`, `getMessage()`, `getMessageVersions()`, `presence.get()`, `presence.history()`, `annotations.get()` and `batchPresence()` is returned as a `Uint8Array`. Other binary values in results are returned as base64 strings:

- A full-format `object.get()` result, with `compact: false`, returns `bytes` as a `Uint8Array`. A compact result returns them as base64 strings, as Ably does over its JSON protocol.
- `request()` returns binary values in the response, which Ably only sends when the worker's client uses the MessagePack protocol, as base64 strings.

Results are plain data. For example, the `error` of a failed `batchPublish()` result is a plain object with the fields of an `ErrorInfo`.

Every argument and result is recorded in the workflow's event history, like those of any other activity. Temporal also limits the size of each argument and result, to 2 MB by default. A page of 100 large messages can exceed that, so set a `limit` on `history()` and `presence.get()` when messages may be large.

## Pagination

Paginated methods, such as `history()`, `presence.get()` and `getMessageVersions()`, resolve with a `TemporalAblyPaginatedResult`. It has the same `items`, `hasNext()`, `isLast()`, `next()`, `first()` and `current()` as the Ably `PaginatedResult`. `hasNext()` and `isLast()` run no activity. `next()`, `first()` and `current()` each run the query's activity again, for the related page:

```typescript
import type { InboundMessage } from '@ably/pubsub-server';
import type { TemporalAblyPaginatedResult } from '@ably/pubsub-server/temporal/workflow';

let page: TemporalAblyPaginatedResult<InboundMessage> | null = await channel.history({ limit: 100 });
while (page) {
  for (const message of page.items) {
    // ...
  }
  page = await page.next(); // Resolves with null after the last page.
}
```

`request()` resolves with a `TemporalAblyHttpPaginatedResponse`, which adds `statusCode`, `success`, `errorCode`, `errorMessage`, `errorDetail` and `headers`. Its related pages are fetched with a `GET` request to the same path, with the same API version and headers.

## Registering the activities without the plugin

If you register activities on your worker yourself, `createActivities(client)` returns the Ably activities, keyed by their names in `ActivityNames`. Add them to your worker's `activities`:

```typescript
import { createHttpClient } from '@ably/pubsub-server';
import { Worker } from '@temporalio/worker';
import { createActivities } from '@ably/pubsub-server/temporal';
import * as activities from './activities';

const ablyActivitiesClient = createHttpClient({ key: process.env.ABLY_API_KEY });

const worker = await Worker.create({
  // ...
  activities: { ...activities, ...createActivities(ablyActivitiesClient) },
});
```

Do not also add `AblyHttpPlugin` to the worker, because `Worker.create` then throws a `TypeError`. Create the client for the Ably activities alone, and do not use it anywhere else, as for the plugin's client. The activities heartbeat as the plugin's do, but a client you create does not abandon its request when Temporal cancels the activity, as described in [Cancellation, timeouts and heartbeats](#cancellation-timeouts-and-heartbeats), so one call can keep trying fallback hosts after Temporal has cancelled the activity or timed its attempt out. The activities release each channel from the client once no activity is using it, so a channel that other code got from the client could be released while that code still uses it, and the channel options that other code sets, such as a `cipher`, would apply to the activities' requests.

Workflow code still calls the activities through `TemporalAblyHttpClient`, which encodes their arguments and results. Their input and result formats are internal to the plugin, so do not call them directly with `proxyActivities`. Use `ActivityNames` to recognise the Ably activities elsewhere, for example in the workflow history or in an interceptor.

## Relaying Workflow Streams

A [Workflow Stream](https://github.com/temporalio/sdk-typescript/tree/main/contrib/workflow-streams) is an append-only log of events that a workflow publishes to, from `@temporalio/workflow-streams`. The relay reads a workflow's stream and publishes its events to Ably channels, so that clients can subscribe to what an agent workflow streams, token by token, without the workflow making an Ably call per event.

The relay runs as a child workflow, `ablyRelayWorkflow`, of the workflow that owns the stream. For each route, it runs an activity on your worker that reads the route's topics from the stream and publishes each event to the route's channel. Each activity checkpoints its progress, so a failed activity, or a Continue-As-New of either workflow, resumes from the last checkpoint.

### Relay requirements

- **`@temporalio/*` 1.27.0 or later**, and `@temporalio/workflow-streams`, whose first release is 1.27.0. Install it at exactly the version of your other Temporal packages, for example:

  ```sh
  npm install @temporalio/workflow-streams@1.27.0
  ```

  It depends on exact versions of the other `@temporalio/*` packages, so a different version installs a second copy of them, which Temporal's workflow bundle does not accept.

  The HTTP plugin does not need it. The relay activity loads it only when it runs.

- A realtime channel pool, from `createRealtimeChannelPool` in `@ably/pubsub-server`, on each worker that runs relay activities.

### Relay worker setup

Add an `AblyRelayPlugin` to the worker, with an open channel pool and the adapters that your routes use. Register `ablyRelayWorkflow` with your workflows by re-exporting it from your workflows module:

```typescript
// worker.ts
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { createRealtimeChannelPool } from '@ably/pubsub-server';
import { AblyRelayPlugin, publishPerEvent } from '@ably/pubsub-server/temporal';

const pool = createRealtimeChannelPool({ key: process.env.ABLY_API_KEY });
await pool.open();

const worker = await Worker.create({
  connection: await NativeConnection.connect({ address: 'localhost:7233' }),
  taskQueue: 'agents',
  workflowsPath: fileURLToPath(new URL('./workflows.ts', import.meta.url)),
  plugins: [new AblyRelayPlugin({ pool, adapters: { events: publishPerEvent() } })],
});

await worker.run();
await pool.close();
```

```typescript
// workflows.ts
export { ablyRelayWorkflow } from '@ably/pubsub-server/temporal/workflow';
```

The plugin borrows the pool: open it before the worker runs, and close it once the worker has shut down. Register the same adapter names on every worker that polls the task queue. The relay activity is registered under a name that starts with `ably.`, as the HTTP plugin's activities are.

### Starting the relay

In the workflow that owns the stream, call `startAblyRelay` with the stream and the routes. Call `relay.complete()` in a `finally` block, so that the workflow waits for the relay before it returns or fails:

```typescript
// workflows.ts
import { WorkflowStream, type WorkflowStreamState } from '@temporalio/workflow-streams/workflow';
import { startAblyRelay } from '@ably/pubsub-server/temporal/workflow';

export { ablyRelayWorkflow } from '@ably/pubsub-server/temporal/workflow';

interface AgentInput {
  chatId: string;
  /** The stream's state, passed on by Continue-As-New. */
  streamState?: WorkflowStreamState;
}

export async function agentWorkflow(input: AgentInput): Promise<void> {
  const stream = new WorkflowStream(input.streamState);
  const relay = await startAblyRelay(stream, {
    routes: [{ topics: ['agent'], adapter: 'events', channel: `chat:${input.chatId}` }],
  });

  try {
    stream.topic('agent').publish({ type: 'text', text: 'Hello' });
    // ... publish the rest of the response. To continue as new, pass the stream's state on:
    // await stream.continueAsNew<typeof agentWorkflow>((streamState) => [{ ...input, streamState }]);
  } finally {
    const { status } = await relay.complete();
    if (status !== 'succeeded') {
      // For example, tell the user that part of the response may be missing.
    }
  }
}
```

A route has these fields:

| Field     | Description                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------- |
| `topics`  | The stream topics whose events the route relays. Events on other topics are not published.              |
| `adapter` | The name of the adapter that turns the events into Ably messages, as registered with `AblyRelayPlugin`. |
| `channel` | The Ably channel to publish to.                                                                         |

The topic `__ably` is reserved for the relay. Do not publish to it, and do not route it.

On the workflow's first run, `startAblyRelay` starts `ablyRelayWorkflow` as a child workflow with the ID `<workflowId>:ably:<firstExecutionRunId>`, which outlives the workflow that started it. After a Continue-As-New or a retry, the relay is still running and follows the stream into the new run, so call `startAblyRelay` again only to get the handle for `complete()`. Continue as new with `stream.continueAsNew()`, and construct the new run's stream from the state it passes on, as in the example. A new run whose stream starts empty restarts its offsets at 0, so the relay, which reads on from its own offset, skips that run's events until the log passes that offset. The routes and options passed on a later run are checked but otherwise ignored.

`startAblyRelay` fails the workflow with an `ApplicationFailure` of type `AblyError`, code 40003, if a route or an option is invalid.

### Relay options

| Option              | Default | Description                                                                                                                                                                                                                                                                                                                             |
| ------------------- | ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `routes`            |         | Required. The routes to relay.                                                                                                                                                                                                                                                                                                          |
| `checkpointBudget`  | 100     | The number of route events an activity relays before it returns a checkpoint to the relay workflow.                                                                                                                                                                                                                                     |
| `idleCheckpointMs`  | 30000   | How long a route must be quiet, after an event, before its activity returns a checkpoint to the relay workflow.                                                                                                                                                                                                                         |
| `completeTimeoutMs` | 60000   | How long `relay.complete()` waits for the relay to confirm that it has relayed every event.                                                                                                                                                                                                                                             |
| `activityOptions`   |         | Options for the relay activities, applied over the defaults: a `startToCloseTimeout` of 1 hour, a `heartbeatTimeout` of 30 seconds, and a `retry` policy of 30 attempts, from 1 second to at most 10 seconds apart. The fields of `retry` are applied over the default policy one by one. Set `taskQueue` to run them on other workers. |

Each checkpoint is an activity result, so it is recorded in the relay workflow's history, and a retry carries on from the last one. The `startToCloseTimeout` is long because an activity on a route that publishes nothing returns only shortly before that deadline. Keep a `heartbeatTimeout`, so that Temporal notices a lost worker quickly.

### Completion

`relay.complete()` waits until the relay has relayed every event that the workflow has published so far. It publishes an event to the stream's `__ably` topic, then waits until every route has either relayed that event or failed. Each route closes its adapter when it reaches the event, which ends whatever the route was streaming.

`complete()` does not end the relay. The relay follows the workflow until it closes, so:

- Call it in a `finally` block. A run's stream can't be read once the run has closed, so a workflow that fails without calling `complete()` can lose the events that the relay had not read yet.
- It is safe in a run that fails and is retried. The relay goes on to relay the retry.
- Call it once in each run of the workflow, after the last event the run publishes. A second call in the same run fails the workflow with an `AblyError`. Nothing waits for an event published after `complete()`, so the relay may not have read that event when the run closes.
- A Continue-As-New also leaves through a `finally` block. Calling `complete()` then is safe, but it waits for the relay and closes each route's adapter before the workflow continues. To carry a route's adapter across the Continue-As-New instead, skip the call when the error is a `ContinueAsNew` from `@temporalio/workflow`.

If the workflow is cancelled, a wait in a `finally` block throws at once, as any wait in a cancelled workflow does. To wait for the relay then too, call it as `CancellationScope.nonCancellable(() => relay.complete())`.

Apart from a second call and a cancellation, `complete()` does not throw. It resolves with an `AblyRelayCompletion`, whose `status` is one of:

| `status`    | Meaning                                                                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `succeeded` | Every route relayed every event published before `complete()`. Events that a route's adapter skipped as unsupported are counted in that route's `skipped`.                              |
| `failed`    | At least one route failed and stopped relaying. Each failed route in `routes` has an `error`. The other routes relayed every event. See [When a route fails](#when-a-route-fails).      |
| `timed-out` | The relay did not report within `completeTimeoutMs`, which also logs a warning. The relay carries on, but once the workflow returns, the relay can't read any event it hadn't read yet. |

`routes` lists each route's `channel`, `topics`, `status` (`completed` or `failed`), `skipped`, and `error` when it failed.

The relay finishes once the workflow has closed and no run follows it. If the workflow fails or returns without calling `complete()`, or is terminated or times out, the relay relays only what it had read before the run closed. Any later events of that run are lost.

The relay addresses the source workflow by its run IDs, never as the latest run with its workflow ID. It reads one run at a time, and when that run continues as new, it carries on in the run that the closed run's history names. So another workflow can reuse the workflow ID as soon as the source has closed: it starts a relay of its own, under its own first run ID, and neither relay reads the other's stream. If the relay is stopped for longer than the namespace's retention period, the history of a run it has not finished reading may be gone, and the relay then ends as if the source had closed.

If the workflow has a retry policy and fails, the relay follows the retry too. A retry starts the workflow again with an empty stream, so the relay closes its adapters, which ends whatever the failed attempt left open, and relays the retry's stream from its start. Subscribers see the failed attempt's output, then the retry's. If the failed attempt did not call `complete()`, the events it published after the relay last read it may be lost, because a run's stream can't be read once it has closed.

A workflow with a cron schedule can't use the relay, because the relay does not follow a cron schedule's runs. `startAblyRelay` fails such a workflow with an `AblyError` (40003). Start the workflow from a [Temporal Schedule](https://docs.temporal.io/schedule) instead: a Schedule starts each run as a workflow of its own, with a relay of its own.

### Delivery

The relay publishes each route's events in stream order, at least once. If a relay activity fails with a retryable error, Temporal retries it from the route's last checkpoint, and the events since that checkpoint are published again. A transient Ably error, such as a lost connection or a 5xx response, is retryable, as described in [Which errors are retried](#which-errors-are-retried). So is any error that is not an Ably error and not a non-retryable `ApplicationFailure`.

A non-retryable error fails the route it happened on, as described in [When a route fails](#when-a-route-fails). Publishes that the failed attempt had already sent may arrive after the retry's first ones, so order is kept within an attempt but not across attempts. See [Adapters](#adapters) for how the relay stops a failed attempt's adapter.

Do not call `truncate()` on a stream that is being relayed. Each route reads the stream from its last checkpoint, and `truncate()` discards events before an offset, so the relay can no longer read them. What that does depends on how far each route has got:

- Truncating events that every route has relayed and checkpointed is harmless.
- Events that a route has not read yet are never published to its channel. Nothing reports an error: the route carries on from the oldest event that remains.
- Events that a route has read but not yet checkpointed can't be replayed if its activity then fails. Any that the failed attempt hadn't published are lost, and a response that a streaming adapter was appending to is left with a gap.

The source workflow can't see how far each route has got, so it can't tell which offsets are safe to truncate.

When an activity stops in the middle of a read, for example at an idle checkpoint, it publishes an event to `__ably` to release the read that the source workflow is holding for it. Relays ignore these events. So each quiet spell on a route adds one event to the source's stream, and one signal to its history.

### When a route fails

A route fails when its activity fails and Temporal doesn't retry it: the error is non-retryable, such as an Ably error for a missing capability or an unknown adapter name, or the activity has used up the attempts that `activityOptions.retry` allows. By default that is 30 attempts in a row, which takes about 4 and a half minutes. The count starts again each time the route records a checkpoint. Then:

- That route stops relaying. Events after the failure are not published to its channel, and a response that its adapter was streaming is left open.
- The other routes carry on as usual.
- Once every other route has relayed the event of a `relay.complete()` call, the relay reports each route's outcome to the workflow, and that call resolves with `status: 'failed'`, without waiting for `completeTimeoutMs`.
- If every route has failed, the relay reports and ends straight away, and `complete()` resolves as soon as the workflow calls it. If the workflow is then retried, no relay is left to answer the retry, so the retry's `complete()` resolves as `timed-out` after `completeTimeoutMs`.
- Once the workflow has closed, or every route has failed, the relay workflow ends as failed, with an error of type `AblyRelayRouteFailed` that names the failed routes, so it shows in the Temporal UI.

The default suits a relay that carries live output, such as a model's response while it is generated, which is of little use once it is minutes late. To keep a route retrying through a longer outage, set `activityOptions.retry.maximumAttempts` higher, or to `0` for no limit. With no limit, a route that never recovers keeps its activity running, which holds up the relay workflow's own Continue-As-New while its other routes add to its history.

To recover, fix the cause, for example by deploying a worker whose adapter can write the event, or by granting the missing capability. Then [reset](https://docs.temporal.io/workflow-execution/event#reset) the relay workflow to before the failed activity was scheduled. It resumes from the checkpoint recorded before that point, so the events since are published again. A reset can only recover events while the workflow that owns the stream is still running, because once it has closed, its stream can't be read.

### Adapters

An adapter turns a route's events into Ably messages. `publishPerEvent()` publishes each event as one message, named after its topic, with the event as its data. To shape messages differently, for example to stream a model's response into one message with appends, register your own `RelayAdapterFactory`:

```typescript
import type { RelayAdapterFactory } from '@ably/pubsub-server/temporal';

const myAdapter: RelayAdapterFactory = (channel, handoff) => {
  // `handoff` is what flush() or close() last resolved with, or null when the route starts.
  return {
    write(event) {
      // Called for each event, in stream order. Start publishing, but return at once.
    },
    async flush() {
      // Resolve once everything written is on the channel.
      return { handoff: null };
    },
    async close() {
      // As flush(). Called once the route has finished.
      return { handoff: null };
    },
    abort() {
      // Optional. Called when the activity attempt fails or is cancelled. Stop at once, without waiting.
    },
  };
};
```

The relay creates an adapter for each activity attempt, and passes it the handoff from the route's last checkpoint. Use the handoff to carry on across checkpoints, for example to keep appending to a message that a previous attempt started. The relay stores the handoff in the workflow history, so keep it small: a JSON value such as message serials, never event content. If the channel refuses a publish, stop, and throw the channel's error from the next call. The relay then fails the activity, and Temporal retries it from the last checkpoint if the error is retryable, as described in [Delivery](#delivery). For an event that the adapter can never write, such as an event type it doesn't know from a producer newer than the adapter, throw `unsupportedRelayEvent(reason)` from `write()`. The relay recognises the error by its `type`, `'AblyRelayUnsupportedEvent'` (exported as `RELAY_UNSUPPORTED_EVENT_TYPE`), not by its class, so an adapter without a Temporal dependency can throw its own error, such as an `Ably.ErrorInfo`, with `type` set to that string and the reason as its `message`. The relay skips that event, logs a warning with its route, topic and offset, counts it in the route's `skipped`, and carries on. Use it only for a problem with that one event. Any other error from `write()` fails the activity: a retryable one is retried without a limit on attempts, and the retry meets the same event again, and a non-retryable one fails the route.

When an activity attempt fails or is cancelled, the relay calls the adapter's `abort()`, if it has one, instead of `flush()` or `close()`. The retry creates a new adapter from the last checkpoint, and carries on any stream the old one was writing. So `abort()` stops the adapter at once: it ends and marks no stream, and waits for nothing. Implement it if your adapter can write to the channel later than `write()` returns, for example from a queue or by repairing a failed write. Those later writes could otherwise overwrite what the retry writes. `abort()` must not throw: the relay logs an error from it and fails the activity with the attempt's own error.

### Upgrading

`startAblyRelay()` and `relay.complete()` run inside your workflow, and the relay is a workflow too. So upgrading `@ably/pubsub-server` changes workflow code, and Temporal replays each running workflow's history on the new code when a worker of the new release picks it up. This package keeps that replay working:

- A release that changes the commands that `startAblyRelay()`, `relay.complete()` or the relay workflow make guards the change with `patched()`, so workflows started on an earlier release still replay.
- Its tests replay histories recorded by earlier releases, so a change that would break them fails before release.
- Checkpoints, handoffs and the relay's other stored state change only in ways that both releases can read, so a rolling deploy can run a relay's activities on workers of either release.

As with any patched workflow code, rolling workers back to an earlier release can fail workflows that a later release started.

Changes to your own workflow code follow Temporal's usual rules:

- A relay keeps the routes and options it started with, across its own Continue-As-New too. Changing them in your code affects only workflows that start afterwards.
- Adding `startAblyRelay()` to a workflow type with running executions, or removing it, changes the commands those executions make. Guard the change with [`patched()`](https://docs.temporal.io/develop/typescript/workflows/versioning#patching), as for any new child workflow, and call `relay.complete()` only when there is a relay:

  ```typescript
  const relay = patched('ably-relay') ? await startAblyRelay(stream, options) : undefined;
  // ...
  await relay?.complete();
  ```

  Only a chain's first run starts the relay. A workflow that started before the change and then continues as new onto the new code has no relay, and its `relay.complete()` resolves as `timed-out` after `completeTimeoutMs`.

- Your adapter's handoff is stored in the relay's history, and an adapter of the new release can be created from a handoff that the old release wrote. Keep each release of an adapter able to read the handoffs of the one before.

## Exports

| Entry point                             | Exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ably/pubsub-server/temporal`          | `AblyHttpPlugin`, `AblyHttpPluginOptions`, `createActivities`, `ActivityNames`, `ActivityName`, `AblyActivities`, `ABLY_ERROR_TYPE`, `getAblyErrorDetails`, `AblyErrorDetails`, `AblyRelayPlugin`, `AblyRelayPluginOptions`, `publishPerEvent`, `unsupportedRelayEvent`, `RELAY_UNSUPPORTED_EVENT_TYPE`, `RelayAdapter`, `RelayAdapterFactory`, `RelayAdapterResult`, `RelayEvent`, `RelayRoute`, `JsonValue`                                                                                                                                                                                                                                                                                                               |
| `@ably/pubsub-server/temporal/workflow` | `TemporalAblyHttpClient`, `TemporalAblyHttpClientOptions`, `TemporalAblyHttpChannels`, `TemporalAblyHttpChannel`, `TemporalAblyHttpPresence`, `TemporalAblyHttpAnnotations`, `TemporalAblyHttpObject`, `TemporalAblyHttpObjectPublishOptions`, `TemporalAblyHttpPush`, `TemporalAblyHttpPushAdmin`, `TemporalAblyHttpPushDeviceRegistrations`, `TemporalAblyHttpPushChannelSubscriptions`, `TemporalAblyHttpPushLiveActivity`, `TemporalAblyPaginatedResult`, `TemporalAblyHttpPaginatedResponse`, `ABLY_ERROR_TYPE`, `getAblyErrorDetails`, `AblyErrorDetails`, `startAblyRelay`, `AblyRelay`, `AblyRelayOptions`, `AblyRelayCompletion`, `RelayRouteOutcome`, `ablyRelayWorkflow`, `RelayRoute`, `RelayCheckpointOptions` |
