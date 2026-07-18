// cordova-plugin-boogie-webserver — tiny Express-style router for the onRequest handler.
//
//   var router = new boogieWebserver.Router({ cors: true });
//   router.get('/api/v1/devices', function (req) { return { status: 200, body: devices }; });
//   router.post('/api/v1/devices/:id/message', async (req) => {
//     await send(req.params.id, req.json());
//     return { status: 202, body: { ok: true } };
//   });
//   boogieWebserver.onRequest(router.dispatch);
//
// dispatch() follows the onRequest contract: it returns a response object (or a
// Promise of one), so it plugs straight into the auto-respond flow. Handlers get
// req.params (path params), req.queryParams (parsed query) and req.json() on top of
// the plain request.

function parseQuery(query) {
  var params = {};
  if (!query) return params;
  var pairs = query.split('&');
  for (var i = 0; i < pairs.length; i++) {
    if (!pairs[i]) continue;
    var idx = pairs[i].indexOf('=');
    var key = idx === -1 ? pairs[i] : pairs[i].slice(0, idx);
    var value = idx === -1 ? '' : pairs[i].slice(idx + 1);
    try {
      params[decodeURIComponent(key)] = decodeURIComponent(value.replace(/\+/g, ' '));
    } catch (e) {
      params[key] = value;
    }
  }
  return params;
}

// '/devices/:id/message' -> segment list; ':name' captures, a trailing '*' swallows
// the rest into params.wildcard. Returns the params object on match, null otherwise.
function matchPath(segments, path) {
  var actual = path.split('/').filter(Boolean);
  var params = {};
  for (var i = 0; i < segments.length; i++) {
    var seg = segments[i];
    if (seg === '*') {
      params.wildcard = actual.slice(i).join('/');
      return params;
    }
    if (i >= actual.length) return null;
    if (seg.charAt(0) === ':') {
      try {
        params[seg.slice(1)] = decodeURIComponent(actual[i]);
      } catch (e) {
        params[seg.slice(1)] = actual[i];
      }
    } else if (seg !== actual[i]) {
      return null;
    }
  }
  return actual.length === segments.length ? params : null;
}

function Router(options) {
  if (!(this instanceof Router)) return new Router(options);
  options = options || {};
  this._cors = !!options.cors;
  this._routes = [];
  this._notFound = null;
  // Bound so `boogieWebserver.onRequest(router.dispatch)` works detached.
  this.dispatch = this.dispatch.bind(this);
}

['get', 'post', 'put', 'delete', 'patch', 'options', 'head'].forEach(function (method) {
  Router.prototype[method] = function (pattern, handler) {
    return this._add(method.toUpperCase(), pattern, handler);
  };
});

Router.prototype.any = function (pattern, handler) {
  return this._add('*', pattern, handler);
};

Router.prototype._add = function (method, pattern, handler) {
  this._routes.push({
    method: method,
    segments: pattern.split('/').filter(Boolean),
    handler: handler
  });
  return this;
};

Router.prototype.notFound = function (handler) {
  this._notFound = handler;
  return this;
};

Router.prototype.dispatch = function (req) {
  req.queryParams = parseQuery(req.query);
  req.json = function () { return req.body ? JSON.parse(req.body) : null; };

  if (this._cors && req.method === 'OPTIONS') {
    var requestedHeaders = (req.headers &&
      (req.headers['access-control-request-headers'] || req.headers['Access-Control-Request-Headers'])) || 'Content-Type';
    return this._decorate({
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, PATCH, OPTIONS',
        'Access-Control-Allow-Headers': requestedHeaders
      },
      body: ''
    });
  }

  for (var i = 0; i < this._routes.length; i++) {
    var route = this._routes[i];
    if (route.method !== '*' && route.method !== req.method) continue;
    var params = matchPath(route.segments, req.path);
    if (!params) continue;
    req.params = params;
    return this._invoke(route.handler, req);
  }

  if (this._notFound) {
    return this._invoke(this._notFound, req);
  }
  return this._decorate({ status: 404, body: 'Not found' });
};

Router.prototype._invoke = function (handler, req) {
  var self = this;
  var result;
  try {
    result = handler(req);
  } catch (e) {
    return this._decorate({ status: 500, body: String((e && e.message) || e) });
  }
  if (result && typeof result.then === 'function') {
    return result.then(function (response) {
      return response ? self._decorate(response) : response;
    }, function (e) {
      return self._decorate({ status: 500, body: String((e && e.message) || e) });
    });
  }
  return result ? this._decorate(result) : result;
};

Router.prototype._decorate = function (response) {
  if (this._cors && response && typeof response === 'object') {
    response.headers = response.headers || {};
    var hasOrigin = false;
    for (var key in response.headers) {
      if (key.toLowerCase() === 'access-control-allow-origin') hasOrigin = true;
    }
    if (!hasOrigin) response.headers['Access-Control-Allow-Origin'] = '*';
  }
  return response;
};

module.exports = Router;
