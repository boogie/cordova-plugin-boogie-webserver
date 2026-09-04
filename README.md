# cordova-plugin-boogie-webserver

![platforms](https://img.shields.io/badge/platforms-android%20%7C%20ios-blue)
![license](https://img.shields.io/badge/license-MIT-green)
![tests](https://img.shields.io/badge/tests-node--test-brightgreen)

A **local HTTP + WebSocket server** for Cordova apps, on **Android and iOS**. Incoming
requests are handed to JavaScript, and whatever your handler returns is sent back as
the HTTP response; connected WebSocket clients get pushed events. Comes with a tiny
Express-style **router** and **mDNS/Bonjour advertising** — useful for inter-app
communication, companion devices (e.g. a watch), or serving other devices on the LAN,
entirely offline.

A fork of [benkesmith-local-webserver](https://github.com/ragcsalo/benkesmith-local-webserver)
by Benke Smith — same minimal-dependency approach (direct Java / Objective-C, no
Swift, no build steps), with a Promise-based API, all HTTP methods on both platforms,
real error reporting, and tests.

## Why

Sometimes the phone has to be the server: another app polls yours for state, a watch or
IoT companion pushes readings, two devices sync over a hotspot with no internet in
sight. This plugin runs a real HTTP server in your app's process and keeps all the
routing/handler logic in JavaScript — the native side only accepts sockets and shuttles
requests across the bridge.

## Install

From the Git repository:

```
cordova plugin add https://github.com/boogie/cordova-plugin-boogie-webserver.git
```

Or from a local checkout:

```
cordova plugin add /path/to/cordova-plugin-boogie-webserver
```

That's all — `plugin.xml` wires everything:

- **Android:** copies `WebserverPlugin.java` into the app, adds the
  `org.nanohttpd:nanohttpd` + `nanohttpd-websocket` dependencies (from
  `mavenCentral()`, which Cordova's `repositories.gradle` already includes), and
  registers the `WebserverPlugin` feature in `config.xml`.
- **iOS:** copies `WebserverPlugin.{h,m}`, adds the CocoaPods dependencies
  `GCDWebServer ~> 3.5.4` (HTTP) and `PocketSocket ~> 1.0.1` (WebSocket —
  GCDWebServer has none), registers the feature, and adds the `Info.plist` entries
  for plain-HTTP localhost loads and iOS 14+ local-network access. After
  `cordova plugin add`, run `cordova prepare ios` (or `pod install` in
  `platforms/ios`) to fetch the pods.

## JavaScript API

The plugin clobbers a global `boogieWebserver`. Everything is Promise-based.

```js
// 1. Start the server. Resolves the LAN address other devices can use.
const { ip, port, url } = await boogieWebserver.start({ port: 8080 });
console.log('Serving on', url);   // e.g. http://192.168.1.10:8080

// 2. Handle requests — return a response object (sync or async)...
boogieWebserver.onRequest(async (request) => {
  if (request.path === '/status') {
    return { status: 200, body: { battery: 0.87 } };   // object body -> JSON
  }
  return { status: 404, body: 'Not found' };
});

// ...or respond manually when you need to defer:
boogieWebserver.onRequest((request) => {
  somethingAsync(request, (result) => {
    request.respond({ status: 200, headers: { 'X-From': 'boogie' }, body: result });
  });
});

// 3. Housekeeping.
const running = await boogieWebserver.isRunning();
await boogieWebserver.stop();
```

### `start(options)`

`options` is `{ port, timeout, websocket, wsPort, advertise, ping, static, foreground,
hostname }` (or a bare port number). `port` defaults to `8080`; `timeout` is the per-request answer deadline in
milliseconds, default `30000` — a request your handler never answers gets a `504`
after that. `websocket: true` also starts a WebSocket server on `wsPort` (default
`port + 1`). `advertise: true` (or a name string) registers the server via
mDNS/Bonjour as `_http._tcp` so LAN clients can discover it. `ping: false` disables
the built-in health endpoint (below). `foreground` and `hostname` are described
under [Staying up in the background](#staying-up-in-the-background) and
[Discovery](#discovery--finding-the-phone-on-the-lan). Resolves `{ ip, port, url,
foreground }` plus `{ wsPort, wsUrl }` when WebSocket is enabled and
`{ hostname, hostUrl }` when a host name was published; rejects if the server is
already running or a port is taken.

### Health check: `GET /__boogie/ping`

The native side answers this path itself — it never reaches your JS handler, so it
works even while your app is still booting or before `onRequest` is registered:

```json
{ "ok": true, "plugin": "cordova-plugin-boogie-webserver", "version": "1.5.0", "handler": true }
```

`handler` tells the caller whether a JS request handler is registered yet — the
difference between "server up, app not ready" and "fully ready". Clients that
discovered the server (mDNS, QR) should check this first, then hit your app's own
API root. The `/__boogie/*` path prefix is reserved; disable the endpoint with
`start({ ping: false })` if you don't want the server to be fingerprintable.

### `onRequest(handler)`

Registers **the** request handler (calling it again replaces the previous one). The
handler receives:

```json
{
  "requestId": "8D2C…",
  "method": "POST",
  "path": "/hello",
  "query": "a=1&b=2",
  "headers": { "content-type": "application/json" },
  "body": "…raw body string…",
  "remoteAddress": "192.168.1.23"
}
```

plus a `respond(response)` method. Answer one of three ways:

- **return** a response object (or a Promise of one) — it is sent automatically;
- call **`request.respond(response)`** yourself (valid exactly once);
- throw / reject — the client gets a `500` with the error message.

### Response objects

```js
{ status: 200, headers: { "Content-Type": "text/html" }, body: "<h1>hi</h1>" }
```

Everything is optional: `status` defaults to `200`, `headers` to `{}`, `body` to `""`.
A non-string `body` is JSON-stringified and — unless you set one — gets a
`Content-Type: application/json` header.

### `stop()` / `isRunning()`

`stop()` is idempotent and answers still-pending requests with a `503` so clients
don't hang. `isRunning()` resolves a boolean.

### `sendResponse(requestId, response)`

Low-level escape hatch behind `respond()`; useful if you route `requestId`s through
your own queue.

### Describe and raw exec

A Cordova plugin's JS bridge ships frozen together with its native half — an app's
over-the-air JS update never replaces `plugins/`. App code newer than the bridge
therefore gets two uniform escape hatches (the same on every `boogie*` plugin):

- **`describe()`** — resolves what the native half is and can do. Cheap and
  side-effect free (compile-time constants only, no server access, never rejects):

  ```json
  {
    "id": "cordova-plugin-boogie-webserver",
    "version": "1.5.0",
    "platform": "android",
    "api": 1,
    "actions": ["describe", "isRunning", "onRequest", "onWebSocketEvent", "sendResponse",
                "start", "stop", "wsBroadcast", "wsClients", "wsClose", "wsSend"],
    "features": { "websocket": true, "bonjour": true, "static": true, "ping": true,
                  "foreground": true, "foregroundKind": "service", "hostname": true }
  }
  ```

  `actions` is every action the native half dispatches (sorted); `features` are
  compile-time facts about this build. Anything that needs a running server
  (`isRunning()`, the ping endpoint) stays in the richer calls.

- **`exec(action, args, onProgress)`** — raw `cordova.exec` against the native
  service, for reaching an action this bridge does not expose. `args` cross as given
  (no normalisation, no request/client bookkeeping). With an `onProgress` function,
  every native success callback is passed to it (keep-callback streams) and the
  Promise resolves with the **first** result. Rejects with an `Error` whose message
  is the native error string (or its `.message`, or its JSON) and whose `.native` is
  the raw payload.

  ```js
  const info = await boogieWebserver.describe();
  if (info.actions.includes('someNewAction')) {
    const result = await boogieWebserver.exec('someNewAction', ['arg']);
  }
  ```

  **Warning:** `exec()` bypasses the bridge entirely — `respond()` wrappers, response
  normalization and the WebSocket client cache are not involved, so a request or
  client reached this way is yours to manage. Prefer the documented methods whenever
  they exist.

- **`ID`**, **`VERSION`**, **`SERVICE`** — read-only constants: the plugin id, this
  bridge's version (equals `plugin.xml`), and the native service name `exec()` talks
  to.

## Serving a static site

`static` serves a directory **natively** — files never cross the JS bridge, so
binary assets (images, fonts, icons) are safe and fast, and the WebView isn't woken
for every stylesheet. Ship a control-panel website inside your app and any browser on
the LAN can open it:

```js
await boogieWebserver.start({
  port: 8080,
  websocket: true,
  static: {
    root: 'www/remote-ui',    // app-bundle-relative (Cordova copies www/ into the app)
    index: 'index.html',      // default
    fallback: 'index.html',   // optional: SPA-style fallback for client-side routing
    exclude: ['/api']         // prefixes the fallback must never swallow (default)
  }
});
```

- `root` is resolved inside the app bundle (APK assets on Android, `resourcePath` on
  iOS) — put your site in the Cordova project's `www/` so it ships with the app. An
  absolute or `file://` path also works (e.g. a downloaded, updatable UI in the data
  directory).
- Per-request precedence: `/__boogie/ping` → **existing static file** (GET only) →
  your JS `onRequest` handler. API routes keep working untouched — there is never a
  file at `/api/v1/...`.
- `fallback` serves the given file for extension-less GET paths that matched no file
  (client-side routing like `/settings`), except under the `exclude` prefixes, which
  always reach your JS handler.
- Directory URLs get `index` (`/` → `/index.html`, `/docs` → `/docs/index.html`);
  a missing asset *with* an extension falls through to your handler's 404.
- The site is same-origin with your API, so the router's CORS mode isn't needed for
  it; keep every asset local (no CDN links) and the whole thing works with no
  internet.

## Router

A tiny Express-style router (pure JS, ships with the plugin) that plugs into
`onRequest`:

```js
const router = new boogieWebserver.Router({ cors: true });

router.get('/api/v1/devices', () => ({ status: 200, body: devices }));
router.post('/api/v1/devices/:id/message', async (req) => {
  await send(req.params.id, req.json());
  return { status: 202, body: { ok: true } };
});
router.get('/static/*', (req) => serve(req.params.wildcard));
router.notFound((req) => ({ status: 404, body: { error: 'no ' + req.path } }));

boogieWebserver.onRequest(router.dispatch);
```

- `router.get/post/put/delete/patch/options/head/any(pattern, handler)` — chainable;
  first matching route wins, in registration order.
- Patterns: `:name` captures a segment into `req.params`, a trailing `*` collects the
  rest into `req.params.wildcard`.
- Handlers additionally get `req.queryParams` (parsed query string) and `req.json()`
  (parsed body; throws on invalid JSON → automatic `500`).
- `{ cors: true }` answers `OPTIONS` preflights automatically and adds
  `Access-Control-Allow-Origin: *` to responses (unless a handler set its own).
- No middleware chain — exactly one handler runs per request; wrap handlers for
  cross-cutting concerns like auth (see `docs/api-design.md`).

## WebSocket

Start with `websocket: true`, then:

```js
const { wsUrl } = await boogieWebserver.start({ port: 8080, websocket: true });

boogieWebserver.onWebSocket({
  open(client) {
    console.log(client.clientId, 'connected at', client.path, client.query);
    client.send({ type: 'hello' });                  // objects are JSON-stringified
  },
  message(client, data, { binary }) {
    // data is a string (base64 when binary is true)
  },
  close(client, code, reason) {},
  error(message) {}                                   // server-level errors (iOS: late port clash)
});

await boogieWebserver.wsBroadcast({ type: 'event', event: 'device.button' });
await boogieWebserver.wsSend(clientId, 'text');
await boogieWebserver.wsClose(clientId, 4001, 'bye');
const clients = await boogieWebserver.wsClients();    // [{clientId, path, query, remoteAddress}]
```

The `client` object keeps its identity across events, so you can hang state off it.
The native side pings clients every few seconds; you don't need an app-level
heartbeat.

Platform notes:

- The WS server listens on its **own port** (`wsPort`, default `port + 1`) on both
  platforms — always use the `wsUrl` that `start()` resolves.
- Android uses NanoHTTPD's `NanoWSD`; iOS uses PocketSocket (GCDWebServer has no
  WebSocket support). On iOS `remoteAddress` is empty and `path`/`query` are
  best-effort (paired from the handshake FIFO); on Android all fields are exact.
- On iOS a WS port clash is reported asynchronously via the `error` handler, not as a
  `start()` rejection.

### Why `ws://` and not `wss://`

Certificates vouch for names, and a LAN IP has none a public CA will sign — so `wss:`
on a phone-hosted server means self-signed certs every client must be coaxed into
trusting. The pragmatic stance: plain `ws://`, treat the LAN as hostile anyway (auth
token on every request/connection), and terminate TLS in front if a deployment truly
needs wire encryption. `docs/api-design.md` covers this in more depth.

## Staying up in the background

A backgrounded app is a cached process on Android, and Android 12+ freezes cached
processes outright: the listener thread stops with the app, and nothing answers —
not even the native ping — until the app is in front again. The one thing that
keeps a process out of that state is a foreground service, which costs a
persistent notification.

```js
boogieWebserver.start({
  port: 8080,
  foreground: { title: 'MyApp web server', text: 'Answering on the local network' }
});
```

- **Android** starts a `dataSync` foreground service with that notification
  (`title` defaults to "Web server", `text` to the server URL) and stops it with the
  server. The plugin adds the `FOREGROUND_SERVICE`, `FOREGROUND_SERVICE_DATA_SYNC`
  and `POST_NOTIFICATIONS` permissions and the `<service>` to the manifest. On
  Android 13+ the notification only shows once the app holds the notification
  permission (`POST_NOTIFICATIONS`, a runtime permission the app asks for); the
  service runs either way. Android 12+ refuses a foreground service started while
  the app is in the background — call `start()` from the foreground.
- **iOS** has no persistent service. `foreground` begins a background task when
  the app leaves the foreground, which keeps the server answering for the grace
  period the system grants (about 30 s), then ends it. Longer than that needs one
  of the app's own `UIBackgroundModes` (audio, Bluetooth, VoIP); the server itself
  never suspends (`GCDWebServerOption_AutomaticallySuspendInBackground` is off).
- `foreground: true` uses the defaults; the `start()` result carries
  `foreground: true|false` telling whether the service/task was armed.
- `describe()` reports `features.foreground` and `features.foregroundKind`
  (`"service"` on Android, `"task"` on iOS).

## Discovery — finding the phone on the LAN

- `start({ advertise: 'MyApp' })` registers the HTTP server via **mDNS/Bonjour**
  (`MyApp._http._tcp.local`) using NsdManager on Android and GCDWebServer's Bonjour
  support on iOS. Any zeroconf client resolves it to IP + port: `dns-sd -B _http._tcp`
  (macOS), Avahi (Linux), `NWBrowser` (iOS), `NsdManager` (Android),
  `cordova-plugin-zeroconf` (another Cordova app).
- `start({ hostname: 'myapp' })` publishes a **host name of your own**,
  `myapp.local`, so browsers on the LAN open `http://myapp.local:8080/` directly —
  no Bonjour browser needed. Neither OS offers an API for this (they only advertise
  services under the device's own host name), so the plugin answers the mDNS A
  queries itself: on Android with a small responder on the multicast group (it holds
  a Wi-Fi multicast lock while the server runs; the `CHANGE_WIFI_MULTICAST_STATE`
  permission is added), on iOS through the system's mDNSResponder
  (`DNSServiceRegisterRecord`). Letters, digits and dashes; `.local` may be given or
  not; IPv4 only. The `start()` result carries `hostname` and `hostUrl` when the
  name went up. Pick a name that is unique on the network — there is no conflict
  probing, two devices with the same name would both answer. Resolves on macOS,
  iOS, Windows 10+ and Linux with Avahi; some Android browsers do not resolve
  `.local` names at all, use the `url` there.
- Fallback for multicast-blocking networks: render the `url` from `start()` as a QR
  code in your app — it doubles as the auth handshake if you embed a token.
- More options (UDP beacon, cloud rendezvous) in `docs/api-design.md`.

## Designing your app's API

`docs/api-design.md` is a worked guide for exposing a quality API to other apps on
the phone or LAN instead of an ad-hoc one: a self-describing root descriptor,
resource/status-code/pagination conventions, sync vs async endpoints, the 202 + task
+ WS-event pattern for long-running work, event envelope/subscription design, auth on
untrusted LANs, and a complete worked example (a notes app).

## Behavior notes

- **One handler, held-open requests.** Each request blocks a native worker thread
  until JS answers or the timeout fires — this is the simple model inherited from the
  original plugin. Keep handlers fast; long jobs should respond early and deliver
  results some other way.
- **WebView reload stops the server.** After a page navigation the old JS callback is
  gone, so the native side shuts the server down (instead of leaving a zombie that can
  only time out). Call `start()` again from the new page.
- **CORS:** if browsers on other devices will call your server, answer `OPTIONS`
  preflights and add `Access-Control-Allow-Origin` yourself — both platforms pass all
  methods (`GET`, `POST`, `PUT`, `DELETE`, `PATCH`, `OPTIONS`, plus `HEAD` on Android)
  through to your handler.
- **Android `file://` WebViews:** to let the WebView itself fetch from
  `http://localhost`, you may need Benke's original `MainActivity` patch
  (`setAllowUniversalAccessFromFileURLs(true)` in `onStart()`); see the
  [original README](https://github.com/ragcsalo/benkesmith-local-webserver#optional-allow-file-url-access-in-webview).

## Differences from the original

- Promise-based API (was success/error callbacks); `start()` takes `{ port, timeout }`
  and resolves `{ ip, port, url }` (was a bare `"ip:port"` string).
- Handler ergonomics: `request.respond()`, auto-respond on returned objects/Promises,
  automatic `500` on handler errors.
- All HTTP methods on iOS (was `GET`/`POST`/`OPTIONS` only).
- iOS `start()` reports failures such as a taken port (was silently "successful").
- Response headers are actually sent on Android (all but `Content-Type` were dropped).
- Any status code works on Android (was limited to NanoHTTPD's enum).
- Configurable per-request timeout answering `504` (was a fixed 30 s answering `500`),
  and timed-out requests no longer leak in the pending map.
- `stop()` is idempotent and releases pending requests with a `503`; `isRunning()` is
  new; the server shuts down on WebView reload instead of leaking.
- Requests look the same on both platforms (`remoteAddress`, `query`, `body`
  everywhere); body is captured for `PATCH`/`DELETE` too.
- **WebSocket server** (NanoWSD on Android, PocketSocket on iOS) with
  send/broadcast/close/client-listing and keepalive pings.
- **Express-style router** with path params, wildcards, query/body parsing, and CORS.
- **Native static file serving** (`static` option) — binary-safe, bridge-free, with
  index files and SPA fallback.
- **mDNS/Bonjour advertising** (`advertise` option) for LAN discovery.
- **Native health endpoint** (`GET /__boogie/ping`) that works before the app's JS
  is ready.
- **Bridge contract** — `describe()` reports what the native half is and can do,
  `exec()` reaches native actions the bridge doesn't wrap; `ID`/`VERSION`/`SERVICE`
  constants.
- Tests (`npm test`, plain `node:test`, no dependencies) and GitHub Actions CI.

## Tests

```
npm test
```

Runs on Node 18+ with the built-in `node:test` runner — no dev dependencies. The suite
unit-tests the JS bridge against a mocked `cordova/exec` (request wrapping, auto
respond, normalization, error paths) and cross-checks `plugin.xml`, `package.json`,
and the native sources for consistency (ids, versions, referenced files, action
names).

## Layout

```
plugin.xml            — Cordova manifest (android + ios platforms, deps, Info.plist)
package.json          — npm/cordova metadata, npm test
www/webserver.js      — the JS bridge (global: boogieWebserver)
www/router.js         — the Express-style router (boogieWebserver.Router)
src/android/WebserverPlugin.java   — native Android (NanoHTTPD + NanoWSD + NsdManager)
src/ios/WebserverPlugin.{h,m}      — native iOS (GCDWebServer + PocketSocket + Bonjour)
docs/api-design.md    — guide: designing an app-local API on top of the plugin
tests/                — node:test suite (JS bridge + router + plugin structure)
```

The Java package is `hu.barthazi.webserver`; the iOS class is `WebserverPlugin`.

## Credits & License

MIT. Based on [benkesmith-local-webserver](https://github.com/ragcsalo/benkesmith-local-webserver)
by [Benke Smith](https://github.com/ragcsalo) — the Git history of this repository
preserves the original commits.
