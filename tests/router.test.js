'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const Router = require('../www/router.js');

function req(method, path, extras) {
  return Object.assign({ requestId: 't', method, path, query: '', headers: {}, body: '' }, extras);
}

test('matches method and exact path', () => {
  const router = new Router();
  router.get('/hello', () => ({ status: 200, body: 'hi' }));
  assert.equal(router.dispatch(req('GET', '/hello')).body, 'hi');
});

test('Router() works without new and is chainable', () => {
  const router = Router()
    .get('/a', () => ({ status: 200, body: 'a' }))
    .post('/b', () => ({ status: 200, body: 'b' }));
  assert.equal(router.dispatch(req('POST', '/b')).body, 'b');
});

test('extracts path params', () => {
  const router = new Router();
  let seen;
  router.post('/api/v1/devices/:id/message', (r) => { seen = r.params; return { status: 202 }; });
  router.dispatch(req('POST', '/api/v1/devices/ps-42/message'));
  assert.deepEqual(seen, { id: 'ps-42' });
});

test('decodes URI-encoded path params', () => {
  const router = new Router();
  let seen;
  router.get('/devices/:id', (r) => { seen = r.params.id; return { status: 200 }; });
  router.dispatch(req('GET', '/devices/a%20b'));
  assert.equal(seen, 'a b');
});

test('trailing * collects the rest of the path', () => {
  const router = new Router();
  let seen;
  router.get('/static/*', (r) => { seen = r.params.wildcard; return { status: 200 }; });
  router.dispatch(req('GET', '/static/css/site.css'));
  assert.equal(seen, 'css/site.css');
});

test('parses query into queryParams', () => {
  const router = new Router();
  let seen;
  router.get('/search', (r) => { seen = r.queryParams; return { status: 200 }; });
  router.dispatch(req('GET', '/search', { query: 'q=hello+world&limit=5&flag' }));
  assert.deepEqual(seen, { q: 'hello world', limit: '5', flag: '' });
});

test('req.json() parses the body', () => {
  const router = new Router();
  let seen;
  router.post('/data', (r) => { seen = r.json(); return { status: 200 }; });
  router.dispatch(req('POST', '/data', { body: '{"a":1}' }));
  assert.deepEqual(seen, { a: 1 });
});

test('req.json() returns null for an empty body', () => {
  const router = new Router();
  let seen = 'unset';
  router.post('/data', (r) => { seen = r.json(); return { status: 200 }; });
  router.dispatch(req('POST', '/data'));
  assert.equal(seen, null);
});

test('unmatched path returns default 404', () => {
  const router = new Router();
  router.get('/hello', () => ({ status: 200 }));
  const res = router.dispatch(req('GET', '/nope'));
  assert.equal(res.status, 404);
});

test('method mismatch returns 404', () => {
  const router = new Router();
  router.get('/hello', () => ({ status: 200 }));
  assert.equal(router.dispatch(req('POST', '/hello')).status, 404);
});

test('partial path does not match', () => {
  const router = new Router();
  router.get('/a/b', () => ({ status: 200 }));
  assert.equal(router.dispatch(req('GET', '/a')).status, 404);
  assert.equal(router.dispatch(req('GET', '/a/b/c')).status, 404);
});

test('custom notFound handler', () => {
  const router = new Router();
  router.notFound((r) => ({ status: 404, body: 'no ' + r.path }));
  assert.equal(router.dispatch(req('GET', '/x')).body, 'no /x');
});

test('any() matches every method', () => {
  const router = new Router();
  router.any('/ping', () => ({ status: 200, body: 'pong' }));
  assert.equal(router.dispatch(req('GET', '/ping')).body, 'pong');
  assert.equal(router.dispatch(req('DELETE', '/ping')).body, 'pong');
});

test('routes are tried in registration order', () => {
  const router = new Router();
  router.get('/items/special', () => ({ status: 200, body: 'special' }));
  router.get('/items/:id', () => ({ status: 200, body: 'generic' }));
  assert.equal(router.dispatch(req('GET', '/items/special')).body, 'special');
  assert.equal(router.dispatch(req('GET', '/items/7')).body, 'generic');
});

test('async handler result resolves through dispatch', async () => {
  const router = new Router();
  router.get('/async', async () => ({ status: 200, body: 'later' }));
  const res = await router.dispatch(req('GET', '/async'));
  assert.equal(res.body, 'later');
});

test('throwing handler yields 500', () => {
  const router = new Router();
  router.get('/boom', () => { throw new Error('kaput'); });
  const res = router.dispatch(req('GET', '/boom'));
  assert.equal(res.status, 500);
  assert.match(res.body, /kaput/);
});

test('rejecting handler yields 500', async () => {
  const router = new Router();
  router.get('/boom', async () => { throw new Error('async kaput'); });
  const res = await router.dispatch(req('GET', '/boom'));
  assert.equal(res.status, 500);
  assert.match(res.body, /async kaput/);
});

test('dispatch works detached from the router instance', () => {
  const router = new Router();
  router.get('/hello', () => ({ status: 200, body: 'hi' }));
  const dispatch = router.dispatch;
  assert.equal(dispatch(req('GET', '/hello')).body, 'hi');
});

test('cors: OPTIONS preflight is answered automatically', () => {
  const router = new Router({ cors: true });
  const res = router.dispatch(req('OPTIONS', '/anything', {
    headers: { 'access-control-request-headers': 'x-api-key' }
  }));
  assert.equal(res.status, 204);
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
  assert.equal(res.headers['Access-Control-Allow-Headers'], 'x-api-key');
});

test('cors: responses get Access-Control-Allow-Origin', () => {
  const router = new Router({ cors: true });
  router.get('/hello', () => ({ status: 200, body: 'hi' }));
  const res = router.dispatch(req('GET', '/hello'));
  assert.equal(res.headers['Access-Control-Allow-Origin'], '*');
});

test('cors: an explicit Access-Control-Allow-Origin is kept', () => {
  const router = new Router({ cors: true });
  router.get('/hello', () => ({ status: 200, headers: { 'access-control-allow-origin': 'http://one.local' }, body: 'hi' }));
  const res = router.dispatch(req('GET', '/hello'));
  assert.equal(res.headers['access-control-allow-origin'], 'http://one.local');
  assert.equal(res.headers['Access-Control-Allow-Origin'], undefined);
});

test('without cors, OPTIONS falls through to routes', () => {
  const router = new Router();
  router.options('/hello', () => ({ status: 200, body: 'opt' }));
  assert.equal(router.dispatch(req('OPTIONS', '/hello')).body, 'opt');
});
