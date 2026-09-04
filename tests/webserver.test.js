'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadPlugin, calls, flushAsync } = require('./cordova-mock.js');

const SERVICE = 'WebserverPlugin';

test('start() uses defaults and resolves the native result', async () => {
  const webserver = loadPlugin();
  const promise = webserver.start();

  assert.equal(calls.length, 1);
  assert.equal(calls[0].service, SERVICE);
  assert.equal(calls[0].action, 'start');
  assert.deepEqual(calls[0].args, [{ port: 8080, timeout: 30000, websocket: false, ping: true }]);

  const nativeResult = { ip: '192.168.1.10', port: 8080, url: 'http://192.168.1.10:8080' };
  calls[0].success(nativeResult);
  assert.deepEqual(await promise, nativeResult);
});

test('start(port) accepts a bare port number', () => {
  const webserver = loadPlugin();
  webserver.start(1234);
  assert.deepEqual(calls[0].args, [{ port: 1234, timeout: 30000, websocket: false, ping: true }]);
});

test('start({port, timeout}) passes options through', () => {
  const webserver = loadPlugin();
  webserver.start({ port: 9000, timeout: 5000 });
  assert.deepEqual(calls[0].args, [{ port: 9000, timeout: 5000, websocket: false, ping: true }]);
});

test('start() rejects on native error', async () => {
  const webserver = loadPlugin();
  const promise = webserver.start();
  calls[0].error('Failed to start server on port 8080: EADDRINUSE');
  await assert.rejects(promise, /EADDRINUSE/);
});

test('stop() resolves', async () => {
  const webserver = loadPlugin();
  const promise = webserver.stop();
  assert.equal(calls[0].action, 'stop');
  assert.deepEqual(calls[0].args, []);
  calls[0].success('Server stopped');
  await promise;
});

test('isRunning() coerces the native result to boolean', async () => {
  const webserver = loadPlugin();
  const runningPromise = webserver.isRunning();
  calls[0].success(1);
  assert.equal(await runningPromise, true);

  const stoppedPromise = webserver.isRunning();
  calls[1].success(0);
  assert.equal(await stoppedPromise, false);
});

test('onRequest registers and wraps incoming requests with respond()', async () => {
  const webserver = loadPlugin();
  let received;
  webserver.onRequest((request) => { received = request; });

  assert.equal(calls[0].action, 'onRequest');
  calls[0].success({ requestId: 'r1', method: 'GET', path: '/hello', query: 'a=1' });

  assert.equal(received.requestId, 'r1');
  assert.equal(received.method, 'GET');
  assert.equal(typeof received.respond, 'function');

  const respondPromise = received.respond({ status: 200, body: 'hi' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].action, 'sendResponse');
  assert.deepEqual(calls[1].args, ['r1', { status: 200, headers: {}, body: 'hi' }]);
  calls[1].success('Response sent for r1');
  await respondPromise;
});

test('handler returning a response object auto-responds', () => {
  const webserver = loadPlugin();
  webserver.onRequest(() => ({ status: 201, body: 'made' }));
  calls[0].success({ requestId: 'r2', method: 'POST', path: '/make' });

  assert.equal(calls[1].action, 'sendResponse');
  assert.equal(calls[1].args[0], 'r2');
  assert.equal(calls[1].args[1].status, 201);
});

test('handler returning a Promise auto-responds after it resolves', async () => {
  const webserver = loadPlugin();
  webserver.onRequest(async () => ({ status: 200, body: 'async' }));
  calls[0].success({ requestId: 'r3', method: 'GET', path: '/' });

  assert.equal(calls.length, 1);
  await flushAsync();
  assert.equal(calls[1].action, 'sendResponse');
  assert.equal(calls[1].args[1].body, 'async');
});

test('handler returning nothing sends no automatic response', async () => {
  const webserver = loadPlugin();
  webserver.onRequest(() => {});
  calls[0].success({ requestId: 'r4', method: 'GET', path: '/' });
  await flushAsync();
  assert.equal(calls.length, 1);
});

test('manual respond() plus a returned value sends only one response', async () => {
  const webserver = loadPlugin();
  webserver.onRequest((request) => {
    request.respond({ status: 204 });
    return { status: 200, body: 'ignored' };
  });
  calls[0].success({ requestId: 'r5', method: 'GET', path: '/' });
  await flushAsync();

  const responses = calls.filter((c) => c.action === 'sendResponse');
  assert.equal(responses.length, 1);
  assert.equal(responses[0].args[1].status, 204);
});

test('second respond() call rejects', async () => {
  const webserver = loadPlugin();
  let received;
  webserver.onRequest((request) => { received = request; });
  calls[0].success({ requestId: 'r6', method: 'GET', path: '/' });

  received.respond({ status: 200 });
  await assert.rejects(received.respond({ status: 500 }), /already sent/);
});

test('a throwing handler responds 500', () => {
  const webserver = loadPlugin();
  webserver.onRequest(() => { throw new Error('boom'); });
  calls[0].success({ requestId: 'r7', method: 'GET', path: '/' });

  assert.equal(calls[1].action, 'sendResponse');
  assert.equal(calls[1].args[1].status, 500);
  assert.match(calls[1].args[1].body, /boom/);
});

test('a rejecting async handler responds 500', async () => {
  const webserver = loadPlugin();
  webserver.onRequest(async () => { throw new Error('async boom'); });
  calls[0].success({ requestId: 'r8', method: 'GET', path: '/' });

  await flushAsync();
  assert.equal(calls[1].args[1].status, 500);
  assert.match(calls[1].args[1].body, /async boom/);
});

test('sendResponse stringifies non-string bodies and defaults Content-Type', () => {
  const webserver = loadPlugin();
  webserver.sendResponse('r9', { status: 200, body: { ok: true } });
  assert.deepEqual(calls[0].args[1], {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
    body: '{"ok":true}'
  });
});

test('sendResponse keeps an explicit Content-Type for JSON bodies', () => {
  const webserver = loadPlugin();
  webserver.sendResponse('r10', {
    body: [1, 2],
    headers: { 'content-type': 'application/vnd.api+json' }
  });
  assert.deepEqual(calls[0].args[1].headers, { 'content-type': 'application/vnd.api+json' });
  assert.equal(calls[0].args[1].body, '[1,2]');
});

test('sendResponse fills defaults for an empty response', () => {
  const webserver = loadPlugin();
  webserver.sendResponse('r11', {});
  assert.deepEqual(calls[0].args[1], { status: 200, headers: {}, body: '' });
});

test('sendResponse coerces header values to strings', () => {
  const webserver = loadPlugin();
  webserver.sendResponse('r12', { body: 'x', headers: { 'X-Count': 42 } });
  assert.deepEqual(calls[0].args[1].headers, { 'X-Count': '42' });
});

test('start({websocket: true}) defaults wsPort to port+1', () => {
  const webserver = loadPlugin();
  webserver.start({ port: 9000, websocket: true });
  assert.deepEqual(calls[0].args, [{ port: 9000, timeout: 30000, websocket: true, ping: true, wsPort: 9001 }]);
});

test('start() passes an explicit wsPort and advertise name', () => {
  const webserver = loadPlugin();
  webserver.start({ websocket: true, wsPort: 9100, advertise: 'my-app' });
  assert.deepEqual(calls[0].args, [{ port: 8080, timeout: 30000, websocket: true, ping: true, wsPort: 9100, advertise: 'my-app' }]);
});

test('start({advertise: true}) uses the default service name', () => {
  const webserver = loadPlugin();
  webserver.start({ advertise: true });
  assert.equal(calls[0].args[0].advertise, 'boogie-webserver');
  assert.equal(calls[0].args[0].websocket, false);
  assert.equal('wsPort' in calls[0].args[0], false);
});

test('start({foreground, hostname}) passes both through', () => {
  const webserver = loadPlugin();
  webserver.start({ foreground: { title: 'My server', text: 'up' }, hostname: ' myapp ' });
  assert.deepEqual(calls[0].args[0].foreground, { title: 'My server', text: 'up' });
  assert.equal(calls[0].args[0].hostname, 'myapp');
});

test('start({foreground: true}) sends an empty options object; false sends nothing', () => {
  let webserver = loadPlugin();
  webserver.start({ foreground: true });
  assert.deepEqual(calls[0].args[0].foreground, {});
  calls.length = 0;
  webserver = loadPlugin();
  webserver.start({ foreground: false, hostname: '' });
  assert.equal('foreground' in calls[0].args[0], false);
  assert.equal('hostname' in calls[0].args[0], false);
});

test('start({ping: false}) disables the native health endpoint', () => {
  const webserver = loadPlugin();
  webserver.start({ ping: false });
  assert.equal(calls[0].args[0].ping, false);
});

test('start() omits static config when not requested', () => {
  const webserver = loadPlugin();
  webserver.start();
  assert.equal('static' in calls[0].args[0], false);
});

test('start({static}) fills index/fallback/exclude defaults', () => {
  const webserver = loadPlugin();
  webserver.start({ static: { root: 'www/remote-ui' } });
  assert.deepEqual(calls[0].args[0].static, {
    root: 'www/remote-ui',
    index: 'index.html',
    fallback: null,
    exclude: ['/api']
  });
});

test('start({static}) passes custom static options through', () => {
  const webserver = loadPlugin();
  webserver.start({ static: { root: 'www/site', index: 'main.html', fallback: 'main.html', exclude: ['/api', '/rpc'] } });
  assert.deepEqual(calls[0].args[0].static, {
    root: 'www/site',
    index: 'main.html',
    fallback: 'main.html',
    exclude: ['/api', '/rpc']
  });
});

test('start({static}) without a root string is ignored', () => {
  const webserver = loadPlugin();
  webserver.start({ static: { index: 'main.html' } });
  assert.equal('static' in calls[0].args[0], false);
});

test('onWebSocket dispatches open/message/close with one client object', () => {
  const webserver = loadPlugin();
  const events = [];
  webserver.onWebSocket({
    open: (client) => events.push(['open', client]),
    message: (client, data, opts) => events.push(['message', client, data, opts]),
    close: (client, code, reason) => events.push(['close', client, code, reason])
  });

  assert.equal(calls[0].action, 'onWebSocketEvent');
  const emit = calls[0].success;
  emit({ type: 'open', clientId: 'c1', path: '/ws', query: 'token=abc', remoteAddress: '10.0.0.5' });
  emit({ type: 'message', clientId: 'c1', data: 'hello', binary: false });
  emit({ type: 'close', clientId: 'c1', code: 1000, reason: 'bye' });

  assert.equal(events.length, 3);
  const client = events[0][1];
  assert.equal(client.clientId, 'c1');
  assert.equal(client.path, '/ws');
  assert.equal(client.query, 'token=abc');
  assert.equal(events[1][1], client, 'same client object across events');
  assert.deepEqual(events[1].slice(2), ['hello', { binary: false }]);
  assert.deepEqual(events[2].slice(2), [1000, 'bye']);
});

test('ws client cache resets after close', () => {
  const webserver = loadPlugin();
  const seen = [];
  webserver.onWebSocket({ open: (client) => seen.push(client) });
  const emit = calls[0].success;
  emit({ type: 'open', clientId: 'c1', path: '/a' });
  emit({ type: 'close', clientId: 'c1', code: 1000, reason: '' });
  emit({ type: 'open', clientId: 'c1', path: '/b' });
  assert.notEqual(seen[0], seen[1]);
  assert.equal(seen[1].path, '/b');
});

test('client.send and client.close call the ws actions', () => {
  const webserver = loadPlugin();
  let client;
  webserver.onWebSocket({ open: (c) => { client = c; } });
  calls[0].success({ type: 'open', clientId: 'c9' });

  client.send({ hello: 1 });
  assert.equal(calls[1].action, 'wsSend');
  assert.deepEqual(calls[1].args, ['c9', '{"hello":1}']);

  client.close(4000, 'done');
  assert.equal(calls[2].action, 'wsClose');
  assert.deepEqual(calls[2].args, ['c9', 4000, 'done']);
});

test('ws error events reach the error handler without a client', () => {
  const webserver = loadPlugin();
  const errors = [];
  webserver.onWebSocket({ error: (message) => errors.push(message) });
  calls[0].success({ type: 'error', message: 'port in use' });
  assert.deepEqual(errors, ['port in use']);
});

test('wsSend keeps strings and stringifies objects', () => {
  const webserver = loadPlugin();
  webserver.wsSend('c1', 'plain');
  assert.deepEqual(calls[0].args, ['c1', 'plain']);
  webserver.wsSend('c1', { a: 1 });
  assert.deepEqual(calls[1].args, ['c1', '{"a":1}']);
});

test('wsBroadcast resolves the native count', async () => {
  const webserver = loadPlugin();
  const promise = webserver.wsBroadcast({ event: 'tick' });
  assert.equal(calls[0].action, 'wsBroadcast');
  assert.deepEqual(calls[0].args, ['{"event":"tick"}']);
  calls[0].success(3);
  assert.equal(await promise, 3);
});

test('wsClose fills default code and reason', () => {
  const webserver = loadPlugin();
  webserver.wsClose('c1');
  assert.deepEqual(calls[0].args, ['c1', 1000, '']);
});

test('wsClients resolves the client list', async () => {
  const webserver = loadPlugin();
  const promise = webserver.wsClients();
  assert.equal(calls[0].action, 'wsClients');
  const list = [{ clientId: 'c1', path: '/ws', query: '', remoteAddress: '10.0.0.5' }];
  calls[0].success(list);
  assert.deepEqual(await promise, list);
});

test('Router is exported on the plugin object', () => {
  const webserver = loadPlugin();
  const router = new webserver.Router();
  router.get('/x', () => ({ status: 200, body: 'x' }));
  assert.equal(router.dispatch({ method: 'GET', path: '/x', query: '', headers: {}, body: '' }).body, 'x');
});

// ---- Bridge contract v1: describe() + raw exec() + identity constants ----

test('ID, VERSION and SERVICE are exposed and read-only', () => {
  const webserver = loadPlugin();
  assert.equal(webserver.ID, 'cordova-plugin-boogie-webserver');
  assert.match(webserver.VERSION, /^\d+\.\d+\.\d+$/);
  assert.equal(webserver.SERVICE, SERVICE);
  assert.throws(() => { webserver.VERSION = '0.0.0'; }, TypeError);
  assert.throws(() => { webserver.SERVICE = 'Other'; }, TypeError);
  assert.equal(webserver.SERVICE, SERVICE);
});

test('describe() calls the native describe with no args and resolves the envelope', async () => {
  const webserver = loadPlugin();
  const promise = webserver.describe();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].service, SERVICE);
  assert.equal(calls[0].action, 'describe');
  assert.deepEqual(calls[0].args, []);

  const envelope = {
    id: 'cordova-plugin-boogie-webserver',
    version: webserver.VERSION,
    platform: 'android',
    api: 1,
    actions: ['describe', 'isRunning', 'start', 'stop'],
    features: { websocket: true, bonjour: true, static: true, ping: true }
  };
  calls[0].success(envelope);
  const result = await promise;
  assert.deepEqual(result, envelope);
  assert.deepEqual(Object.keys(result).sort(), ['actions', 'api', 'features', 'id', 'platform', 'version']);
  assert.ok(result.actions.includes('describe'));
});

test('exec() passes action and args straight through and resolves the first result', async () => {
  const webserver = loadPlugin();
  const args = ['c1', { raw: true }, 7];
  const promise = webserver.exec('someFutureAction', args);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].service, SERVICE);
  assert.equal(calls[0].action, 'someFutureAction');
  assert.equal(calls[0].args, args, 'args are handed over untouched, same array');
  calls[0].success({ ok: 1 });
  assert.deepEqual(await promise, { ok: 1 });
});

test('exec() defaults args to an empty array', () => {
  const webserver = loadPlugin();
  webserver.exec('isRunning');
  assert.deepEqual(calls[0].args, []);
});

test('exec() rejects with an Error carrying the native string on .native', async () => {
  const webserver = loadPlugin();
  const promise = webserver.exec('start', [{ port: 80 }]);
  calls[0].error('Failed to start server on port 80: EACCES');
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Failed to start server on port 80: EACCES');
    assert.equal(error.native, 'Failed to start server on port 80: EACCES');
    return true;
  });
});

test('exec() uses .message of an object error and keeps the raw payload', async () => {
  const webserver = loadPlugin();
  const promise = webserver.exec('wsSend', ['nope', 'x']);
  const payload = { code: 4, message: 'Unknown WebSocket clientId: nope' };
  calls[0].error(payload);
  await assert.rejects(promise, (error) => {
    assert.equal(error.message, 'Unknown WebSocket clientId: nope');
    assert.equal(error.native, payload);
    return true;
  });
});

test('exec() falls back to the JSON of an error object without .message', async () => {
  const webserver = loadPlugin();
  const promise = webserver.exec('wsClose', ['c1']);
  calls[0].error({ code: 9 });
  await assert.rejects(promise, (error) => {
    assert.equal(error.message, '{"code":9}');
    assert.deepEqual(error.native, { code: 9 });
    return true;
  });
});

test('exec() streams every success to onProgress and resolves with the first', async () => {
  const webserver = loadPlugin();
  const seen = [];
  const promise = webserver.exec('onWebSocketEvent', [], (event) => seen.push(event));
  calls[0].success({ type: 'open', clientId: 'c1' });
  calls[0].success({ type: 'message', clientId: 'c1', data: 'hi' });
  calls[0].success({ type: 'close', clientId: 'c1' });
  assert.deepEqual(await promise, { type: 'open', clientId: 'c1' });
  assert.equal(seen.length, 3);
  assert.deepEqual(seen.map((e) => e.type), ['open', 'message', 'close']);
});

test('exec() without onProgress still resolves with the first of several results', async () => {
  const webserver = loadPlugin();
  const promise = webserver.exec('onRequest');
  calls[0].success('first');
  calls[0].success('second');
  assert.equal(await promise, 'first');
});
