// Test helper: intercepts require('cordova/exec') so the www/ bridge can be unit
// tested under plain Node. Each recorded call exposes the success/error callbacks so
// tests can play the native side.
'use strict';

const Module = require('module');
const path = require('path');

const calls = [];

function execMock(success, error, service, action, args) {
  calls.push({ success, error, service, action, args });
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'cordova/exec') return execMock;
  return originalLoad.apply(this, arguments);
};

const PLUGIN_PATH = path.join(__dirname, '..', 'www', 'webserver.js');

// Returns a freshly loaded plugin module with an empty call log.
function loadPlugin() {
  delete require.cache[PLUGIN_PATH];
  calls.length = 0;
  return require(PLUGIN_PATH);
}

// Waits until promise reactions queued by the code under test have run.
function flushAsync() {
  return new Promise((resolve) => setImmediate(resolve));
}

module.exports = { loadPlugin, calls, flushAsync };
