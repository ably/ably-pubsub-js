![Ably Pub/Sub JavaScript Header](https://raw.githubusercontent.com/ably/ably-pubsub-js/main/images/JavaScriptSDK-github.png)

[![npm: @ably/pubsub-server](https://img.shields.io/npm/v/@ably/pubsub-server?label=%40ably%2Fpubsub-server)](https://www.npmjs.com/package/@ably/pubsub-server)
[![npm: @ably/pubsub-device](https://img.shields.io/npm/v/@ably/pubsub-device?label=%40ably%2Fpubsub-device)](https://www.npmjs.com/package/@ably/pubsub-device)
[![License](https://badgen.net/github/license/ably/ably-pubsub-js)](https://github.com/ably/ably-pubsub-js/blob/main/LICENSE)

# Ably Pub/Sub JavaScript SDK

The JavaScript and TypeScript SDK for [Ably Pub/Sub](https://ably.com/docs/basics): publish and
subscribe to channels, and use message history, presence, push notifications and LiveObjects, from
servers and from applications on end-user devices.

## Overview

The SDK is published as two npm packages, one for each side of the connection. You choose the
package by where your code runs, and create your client with that package's factory functions.

| Package                                                                    | Use it for                                                                                      | Entry point                                |
| -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------ |
| [`@ably/pubsub-server`](https://www.npmjs.com/package/@ably/pubsub-server) | Node.js servers, containers, serverless functions and other infrastructure you operate          | `createRealtimeClient`, `createHttpClient` |
| [`@ably/pubsub-device`](https://www.npmjs.com/package/@ably/pubsub-device) | Applications on end-user devices: browsers, React Native, Electron, and mobile and desktop apps | `createClient`                             |

## Requirements

Node.js 22 or later, or a browser, Web Worker or other JavaScript runtime that supports ES2020 (React
16.8 or later for the React hooks).

## Installation

Install the package for the side your code runs on. A project with a frontend and a backend installs
one in each. Both packages offer the same API and include TypeScript type definitions.

Choose by who owns the runtime. Device traffic counts toward your account's monthly active users
and the per-client-ID concurrency limit; server traffic is exempt from both. Declaring the server
side from a device claims an exemption it is not entitled to.

### Server

```sh
npm install @ably/pubsub-server
```

### Device

```sh
npm install @ably/pubsub-device
```

### CDN

To load the device package in a web page without a bundler, use the CDN bundle. The `-3` URL
always serves the latest 3.x release. The bundle exposes the global `AblyPubSub`:

```html
<script src="https://cdn.ably.com/lib/ably.min-3.js"></script>
<script>
  const client = AblyPubSub.createClient({ authUrl: '/ably-auth', clientId: 'me' });
</script>
```

The CDN bundle is the `@ably/pubsub-device` build, so its clients declare the device side.

## Quick start

### Server

Use an API key on a server. The samples read it from the `ABLY_API_KEY` environment variable; set it
to an API key from your [Ably dashboard](https://ably.com/accounts/any/apps/any/app_keys). The
samples are ES modules that use top-level `await`. The following code connects, subscribes to a
channel, publishes a message to it and logs the message when it arrives.

```javascript
import { createRealtimeClient } from '@ably/pubsub-server';

const ablyApiKey = process.env.ABLY_API_KEY;
const client = createRealtimeClient({ key: ablyApiKey });

// subscribe() attaches the channel and resolves once it is attached.
const channel = client.channels.get('test-channel');
await channel.subscribe((message) => {
  console.log(`Received: ${message.data}`);
});
await channel.publish('test-event', 'hello world');
```

To publish over HTTP without a realtime connection, create an HTTP client instead:

```javascript
import { createHttpClient } from '@ably/pubsub-server';

const ablyApiKey = process.env.ABLY_API_KEY;
const client = createHttpClient({ key: ablyApiKey });
await client.channels.get('test-channel').publish('test-event', 'hello world');
```

> [!IMPORTANT]
> Server clients must authenticate with an API key. To use a token instead, see [Server clients and token authentication](https://ably.com/docs/auth/token#server-token-auth).

The following [Express](https://expressjs.com/) endpoint issues token requests. Devices set
`authUrl` to its URL, for example `https://your-server.example.com/ably-auth`:

```javascript
import express from 'express';
import { createHttpClient } from '@ably/pubsub-server';

const ablyApiKey = process.env.ABLY_API_KEY;
const client = createHttpClient({ key: ablyApiKey });
const app = express();

app.get('/ably-auth', async (req, res, next) => {
  try {
    // Authenticate the caller first. Grant only the operations this user needs.
    const userId = 'me'; // the signed-in user's ID, from your session
    const tokenRequest = await client.auth.createTokenRequest({
      clientId: userId,
      // Without a capability, the token gets all of the API key's capabilities.
      capability: { 'test-channel': ['publish', 'subscribe', 'history'] },
    });
    res.json(tokenRequest);
  } catch (err) {
    next(err);
  }
});

app.listen(8080);
```

See [token authentication](https://ably.com/docs/auth/token) for how devices use it.

### Device

Authenticate a device with tokens issued by your own server, such as the endpoint above, through
`authUrl` or `authCallback`. Never embed an API key in an application that runs on an end-user
device. In a browser served by the same server, `authUrl` can be a path such as `/ably-auth`. Set
`clientId`: on an account billed by monthly active users, a device connection without one is
rejected.

```javascript
import { createClient } from '@ably/pubsub-device';

const client = createClient({
  authUrl: 'https://your-server.example.com/ably-auth',
  clientId: 'me',
});

// The client connects automatically. subscribe() attaches the channel.
const channel = client.channels.get('test-channel');
await channel.subscribe((message) => {
  console.log(`Received: ${message.data}`);
});
await channel.publish('test-event', 'hello world');
```

To get tokens from your own code instead of a URL, set `authCallback`. It calls back with a token
string, a `TokenRequest`, a `TokenDetails` or an Ably JWT.

The device package has no HTTP client. The realtime client covers what a device needs from Ably's
REST API, including `channel.history()`, `request()`, `stats()` and `time()`.

## Migrating from 2.x

Version 3.0 replaces the `ably` package with a server package and a device package, and creates
clients with factory functions.

|                 | 2.x                            | 3.x                                                                                                                                    |
| --------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Package         | `ably`                         | `@ably/pubsub-server` or `@ably/pubsub-device`                                                                                         |
| Import          | `import * as Ably from 'ably'` | `import { createRealtimeClient, createHttpClient } from '@ably/pubsub-server'` or `import { createClient } from '@ably/pubsub-device'` |
| Realtime client | `new Ably.Realtime(options)`   | `createRealtimeClient(options)` (server) or `createClient(options)` (device)                                                           |
| HTTP client     | `new Ably.Rest(options)`       | `createHttpClient(options)` (server only)                                                                                              |
| CDN bundle      | `ably.min-2.js`, global `Ably` | `ably.min-3.js`, global `AblyPubSub`                                                                                                   |

See the [migration guide](https://github.com/ably/ably-pubsub-js/blob/main/docs/migration-guides/v3/lib.md)
for all other changes.

## Common configuration

Every factory except the modular one takes a `ClientOptions` object, an API key or a token string.

### Endpoint

`endpoint` selects the Ably host for HTTP requests and the realtime connection. It replaces the 2.x
`environment`, `restHost` and `realtimeHost` options, which 3.x silently ignores.

```javascript
const ablyApiKey = process.env.ABLY_API_KEY;
const client = createRealtimeClient({ key: ablyApiKey, endpoint: 'nonprod:sandbox' });
```

- Never put a port in `endpoint`: `localhost:8080` is not a hostname and does not resolve.
- Set the port with `tlsPort`, or with `port` when TLS is off (`tls: false`).

See [Replace `environment`, `restHost` and `realtimeHost` with `endpoint`](https://github.com/ably/ably-pubsub-js/blob/main/docs/migration-guides/v3/lib.md#endpoint)
for how the old options map to `endpoint`.

### Logging

Set `logLevel` to 0 (no logs), 1 (errors, the default), 2 (also connection and channel state
changes), 3 (high-level debug output) or 4 (full debug output). Log lines go to the console
unless you set a `logHandler`:

```javascript
const ablyApiKey = process.env.ABLY_API_KEY;
const client = createRealtimeClient({
  key: ablyApiKey,
  logLevel: 4,
  logHandler: (msg, level) => console.error(`[${level}] ${msg}`),
});
```

On the web and React Native, `@ably/pubsub-device`, its modular variant and the CDN bundle strip
most logs below error level, so a higher `logLevel` shows only part of what the client does. For
every log, import `createClient` from `@ably/pubsub-device/debug`, or load `ably.debug.min-3.js`
from the CDN in place of `ably.min-3.js`. On Node.js, and in `@ably/pubsub-server`, every log is
kept.

## Modular variant

`@ably/pubsub-device/modular` creates a tree-shakable client that includes only the plugins you
pass, so your bundler can drop the rest. It is ESM only, and its `createClient` takes an options
object only:

```javascript
import { createClient, WebSocketTransport, FetchRequest, RealtimePresence } from '@ably/pubsub-device/modular';

const client = createClient({
  authUrl: '/ably-auth',
  clientId: 'me',
  plugins: { WebSocketTransport, FetchRequest, RealtimePresence },
});
```

- Pass at least one HTTP request plugin (`FetchRequest` or `XHRRequest`) and one realtime
  transport (`WebSocketTransport` or `XHRPolling`).
- Other plugins, such as `Http`, `RealtimePresence`, `MsgPack` and `MessageStream`, add features.
  A feature whose plugin you did not pass fails at runtime when used.
- The client is the same `PubSubClient` as the default variant, so you can develop with the
  default variant and switch when you optimize your bundle size.
- It logs only errors and a few network events. For more logging, use `@ably/pubsub-device/debug`.

See the [modular variant reference](https://sdk.ably.com/builds/ably/ably-pubsub-js/main/typedoc/modules/modular.html).

## React hooks

`@ably/pubsub-device/react` provides the `PubSubClientProvider` and `ChannelProvider` components
and hooks such as `useChannel` and `usePresence`. They need React 16.8 or later; `useObject`, from
`@ably/pubsub-device/liveobjects/react`, needs React 18 or later. See the
[React hooks documentation](https://github.com/ably/ably-pubsub-js/blob/main/docs/react.md).

## Live Objects

[Ably LiveObjects](https://ably.com/docs/liveobjects) ships as a plugin in both packages:
`@ably/pubsub-server/liveobjects` and `@ably/pubsub-device/liveobjects`. Pass it in `plugins`, and
attach the channel with the `object_subscribe` and `object_publish` modes to use objects on it. The
token's capability must include `object-subscribe` and `object-publish` for the channel:

```javascript
import { createClient } from '@ably/pubsub-device';
import { LiveObjects } from '@ably/pubsub-device/liveobjects';

const client = createClient({
  authUrl: 'https://your-server.example.com/ably-auth',
  clientId: 'me',
  plugins: { LiveObjects },
});

const channel = client.channels.get('test-channel', { modes: ['object_subscribe', 'object_publish'] });
const root = await channel.object.get();
```

See the [LiveObjects quickstart](https://ably.com/docs/liveobjects/quickstart).

## Temporal

`@ably/pubsub-server` includes a [Temporal](https://temporal.io/) plugin for calling the Ably REST
API from workflow code, for example to publish status updates and final replies from an agent
workflow. Each call runs as a Temporal activity on your worker, so workflow code stays
deterministic and Temporal retries failed calls. Published messages get deterministic IDs, so Ably
deduplicates a retried publish.

Register the plugin on your worker:

```typescript
import { Worker } from '@temporalio/worker';
import { AblyHttpPlugin } from '@ably/pubsub-server/temporal';

const ablyApiKey = process.env.ABLY_API_KEY;
const worker = await Worker.create({
  // ...
  plugins: [new AblyHttpPlugin({ clientOptions: { key: ablyApiKey } })],
});
```

Then use `TemporalAblyHttpClient` in your workflow code:

```typescript
import { workflowInfo } from '@temporalio/workflow';
import { TemporalAblyHttpClient } from '@ably/pubsub-server/temporal/workflow';

const ably = new TemporalAblyHttpClient();

export async function agentWorkflow(): Promise<void> {
  const channel = ably.channels.get(`chat:${workflowInfo().workflowId}`);
  await channel.publish('agent.status', { status: 'thinking' });
}
```

The plugin needs `@temporalio/*` 1.18.0 or later. It can also relay a workflow's
[Workflow Stream](https://github.com/ably/ably-pubsub-js/blob/main/docs/temporal.md#relaying-workflow-streams)
to Ably channels, which needs 1.27.0 or later. See the
[Temporal plugin documentation](https://github.com/ably/ably-pubsub-js/blob/main/docs/temporal.md)
for setup, the supported API, retries and error handling.

## Platform notes

### Chrome extensions

Chrome extensions using manifest v3 have no background pages, so run the SDK in a service worker.
Before Chrome 116, an active WebSocket did not reset the service worker's 30-second idle timer, so
the client was closed early. From Chrome 116, the service worker stays active while the client is
connected. Add this to your `manifest.json`:

```json
{
  "minimum_chrome_version": "116"
}
```

Manifest v2 background scripts work without changes.

### "Connection limit exceeded" during development

A "connection limit exceeded" error, with rising connection counts in your Ably dashboard, usually
means your app creates more realtime clients than you expect:

- **Server-side rendering.** Next.js may run `use client` components on the server during
  pre-rendering. Each run opens a connection from Node.js that stays open until you restart the
  development server. Create the client inside `useEffect`, so it only runs in the browser.
- **Re-renders.** Creating the client in a React component body opens a new connection on every
  render. Create it once, as below, or in a provider at the layout level.
- **Hot module replacement (HMR).** In React, Vite or Next.js, saving a file can recreate the client
  while the old one stays connected. Create the client in a module of its own, for example
  `ably-client.js`, and import it, so it is only recreated when that file changes.

```tsx
'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { createClient, type PubSubClient } from '@ably/pubsub-device';
import { PubSubClientProvider } from '@ably/pubsub-device/react';

export default function AblyClientProvider({ children }: { children: ReactNode }) {
  const [client, setClient] = useState<PubSubClient | null>(null);

  useEffect(() => {
    const ably = createClient({ authUrl: '/ably-auth', clientId: 'me' });
    setClient(ably);
    return () => ably.close();
  }, []);

  if (!client) return <div>Loading...</div>;

  return <PubSubClientProvider client={client}>{children}</PubSubClientProvider>;
}
```

### Next.js with App Router and Turbopack

A `Failed to compile Module not found` error, or warnings about `keyv`, come from Next.js bundling
the SDK for Server Components and Route Handlers. `keyv`, a dependency of the SDK's Node.js HTTP
client, `require`s its adapters dynamically
(see [keyv issue 45](https://github.com/jaredwray/keyv/issues/45)), which the
bundler cannot follow. List the package that your Route Handlers and Server Components load in
[`serverComponentsExternalPackages`](https://nextjs.org/docs/app/api-reference/config/next-config-js/serverExternalPackages),
so Next.js loads it with Node.js's own `require` instead:

```javascript
const nextConfig = {
  // ...
  experimental: {
    serverComponentsExternalPackages: ['@ably/pubsub-server', '@ably/pubsub-device'],
  },
};
```

List `@ably/pubsub-server` for a backend route, and `@ably/pubsub-device` if a client component is
pre-rendered. On Next.js 15 and later, the option is the top-level `serverExternalPackages`. This is the recommended fix for packages with dynamic `require`s; see
[vercel/next.js#52876](https://github.com/vercel/next.js/issues/52876). For other Next.js warnings,
see [NextJS warnings](https://github.com/ably/ably-pubsub-js/blob/main/docs/react.md#nextjs-warnings).

## Known limitations

- Internet Explorer, and Node.js versions below 22, are not supported. Version 1.2.x of the `ably`
  package supports Internet Explorer 9 or later and Node.js 8.17 or later. Versions below 1.2.36 are
  [deprecated](https://ably.com/docs/platform/deprecate/protocol-v1) from November 1, 2025.

## Further reading

- [Getting started with Pub/Sub in JavaScript](https://ably.com/docs/getting-started/javascript) and [in React](https://ably.com/docs/getting-started/react)
- [Ably Pub/Sub documentation](https://ably.com/docs/basics) and [examples](https://ably.com/examples?product=pubsub)
- [Token authentication](https://ably.com/docs/auth/token)
- [Migration guide](https://github.com/ably/ably-pubsub-js/blob/main/docs/migration-guides/v3/lib.md): migrating from 2.x
- [CHANGELOG.md](https://github.com/ably/ably-pubsub-js/blob/main/CHANGELOG.md): release notes; all Ably releases are listed on [changelog.ably.com](https://changelog.ably.com)

## Contributing

Read [CONTRIBUTING.md](https://github.com/ably/ably-pubsub-js/blob/main/CONTRIBUTING.md) before contributing.

## Support, feedback and troubleshooting

For help, visit Ably's [support page](https://ably.com/support). Report bugs and compatibility
problems on [GitHub Issues](https://github.com/ably/ably-pubsub-js/issues).

## License

Licensed under the Apache License, Version 2.0. See [LICENSE](https://github.com/ably/ably-pubsub-js/blob/main/LICENSE).
