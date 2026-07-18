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
  assert.deepEqual(calls[0].args, [{ port: 8080, timeout: 30000 }]);

  const nativeResult = { ip: '192.168.1.10', port: 8080, url: 'http://192.168.1.10:8080' };
  calls[0].success(nativeResult);
  assert.deepEqual(await promise, nativeResult);
});

test('start(port) accepts a bare port number', () => {
  const webserver = loadPlugin();
  webserver.start(1234);
  assert.deepEqual(calls[0].args, [{ port: 1234, timeout: 30000 }]);
});

test('start({port, timeout}) passes options through', () => {
  const webserver = loadPlugin();
  webserver.start({ port: 9000, timeout: 5000 });
  assert.deepEqual(calls[0].args, [{ port: 9000, timeout: 5000 }]);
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
