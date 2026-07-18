# Designing an app-local API on top of this plugin

When your app starts a server with this plugin, it publishes a contract. Other apps
on the same phone, companion apps on watches, tools on laptops — none of which update
in lockstep with yours — will code against it. This guide collects the practices that
keep such an API coherent instead of ad-hoc, and ends with a complete worked example.

## Ground rules

- **HTTP for requests, WebSocket for events.** HTTP request/response maps to
  "do something / ask something"; anything the *server* decides to tell the client
  (state changed, job finished, hardware signaled) needs a push channel — that is
  the WS server. Don't poll HTTP for events; don't tunnel commands through WS unless
  you need them mid-stream. One transport per concern keeps both simple.
- **Same-phone clients are the easy case.** Another app on the same device just calls
  `http://127.0.0.1:<port>` — no discovery needed. Pick a stable, documented port and
  keep it configurable; the descriptor endpoint below makes probing cheap when the
  port had to move.
- **Version the path** (`/api/v1/...`). Clients update out of sync with your app; the
  prefix is what lets a breaking `v2` coexist with `v1` later. Additive changes (new
  fields, new endpoints, new event types) do *not* bump the version — clients must
  ignore fields they don't know.
- **One JSON error shape everywhere**: a machine-readable `code`, a human `message`,
  and a matching HTTP status:

  ```json
  { "error": { "code": "not_found", "message": "No note with id n-17" } }
  ```

- **The plugin holds each HTTP request open** until you answer (or its timeout answers
  504). Handlers must answer *fast* — which forces the task pattern below for
  anything slow.
- **Auth even on the LAN.** A venue hotspot is not a trusted network. Use a shared
  token (shown in your app, e.g. as a QR code) sent as an `X-Api-Key` header — and as
  `?token=...` in the WS URL, since browser WebSocket clients can't set headers. The
  router matches exactly one handler per request (no middleware chain), so wrap
  protected handlers in a helper:

  ```js
  function guarded(handler) {
    return (req) => {
      if (req.headers['x-api-key'] !== apiKey) {
        return { status: 401, body: { error: { code: 'unauthorized', message: 'Bad or missing X-Api-Key' } } };
      }
      return handler(req);
    };
  }
  router.get('/api/v1/notes', guarded(listNotes));
  ```

## Make the API self-describing

Serve a **root descriptor** at the version root. It is the handshake, the liveness
check, and the feature-detection surface in one:

```
GET /api/v1
→ 200 {
    "name": "my-app",
    "version": "6.2.0",            // the app's own version
    "apiVersion": 1,
    "capabilities": ["notes", "tasks", "events"],
    "events": ["note.created", "note.updated", "note.deleted", "task.updated"],
    "ws": { "port": 8081 }
  }
```

Clients **feature-detect** (`capabilities.includes('tasks')`) instead of comparing
version numbers — that is what lets you ship capabilities gradually and lets old
clients keep working. A client that just resolved your server via discovery calls
this endpoint first to confirm it found the right thing.

Liveness comes in two layers, and they answer different questions:

1. `GET /__boogie/ping` — answered by the plugin's native side, works even before
   your JS registered a handler. Its `handler` field says whether the app is ready.
   This is the "is anything alive on this port" probe.
2. `GET /api/v1` — answered by *your* code. This is the "is it my app, and what can
   it do" handshake.

A well-behaved client checks them in that order and treats a ping that succeeds with
`"handler": false` as "found it, retry shortly".

## Resource design

- **Plural nouns, lowercase paths**: `/api/v1/notes`, `/api/v1/notes/:id`. Verbs only
  for genuine actions that aren't CRUD (`POST /api/v1/notes/:id/share`).
- **Envelope objects, not bare arrays**: `{ "notes": [...] }`, not `[...]`. An object
  has room for `nextCursor` or `total` later; a bare array never will.
- **Ids are opaque strings** (client must not parse them); **timestamps are ISO-8601
  UTC** (`"2026-07-19T14:03:00Z"`).
- **Status codes** — use the boring, expected ones:

  | Code | Meaning here |
  |------|--------------|
  | 200  | read/update succeeded, body has the resource |
  | 201  | created — include the resource and a `Location` header |
  | 202  | accepted for async processing — body has the task |
  | 204  | deleted, no body |
  | 400  | malformed request / validation failure |
  | 401  | missing or bad token |
  | 404  | unknown resource |
  | 409  | conflict (duplicate, stale update) |
  | 500  | handler bug (thrown errors end up here) |
  | 503/504 | sent by the plugin itself: no handler registered / handler never answered |

- **Validation errors carry the field map**:

  ```json
  { "error": { "code": "validation", "message": "Invalid note", "fields": { "title": "required" } } }
  ```

- **Paginate unbounded lists** from day one — `?limit=50&cursor=...` in,
  `{ "notes": [...], "nextCursor": "..." }` out. Retrofitting pagination onto a
  bare-array endpoint is a breaking change; shipping it unused costs nothing.
- **Idempotency.** `PUT`/`DELETE` are naturally retry-safe; for `POST`s that a client
  may retry over flaky Wi-Fi, accept a client-generated `requestId` and return the
  original result instead of doing the work twice.

## Sync vs async: the task pattern

Three latency classes, three shapes:

1. **Instant reads** (list, get, status): plain `200` with the data.
2. **Quick commands** (a write that completes in tens of milliseconds): do it, answer
   `200`/`202` when the work is queued — don't wait for downstream effects.
3. **Slow or open-ended work** (an export, a sync, anything that waits on hardware or
   the user): **never** hold the HTTP request. Answer immediately with `202` and a
   task resource, and report progress over WS:

   ```
   POST /api/v1/tasks            { "kind": "export", "requestId": "c-9d41" }
   → 202 { "task": { "id": "t-8f2", "kind": "export", "state": "queued", "progress": 0 } }

   GET    /api/v1/tasks/t-8f2    → { "task": { "id": "t-8f2", "state": "running", "progress": 0.4 } }
   DELETE /api/v1/tasks/t-8f2    → cancel (best effort → state "cancelled")
   ```

   Task states: `queued → running → done | failed | cancelled`. Every transition is
   also a WS event (`task.updated`), so clients holding a socket never poll —
   `GET /tasks/:id` exists for clients that reconnected mid-task.

   On the JS side a task is an async function plus a registry entry:

   ```js
   const tasks = {};
   function startTask(kind, fn) {
     const id = 't-' + Math.random().toString(36).slice(2, 8);
     const task = { id, kind, state: 'queued', progress: 0 };
     tasks[id] = task;
     const update = (patch) => { Object.assign(task, patch); emit('task.updated', { task }); };
     Promise.resolve()
       .then(() => { update({ state: 'running' }); return fn(update); })
       .then((result) => update({ state: 'done', progress: 1, result }))
       .catch((e) => update({ state: 'failed', error: String(e && e.message || e) }));
     return task;
   }
   ```

## Events over the WebSocket

One event envelope, everywhere:

```json
{ "type": "event", "event": "note.updated", "ts": "2026-07-19T14:03:00Z", "data": { "note": { "id": "n-17" } } }
```

- **Dot-namespaced event names** (`note.created`, `task.updated`) so subscriptions
  can filter by prefix, and new events slot in without renaming anything.
- **Subscribe explicitly.** After connecting, the client sends
  `{ "type": "subscribe", "events": ["note.*", "task.updated"] }` and the server acks
  with the current state: `{ "type": "snapshot", "data": { "notes": [...] } }`.
  Sending a snapshot on subscribe kills the classic "missed the event that happened
  just before I connected" race.
- **Server → client carries events; client → server carries only
  `subscribe`/`unsubscribe`.** Commands go over HTTP, where they get status codes,
  errors, and idempotency for free.
- Put the **full changed resource** in `data` when it's small; send just the id when
  it's big and let the client `GET` it. Pick one convention per event and keep it.
- The plugin pings WS clients natively on both platforms, so you don't need an
  app-level heartbeat.

## Worked example: a notes app

An app that stores notes, can export them (slow), and wants other apps to react to
changes. The full contract:

```
GET    /api/v1                  → root descriptor (see above)
GET    /api/v1/notes?limit&cursor → { "notes": [...], "nextCursor": null }
POST   /api/v1/notes            { "title": "...", "body": "..." } → 201 + Location
GET    /api/v1/notes/:id        → { "note": {...} } | 404
PUT    /api/v1/notes/:id        → 200 { "note": {...} }
DELETE /api/v1/notes/:id        → 204
POST   /api/v1/tasks            { "kind": "export" } → 202 { "task": {...} }
GET    /api/v1/tasks/:id        → { "task": {...} }

WS events: note.created, note.updated, note.deleted, task.updated
```

And the complete wiring:

```js
const api = new boogieWebserver.Router({ cors: true });
const apiKey = generateAndDisplayToken();

function emit(event, data) {
  boogieWebserver.wsBroadcast({ type: 'event', event, ts: new Date().toISOString(), data });
}

api.get('/api/v1', () => ({
  status: 200,
  body: {
    name: 'my-app', version: APP_VERSION, apiVersion: 1,
    capabilities: ['notes', 'tasks', 'events'],
    events: ['note.created', 'note.updated', 'note.deleted', 'task.updated'],
    ws: { port: wsPort }
  }
}));

api.get('/api/v1/notes', guarded((req) => {
  const limit = Math.min(parseInt(req.queryParams.limit, 10) || 50, 200);
  const page = store.list(req.queryParams.cursor, limit);
  return { status: 200, body: { notes: page.items, nextCursor: page.next } };
}));

api.post('/api/v1/notes', guarded((req) => {
  const input = req.json();
  if (!input || !input.title) {
    return { status: 400, body: { error: { code: 'validation', message: 'Invalid note', fields: { title: 'required' } } } };
  }
  const note = store.create(input);
  emit('note.created', { note });
  return { status: 201, headers: { Location: '/api/v1/notes/' + note.id }, body: { note } };
}));

api.get('/api/v1/notes/:id', guarded((req) => {
  const note = store.get(req.params.id);
  return note
    ? { status: 200, body: { note } }
    : { status: 404, body: { error: { code: 'not_found', message: 'No note with id ' + req.params.id } } };
}));

api.post('/api/v1/tasks', guarded((req) => {
  const task = startTask('export', async (update) => {
    for (let i = 0; i < chunks.length; i++) {
      await exportChunk(chunks[i]);
      update({ progress: (i + 1) / chunks.length });
    }
  });
  return { status: 202, body: { task } };
}));

boogieWebserver.onRequest(api.dispatch);

boogieWebserver.onWebSocket({
  open(client) {
    if (client.query.indexOf('token=' + apiKey) === -1) {
      client.close(4401, 'unauthorized');
      return;
    }
    client.send({ type: 'snapshot', data: { notes: store.list().items } });
  }
});

const { url, wsUrl, wsPort } = await boogieWebserver.start({
  port: 8080, websocket: true, advertise: 'my-app'
});
```

Every practice above shows up here: descriptor, envelopes, validation shape, 201 +
Location, pagination inputs, the task pattern, snapshot-on-connect, token auth on
both transports.

## Finding the phone on the LAN (discovery)

Four options, in order of preference (same-phone clients skip all this and use
`127.0.0.1`):

1. **mDNS / Bonjour — built into the plugin.** `start({ advertise: 'my-app' })`
   registers `my-app._http._tcp.local` (NsdManager on Android, GCDWebServer's Bonjour
   option on iOS). Clients resolve it with anything zeroconf-aware: `dns-sd -B
   _http._tcp` (macOS), Avahi (Linux), `NWBrowser` (iOS/watchOS), `NsdManager`
   (Android), `cordova-plugin-zeroconf` (another Cordova app). This is the "it just
   appears" experience. *Caveat:* some venue/guest Wi-Fi blocks multicast — always
   offer a fallback.
2. **Show the URL as a QR code.** `start()` resolves `{ url, wsUrl }` — render it as a
   QR in the app, with the auth token embedded. Human-in-the-loop, works on every
   network, doubles as the auth handshake.
3. **UDP broadcast beacon** — a tiny "here I am" JSON packet on a fixed port every few
   seconds. Works on multicast-blocking networks, but needs an extra plugin on both
   sides; add it only if 1+2 prove insufficient in the field.
4. **Rendezvous through a backend you already have** — the phone reports its current
   LAN address to a server both parties know, clients fetch it from there. Ironically
   the most reliable "local" discovery when the venue network is hostile — but it
   needs internet.

## Why `ws://` and not `wss://`

TLS on a LAN has a bootstrapping problem: certificates vouch for *names*, and
`192.168.1.10` has none a public CA will sign. Your options are a self-signed cert
(every client must install and trust it — unworkable for casual clients, and iOS
makes it actively hard) or plumbing a real domain plus DNS tricks through the venue's
router (fragile). Since the traffic never leaves the room, the pragmatic stance is:
**plain `http`/`ws`, treat the network as hostile anyway** — auth token on every
request and connection, and nothing security-critical in event payloads. If a
deployment truly needs wire encryption, terminate TLS in front (a companion box
running a reverse proxy) rather than inside the phone app.
