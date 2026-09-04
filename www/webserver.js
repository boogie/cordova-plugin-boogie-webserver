// cordova-plugin-boogie-webserver — JS bridge to the native local HTTP server plugin.
//
// Exposes a small Promise-based object `boogieWebserver`. The native side (NanoHTTPD on
// Android, GCDWebServer on iOS) holds each incoming HTTP request open until JavaScript
// answers it — either by returning a response object from the onRequest handler (sync
// or async), or by calling request.respond() manually. Unanswered requests get a 504
// after the configured timeout.

var exec = require('cordova/exec');
var Router = require('./router');
var SERVICE = 'WebserverPlugin';
var PLUGIN_ID = 'cordova-plugin-boogie-webserver';
// Kept in sync with plugin.xml by tests/plugin-structure.test.js.
var VERSION = '1.5.0';

function callNative(action, args) {
  return new Promise(function (resolve, reject) {
    exec(resolve, reject, SERVICE, action, args);
  });
}

// The native error payload as an Error message: the string itself, its .message, or
// its JSON.
function nativeErrorMessage(err) {
  if (typeof err === 'string') return err;
  if (err && typeof err.message === 'string') return err.message;
  var json;
  try { json = JSON.stringify(err); } catch (e) { /* circular: fall through */ }
  return json === undefined ? String(err) : json;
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

// One wrapper object per WebSocket client, shared across open/message/close events so
// handlers can key state off the object identity.
var wsClientCache = {};

function makeWsClient(event) {
  var client = wsClientCache[event.clientId];
  if (!client) {
    client = {
      clientId: event.clientId,
      path: event.path || '',
      query: event.query || '',
      remoteAddress: event.remoteAddress || '',
      send: function (data) { return boogieWebserver.wsSend(client.clientId, data); },
      close: function (code, reason) { return boogieWebserver.wsClose(client.clientId, code, reason); }
    };
    wsClientCache[event.clientId] = client;
  }
  return client;
}

var boogieWebserver = {
  // Start the server. Accepts {port, timeout, websocket, wsPort, advertise, ping,
  // static} (or a bare port number). timeout is per request, in ms. websocket:true
  // also starts a WebSocket server on wsPort (default port+1). advertise: true or a
  // name string registers the server via mDNS/Bonjour (_http._tcp) so LAN clients
  // can find it. The native side answers GET /__boogie/ping itself (health check
  // that works even before onRequest is registered); ping:false disables it.
  // static: {root, index, fallback, exclude} serves a directory natively (binary-
  // safe, never touches the JS bridge): root is an app-bundle-relative path (e.g.
  // 'www/remote-ui') or an absolute/file:// path; index defaults to 'index.html';
  // fallback (e.g. 'index.html') enables SPA-style fallback for extension-less GET
  // paths outside the exclude prefixes (default ['/api']). Precedence per request:
  // ping -> existing static file (GET) -> the JS onRequest handler.
  // foreground: true or {title, text} keeps the server answering while the app is
  // in the background: on Android a foreground service with that notification (the
  // process would be frozen otherwise), on iOS a background task for the grace
  // period the system grants (longer needs the app's own UIBackgroundModes).
  // hostname: 'peeksmith' publishes <hostname>.local for this device over mDNS, so
  // http://peeksmith.local:<port>/ resolves on the LAN; letters, digits and dashes,
  // '.local' may be included or not. Resolves {ip, port, url, foreground} plus
  // {wsPort, wsUrl} when websocket is enabled and {hostname, hostUrl} when the host
  // name was published. Rejects if the server is already running or a port is
  // taken.
  start: function (options) {
    if (typeof options === 'number') options = { port: options };
    options = options || {};
    var payload = {
      port: typeof options.port === 'number' ? options.port : 8080,
      timeout: typeof options.timeout === 'number' ? options.timeout : 30000,
      websocket: !!options.websocket,
      ping: options.ping !== false
    };
    if (payload.websocket) {
      payload.wsPort = typeof options.wsPort === 'number' ? options.wsPort : payload.port + 1;
    }
    if (options.advertise) {
      payload.advertise = options.advertise === true ? 'boogie-webserver' : String(options.advertise);
    }
    if (options.foreground) {
      var fg = options.foreground;
      payload.foreground = (typeof fg === 'object') ? {
        title: typeof fg.title === 'string' ? fg.title : '',
        text: typeof fg.text === 'string' ? fg.text : ''
      } : {};
    }
    if (typeof options.hostname === 'string' && options.hostname.trim()) {
      payload.hostname = options.hostname.trim();
    }
    if (options.static && typeof options.static.root === 'string') {
      payload.static = {
        root: options.static.root,
        index: typeof options.static.index === 'string' ? options.static.index : 'index.html',
        fallback: typeof options.static.fallback === 'string' ? options.static.fallback : null,
        exclude: Array.isArray(options.static.exclude) ? options.static.exclude.map(String) : ['/api']
      };
    }
    return callNative('start', [payload]);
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
  },

  // Register WebSocket handlers: {open(client), message(client, data, {binary}),
  // close(client, code, reason), error(message)} — all optional; calling again
  // replaces them. client is {clientId, path, query, remoteAddress, send, close} and
  // keeps its identity across events. Binary frames arrive base64-encoded with
  // binary: true.
  onWebSocket: function (handlers) {
    handlers = handlers || {};
    exec(function (event) {
      if (event.type === 'error') {
        if (handlers.error) handlers.error(event.message);
        return;
      }
      var client = makeWsClient(event);
      if (event.type === 'open') {
        if (handlers.open) handlers.open(client);
      } else if (event.type === 'message') {
        if (handlers.message) handlers.message(client, event.data, { binary: !!event.binary });
      } else if (event.type === 'close') {
        delete wsClientCache[event.clientId];
        if (handlers.close) handlers.close(client, event.code, event.reason);
      }
    }, null, SERVICE, 'onWebSocketEvent', []);
  },

  // Send to one client. Non-string data is JSON-stringified.
  wsSend: function (clientId, data) {
    return callNative('wsSend', [clientId, typeof data === 'string' ? data : JSON.stringify(data)]);
  },

  // Send to every connected client. Resolves the number of clients reached.
  wsBroadcast: function (data) {
    return callNative('wsBroadcast', [typeof data === 'string' ? data : JSON.stringify(data)]);
  },

  wsClose: function (clientId, code, reason) {
    return callNative('wsClose', [clientId, typeof code === 'number' ? code : 1000, reason || '']);
  },

  // Resolves [{clientId, path, query, remoteAddress}] for the connected clients.
  wsClients: function () {
    return callNative('wsClients', []);
  },

  // Bridge contract v1. Resolves what the native half is and can do:
  // {id, version, platform, api, actions, features} — cheap, side-effect free, never
  // rejects. features is {websocket, bonjour, static, ping} (compile-time facts).
  describe: function () {
    return callNative('describe', []);
  },

  // Escape hatch: raw cordova.exec against this plugin's native service, for app
  // code that needs a native action this (frozen) bridge does not expose. Bypasses
  // the bridge entirely — no argument normalisation, no request/client bookkeeping;
  // args cross as given. If onProgress is a function, every native success callback
  // is passed to it (keepCallback streams) and the Promise resolves with the FIRST
  // result. Rejects with an Error whose message is the native error string (or its
  // .message, or its JSON) and whose .native is the raw payload.
  exec: function (action, args, onProgress) {
    return new Promise(function (resolve, reject) {
      var settled = false;
      exec(function (result) {
        if (typeof onProgress === 'function') onProgress(result);
        if (!settled) {
          settled = true;
          resolve(result);
        }
      }, function (err) {
        var error = new Error(nativeErrorMessage(err));
        error.native = err;
        reject(error);
      }, SERVICE, action, args || []);
    });
  },

  Router: Router
};

// Identity constants, read-only: the plugin id, this bridge's version (== plugin.xml)
// and the native service name exec() talks to.
Object.defineProperties(boogieWebserver, {
  ID: { value: PLUGIN_ID, enumerable: true },
  VERSION: { value: VERSION, enumerable: true },
  SERVICE: { value: SERVICE, enumerable: true }
});

module.exports = boogieWebserver;
