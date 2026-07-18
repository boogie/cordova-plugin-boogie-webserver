// Consistency checks between plugin.xml, package.json, and the JS bridge — the things
// that silently break a Cordova plugin when they drift apart.
'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pluginXml = fs.readFileSync(path.join(root, 'plugin.xml'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const bridgeJs = fs.readFileSync(path.join(root, 'www', 'webserver.js'), 'utf8');

const pluginTag = pluginXml.match(/<plugin\b([^>]*)>/)[1];
const pluginId = pluginTag.match(/\bid="([^"]+)"/)[1];
const pluginVersion = pluginTag.match(/\bversion="([^"]+)"/)[1];

test('plugin id matches package.json name and cordova id', () => {
  assert.equal(pluginId, pkg.name);
  assert.equal(pluginId, pkg.cordova.id);
});

test('plugin.xml and package.json versions match', () => {
  assert.equal(pluginVersion, pkg.version);
});

test('every file referenced by plugin.xml exists', () => {
  const refs = [...pluginXml.matchAll(/<(?:js-module|source-file|header-file)\s[^>]*src="([^"]+)"/g)]
    .map((m) => m[1]);
  assert.ok(refs.length >= 4, `expected at least 4 file references, got ${refs.length}`);
  for (const ref of refs) {
    assert.ok(fs.existsSync(path.join(root, ref)), `missing file referenced by plugin.xml: ${ref}`);
  }
});

test('native feature names match the SERVICE used by the JS bridge', () => {
  const service = bridgeJs.match(/var SERVICE = '([^']+)'/)[1];
  const features = [...pluginXml.matchAll(/<feature name="([^"]+)">/g)].map((m) => m[1]);
  assert.equal(features.length, 2, 'expected one <feature> per platform');
  for (const feature of features) {
    assert.equal(feature, service);
  }
});

test('the JS module clobbers the boogieWebserver global', () => {
  assert.equal(pluginXml.match(/<clobbers target="([^"]+)"/)[1], 'boogieWebserver');
});

test('native ping path and version constants stay in sync', () => {
  const java = fs.readFileSync(path.join(root, 'src', 'android', 'WebserverPlugin.java'), 'utf8');
  const objc = fs.readFileSync(path.join(root, 'src', 'ios', 'WebserverPlugin.m'), 'utf8');
  assert.equal(java.match(/PING_PATH = "([^"]+)"/)[1], '/__boogie/ping');
  assert.equal(objc.match(/kPingPath = @"([^"]+)"/)[1], '/__boogie/ping');
  assert.equal(java.match(/PLUGIN_VERSION = "([^"]+)"/)[1], pluginVersion);
  assert.equal(objc.match(/kPluginVersion = @"([^"]+)"/)[1], pluginVersion);
});

test('native sources define the actions the JS bridge calls', () => {
  const java = fs.readFileSync(path.join(root, 'src', 'android', 'WebserverPlugin.java'), 'utf8');
  const objc = fs.readFileSync(path.join(root, 'src', 'ios', 'WebserverPlugin.m'), 'utf8');
  const actions = [
    ...bridgeJs.matchAll(/callNative\('(\w+)'/g),
    ...bridgeJs.matchAll(/SERVICE, '(\w+)'/g)
  ].map((m) => m[1]);
  assert.ok(actions.includes('start') && actions.includes('sendResponse'), 'sanity: actions extracted');
  for (const action of actions) {
    assert.ok(java.includes(`case "${action}"`), `Android is missing action: ${action}`);
    assert.ok(objc.includes(`- (void)${action}:`), `iOS is missing action: ${action}`);
  }
});
