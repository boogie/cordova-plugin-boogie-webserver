// cordova-plugin-boogie-webserver — JS bridge to the native local HTTP server plugin.
//
// Exposes a small Promise-based object `boogieWebserver`. The native side (NanoHTTPD on
// Android, GCDWebServer on iOS) holds each incoming HTTP request open until JavaScript
// answers it — either by returning a response object from the onRequest handler (sync
// or async), or by calling request.respond() manually. Unanswered requests get a 504
// after the configured timeout.

var exec = require('cordova/exec');
var SERVICE = 'WebserverPlugin';

function callNative(action, args) {
  return new Promise(function (resolve, reject) {
    exec(resolve, reject, SERVICE, action, args);
  });
}

// Normalize a response before it crosses the bridge: default status 200, header values
// coerced to strings, and a non-string body is JSON-stringified (with an
// application/json Content-Type unless one was set explicitly).
function normalizeResponse(response) {
  response = response || {};
  var headers = {};
  var hasContentType = false;
  if (response.headers) {
    for (var key in response.headers) {
      if (Object.prototype.hasOwnProperty.call(response.headers, key)) {
        headers[key] = String(response.headers[key]);
        if (key.toLowerCase() === 'content-type') hasContentType = true;
      }
    }
  }
  var body = response.body == null ? '' : response.body;
  if (typeof body !== 'string') {
    body = JSON.stringify(body);
    if (!hasContentType) headers['Content-Type'] = 'application/json';
  }
  return {
    status: typeof response.status === 'number' ? response.status : 200,
    headers: headers,
    body: body
  };
}

// Wrap the raw request coming from native: adds respond(), valid exactly once.
function wrapRequest(raw) {
  raw._responded = false;
  raw.respond = function (response) {
    if (raw._responded) {
      return Promise.reject(new Error('boogieWebserver: response already sent for request ' + raw.requestId));
    }
    raw._responded = true;
    return boogieWebserver.sendResponse(raw.requestId, response);
  };
  return raw;
}

function dispatchToHandler(handler, req) {
  var result;
  try {
    result = handler(req);
  } catch (e) {
    if (!req._responded) req.respond({ status: 500, body: String((e && e.message) || e) });
    return;
  }
  if (result && typeof result.then === 'function') {
    result.then(function (response) {
      if (response && !req._responded) req.respond(response);
    }, function (e) {
      if (!req._responded) req.respond({ status: 500, body: String((e && e.message) || e) });
    });
  } else if (result && !req._responded) {
    req.respond(result);
  }
}

var boogieWebserver = {
  // Start the server. Accepts {port, timeout} (or a bare port number; timeout is per
  // request, in ms). Resolves {ip, port, url} — url is the LAN address other devices
  // can reach. Rejects if the server is already running or the port is taken.
  start: function (options) {
    if (typeof options === 'number') options = { port: options };
    options = options || {};
    return callNative('start', [{
      port: typeof options.port === 'number' ? options.port : 8080,
      timeout: typeof options.timeout === 'number' ? options.timeout : 30000
    }]);
  },

  // Stop the server. Idempotent: resolves even if the server is not running. Pending
  // (unanswered) requests are answered with a 503 so clients don't hang.
  stop: function () {
    return callNative('stop', []);
  },

  isRunning: function () {
    return callNative('isRunning', []).then(function (running) { return !!running; });
  },

  // Register THE request handler (a single one; calling again replaces it). The
  // handler receives {requestId, method, path, query, headers, body, remoteAddress,
  // respond}. Answer by returning a response object — {status, headers, body} — or a
  // Promise of one, or by calling request.respond(response) yourself. A thrown error
  // or rejected Promise answers 500.
  onRequest: function (handler) {
    exec(function (raw) {
      dispatchToHandler(handler, wrapRequest(raw));
    }, null, SERVICE, 'onRequest', []);
  },

  // Low-level: answer a pending request by id. respond() and returned response
  // objects go through this.
  sendResponse: function (requestId, response) {
    return callNative('sendResponse', [requestId, normalizeResponse(response)]);
  }
};

module.exports = boogieWebserver;
