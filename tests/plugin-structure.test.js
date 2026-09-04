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

const java = fs.readFileSync(path.join(root, 'src', 'android', 'WebserverPlugin.java'), 'utf8');
const objc = fs.readFileSync(path.join(root, 'src', 'ios', 'WebserverPlugin.m'), 'utf8');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');

test('native ping path and version constants stay in sync', () => {
  assert.equal(java.match(/PING_PATH = "([^"]+)"/)[1], '/__boogie/ping');
  assert.equal(objc.match(/kPingPath = @"([^"]+)"/)[1], '/__boogie/ping');
  assert.equal(java.match(/PLUGIN_VERSION = "([^"]+)"/)[1], pluginVersion);
  assert.equal(objc.match(/kPluginVersion = @"([^"]+)"/)[1], pluginVersion);
});

test('every version literal agrees with plugin.xml', () => {
  assert.equal(bridgeJs.match(/var VERSION = '([^']+)'/)[1], pluginVersion, 'www/webserver.js VERSION');
  assert.equal(java.match(/PLUGIN_VERSION = "([^"]+)"/)[1], pluginVersion, 'Android PLUGIN_VERSION');
  assert.equal(objc.match(/kPluginVersion = @"([^"]+)"/)[1], pluginVersion, 'iOS kPluginVersion');
  assert.equal(readme.match(/"version": "([^"]+)"/)[1], pluginVersion, 'README ping example');
});

test('plugin id literals agree with plugin.xml', () => {
  assert.equal(bridgeJs.match(/var PLUGIN_ID = '([^']+)'/)[1], pluginId);
  assert.equal(java.match(/PLUGIN_ID = "([^"]+)"/)[1], pluginId);
  assert.equal(objc.match(/kPluginId = @"([^"]+)"/)[1], pluginId);
});

// Every action the JS bridge names must exist natively. The raw exec() passthrough
// sends a variable action, so it is naturally outside this closed set.
test('native sources define the actions the JS bridge calls', () => {
  const actions = [
    ...bridgeJs.matchAll(/callNative\('(\w+)'/g),
    ...bridgeJs.matchAll(/SERVICE, '(\w+)'/g)
  ].map((m) => m[1]);
  assert.ok(actions.includes('start') && actions.includes('sendResponse'), 'sanity: actions extracted');
  assert.ok(actions.includes('describe'), 'sanity: the JS bridge calls describe');
  for (const action of actions) {
    assert.ok(java.includes(`case "${action}"`), `Android is missing action: ${action}`);
    assert.ok(objc.includes(`- (void)${action}:`), `iOS is missing action: ${action}`);
  }
});

test('both platforms dispatch describe', () => {
  assert.ok(java.includes('case "describe"'), 'Android execute() has no describe branch');
  assert.ok(objc.includes('- (void)describe:(CDVInvokedUrlCommand*)command'), 'iOS has no describe: method');
});

// The "actions" list describe answers must be exactly what the native half
// dispatches, sorted, describe included.
test('Android ACTIONS lists every dispatched action, sorted', () => {
  const dispatched = [...java.matchAll(/case "(\w+)":/g)].map((m) => m[1]);
  const listed = [...java.match(/ACTIONS = \{([^}]*)\}/)[1].matchAll(/"(\w+)"/g)].map((m) => m[1]);
  assert.ok(dispatched.includes('describe'));
  assert.deepEqual(listed, [...listed].sort(), 'ACTIONS is not sorted');
  assert.deepEqual(listed, [...new Set(dispatched)].sort());
});

test('iOS describe lists every dispatched action, sorted', () => {
  const dispatched = [...objc.matchAll(/^- \(void\)(\w+):\(CDVInvokedUrlCommand\*\)command/gm)].map((m) => m[1]);
  const listed = [...objc.match(/NSArray\* actions = @\[([^\]]*)\]/)[1].matchAll(/@"(\w+)"/g)].map((m) => m[1]);
  assert.ok(dispatched.includes('describe'));
  assert.deepEqual(listed, [...listed].sort(), 'actions is not sorted');
  assert.deepEqual(listed, [...new Set(dispatched)].sort());
});

// The foreground service only works if the manifest knows it: the <service> with
// its type, and the permissions Android 14 checks at startForeground().
test('plugin.xml declares the foreground service and its permissions', () => {
  const app = pluginXml.match(/<config-file target="AndroidManifest.xml" parent="\/manifest\/application">([\s\S]*?)<\/config-file>/);
  assert.ok(app, 'no /manifest/application config-file');
  assert.match(app[1], /<service android:name="hu\.barthazi\.webserver\.WebserverForegroundService"/);
  assert.match(app[1], /android:foregroundServiceType="dataSync"/);
  assert.match(app[1], /android:exported="false"/);
  const manifest = pluginXml.match(/<config-file target="AndroidManifest.xml" parent="\/manifest">([\s\S]*?)<\/config-file>/);
  assert.ok(manifest, 'no /manifest config-file');
  for (const p of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'POST_NOTIFICATIONS', 'CHANGE_WIFI_MULTICAST_STATE']) {
    assert.ok(manifest[1].includes(`android.permission.${p}`), `missing permission ${p}`);
  }
  assert.ok(fs.existsSync(path.join(root, 'src', 'android', 'WebserverForegroundService.java')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'android', 'MdnsHostResponder.java')));
});

test('both platforms read the foreground and hostname start options', () => {
  assert.ok(java.includes('options.opt("foreground")'), 'Android ignores foreground');
  assert.ok(java.includes('options.optString("hostname"'), 'Android ignores hostname');
  assert.ok(objc.includes('options[@"foreground"]'), 'iOS ignores foreground');
  assert.ok(objc.includes('options[@"hostname"]'), 'iOS ignores hostname');
  for (const src of [java, objc]) {
    for (const feature of ['foreground', 'foregroundKind', 'hostname']) {
      assert.ok(src.includes(`"${feature}"`), `describe does not report ${feature}`);
    }
  }
});

test('the iOS header declares every dispatched method', () => {
  const header = fs.readFileSync(path.join(root, 'src', 'ios', 'WebserverPlugin.h'), 'utf8');
  const dispatched = [...objc.matchAll(/^- \(void\)(\w+):\(CDVInvokedUrlCommand\*\)command/gm)].map((m) => m[1]);
  for (const action of dispatched) {
    assert.ok(header.includes(`- (void)${action}:(CDVInvokedUrlCommand*)command;`), `header is missing ${action}:`);
  }
});
