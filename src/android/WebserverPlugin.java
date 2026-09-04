package hu.barthazi.webserver;

import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.util.Log;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.util.Base64;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import fi.iki.elonen.NanoHTTPD;
import fi.iki.elonen.NanoHTTPD.IHTTPSession;
import fi.iki.elonen.NanoHTTPD.Response;
import fi.iki.elonen.NanoWSD;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

public class WebserverPlugin extends CordovaPlugin {

    // Kept in sync with plugin.xml by tests/plugin-structure.test.js.
    private static final String PLUGIN_ID = "cordova-plugin-boogie-webserver";
    private static final String PLUGIN_VERSION = "1.5.0";
    // Bridge contract version answered by "describe".
    private static final int BRIDGE_API = 1;
    // Every action execute() dispatches, sorted — plugin-structure.test.js checks it
    // against the switch below.
    private static final String[] ACTIONS = {
        "describe", "isRunning", "onRequest", "onWebSocketEvent", "sendResponse", "start",
        "stop", "wsBroadcast", "wsClients", "wsClose", "wsSend"
    };
    // Reserved path answered natively (health check) — never reaches the JS handler.
    private static final String PING_PATH = "/__boogie/ping";

    // Must stay under the socket read timeout the WS server is started with (5 s),
    // or idle WebSocket connections get reaped between frames.
    private static final long WS_PING_INTERVAL_MS = 3000;

    private static final Map<String, String> MIME_TYPES = new HashMap<>();
    static {
        MIME_TYPES.put("html", "text/html; charset=utf-8");
        MIME_TYPES.put("htm", "text/html; charset=utf-8");
        MIME_TYPES.put("js", "application/javascript");
        MIME_TYPES.put("mjs", "application/javascript");
        MIME_TYPES.put("css", "text/css");
        MIME_TYPES.put("json", "application/json");
        MIME_TYPES.put("map", "application/json");
        MIME_TYPES.put("xml", "application/xml");
        MIME_TYPES.put("txt", "text/plain; charset=utf-8");
        MIME_TYPES.put("png", "image/png");
        MIME_TYPES.put("jpg", "image/jpeg");
        MIME_TYPES.put("jpeg", "image/jpeg");
        MIME_TYPES.put("gif", "image/gif");
        MIME_TYPES.put("svg", "image/svg+xml");
        MIME_TYPES.put("webp", "image/webp");
        MIME_TYPES.put("ico", "image/x-icon");
        MIME_TYPES.put("woff", "font/woff");
        MIME_TYPES.put("woff2", "font/woff2");
        MIME_TYPES.put("ttf", "font/ttf");
        MIME_TYPES.put("otf", "font/otf");
        MIME_TYPES.put("mp3", "audio/mpeg");
        MIME_TYPES.put("mp4", "video/mp4");
        MIME_TYPES.put("webm", "video/webm");
        MIME_TYPES.put("wasm", "application/wasm");
        MIME_TYPES.put("pdf", "application/pdf");
        MIME_TYPES.put("webmanifest", "application/manifest+json");
    }

    private NanoHTTPD server;
    private int serverPort;
    private volatile boolean pingEnabled = true;
    private volatile StaticConfig staticConfig;
    private volatile long requestTimeoutMs = 30000;
    private volatile CallbackContext requestCallback;
    private final Map<String, PendingRequest> pendingRequests = new ConcurrentHashMap<>();

    private NanoWSD wsServer;
    private int wsPort;
    private volatile CallbackContext wsCallback;
    private final Map<String, WsClient> wsClients = new ConcurrentHashMap<>();
    private ScheduledExecutorService wsPinger;

    private NsdManager nsdManager;
    private NsdManager.RegistrationListener nsdListener;
    private static final String TAG = "BoogieWebserver";
    // start({foreground}) keeps the process alive with a foreground service.
    private boolean foregroundActive = false;
    // start({hostname}) answers mDNS for <hostname>.local.
    private MdnsHostResponder hostResponder;

    @Override
    public boolean execute(String action, JSONArray args, CallbackContext callbackContext) throws JSONException {
        switch (action) {
            case "start":
                JSONObject options = args.optJSONObject(0);
                startServer(options != null ? options : new JSONObject(), callbackContext);
                return true;
            case "stop":
                stopServerInternal();
                callbackContext.success("Server stopped");
                return true;
            case "onRequest":
                requestCallback = callbackContext;
                PluginResult pending = new PluginResult(PluginResult.Status.NO_RESULT);
                pending.setKeepCallback(true);
                callbackContext.sendPluginResult(pending);
                return true;
            case "sendResponse":
                sendResponse(args.getString(0), args.getJSONObject(1), callbackContext);
                return true;
            case "isRunning":
                callbackContext.sendPluginResult(new PluginResult(PluginResult.Status.OK, server != null));
                return true;
            case "onWebSocketEvent":
                wsCallback = callbackContext;
                PluginResult wsPending = new PluginResult(PluginResult.Status.NO_RESULT);
                wsPending.setKeepCallback(true);
                callbackContext.sendPluginResult(wsPending);
                return true;
            case "wsSend":
                wsSend(args.getString(0), args.getString(1), callbackContext);
                return true;
            case "wsBroadcast":
                wsBroadcast(args.getString(0), callbackContext);
                return true;
            case "wsClose":
                wsClose(args.getString(0), args.optInt(1, 1000), args.optString(2, ""), callbackContext);
                return true;
            case "wsClients":
                listWsClients(callbackContext);
                return true;
            case "describe":
                describe(callbackContext);
                return true;
            default:
                return false;
        }
    }

    // Bridge contract v1: cheap, side-effect free self-description — what this native
    // half is and can do, for app code newer than the frozen JS bridge. Reads only
    // compile-time constants; never touches the server. Never fails.
    private void describe(CallbackContext callback) {
        JSONObject envelope = new JSONObject();
        try {
            JSONObject features = new JSONObject();
            features.put("websocket", true);
            features.put("bonjour", true);
            features.put("static", true);
            features.put("ping", true);
            features.put("foreground", true);
            features.put("foregroundKind", "service");
            features.put("hostname", true);
            envelope.put("id", PLUGIN_ID);
            envelope.put("version", PLUGIN_VERSION);
            envelope.put("platform", "android");
            envelope.put("api", BRIDGE_API);
            envelope.put("actions", new JSONArray(Arrays.asList(ACTIONS)));
            envelope.put("features", features);
        } catch (JSONException ignored) {
            // Only null keys or NaN values throw; there are none.
        }
        callback.success(envelope);
    }

    private void startServer(JSONObject options, CallbackContext callback) {
        if (server != null) {
            callback.error("Server already running on port " + serverPort);
            return;
        }
        final int port = options.optInt("port", 8080);
        requestTimeoutMs = options.optLong("timeout", 30000);
        pingEnabled = options.optBoolean("ping", true);
        JSONObject staticOpts = options.optJSONObject("static");
        staticConfig = staticOpts != null ? StaticConfig.parse(staticOpts) : null;

        NanoHTTPD s = new NanoHTTPD(port) {
            @Override
            public Response serve(IHTTPSession session) {
                return handleRequest(session);
            }
        };
        try {
            s.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false);
        } catch (IOException e) {
            callback.error("Failed to start server on port " + port + ": " + e.getMessage());
            return;
        }
        server = s;
        serverPort = port;

        if (options.optBoolean("websocket", false)) {
            int wsPortWanted = options.optInt("wsPort", port + 1);
            wsPinger = Executors.newSingleThreadScheduledExecutor();
            NanoWSD ws = new NanoWSD(wsPortWanted) {
                @Override
                protected WebSocket openWebSocket(IHTTPSession handshake) {
                    return new WsClient(handshake);
                }

                @Override
                protected Response serveHttp(IHTTPSession session) {
                    return NanoHTTPD.newFixedLengthResponse(Response.Status.BAD_REQUEST,
                            "text/plain", "WebSocket endpoint - connect with a ws:// client");
                }
            };
            try {
                ws.start(NanoHTTPD.SOCKET_READ_TIMEOUT, false);
            } catch (IOException e) {
                stopServerInternal();
                callback.error("Failed to start WebSocket server on port " + wsPortWanted + ": " + e.getMessage());
                return;
            }
            wsServer = ws;
            wsPort = wsPortWanted;
        }

        String advertiseName = options.optString("advertise", "");
        if (!advertiseName.isEmpty()) {
            registerNsd(advertiseName, port);
        }

        String ip = getLocalIpAddress();

        // A host name of our own (http://<name>.local:<port>/). Best effort: the
        // server is up either way, the result just says whether the name is.
        String hostname = MdnsHostResponder.sanitize(options.optString("hostname", ""));
        if (hostname != null) {
            try {
                MdnsHostResponder responder = new MdnsHostResponder(cordova.getContext(), hostname, ipBytes(ip));
                responder.start();
                hostResponder = responder;
            } catch (Exception e) {
                Log.w(TAG, "host name " + hostname + ".local not published: " + e.getMessage());
                hostResponder = null;
            }
        }

        // foreground: true or {title, text} — see WebserverForegroundService.
        Object foreground = options.opt("foreground");
        if (foreground != null && !JSONObject.NULL.equals(foreground)
                && !(foreground instanceof Boolean && !((Boolean) foreground))) {
            JSONObject fg = foreground instanceof JSONObject ? (JSONObject) foreground : new JSONObject();
            String title = fg.optString("title", "");
            String text = fg.optString("text", "");
            if (text.isEmpty()) text = "http://" + ip + ":" + port;
            startForegroundService(title, text);
        }

        try {
            JSONObject result = new JSONObject();
            result.put("ip", ip);
            result.put("port", port);
            result.put("url", "http://" + ip + ":" + port);
            if (wsServer != null) {
                result.put("wsPort", wsPort);
                result.put("wsUrl", "ws://" + ip + ":" + wsPort);
            }
            if (hostResponder != null) {
                result.put("hostname", hostResponder.hostname() + ".local");
                result.put("hostUrl", "http://" + hostResponder.hostname() + ".local:" + port);
            }
            result.put("foreground", foregroundActive);
            callback.success(result);
        } catch (JSONException e) {
            callback.error("Failed to build start result: " + e.getMessage());
        }
    }

    // Runs on a NanoHTTPD client thread: forwards the request to JS, then blocks until
    // sendResponse() releases the latch or the timeout elapses.
    private Response handleRequest(IHTTPSession session) {
        if (pingEnabled && PING_PATH.equals(session.getUri())) {
            try {
                JSONObject info = new JSONObject();
                info.put("ok", true);
                info.put("plugin", PLUGIN_ID);
                info.put("version", PLUGIN_VERSION);
                info.put("handler", requestCallback != null);
                return NanoHTTPD.newFixedLengthResponse(Response.Status.OK, "application/json", info.toString());
            } catch (JSONException e) {
                return NanoHTTPD.newFixedLengthResponse(Response.Status.OK, "application/json", "{\"ok\":true}");
            }
        }

        StaticConfig config = staticConfig;
        if (config != null) {
            Response staticResponse = tryServeStatic(config, session);
            if (staticResponse != null) {
                return staticResponse;
            }
        }

        CallbackContext callback = requestCallback;
        if (callback == null) {
            return NanoHTTPD.newFixedLengthResponse(Response.Status.SERVICE_UNAVAILABLE,
                    "text/plain", "No JavaScript request handler registered");
        }

        String id = UUID.randomUUID().toString();
        JSONObject json;
        try {
            json = requestToJSON(session, id);
        } catch (JSONException e) {
            return NanoHTTPD.newFixedLengthResponse(Response.Status.INTERNAL_ERROR,
                    "text/plain", "Failed to serialize request: " + e.getMessage());
        }

        PendingRequest req = new PendingRequest();
        pendingRequests.put(id, req);

        PluginResult result = new PluginResult(PluginResult.Status.OK, json);
        result.setKeepCallback(true);
        callback.sendPluginResult(result);

        try {
            if (!req.latch.await(requestTimeoutMs, TimeUnit.MILLISECONDS)) {
                pendingRequests.remove(id);
                return NanoHTTPD.newFixedLengthResponse(statusFor(504, "Gateway Timeout"),
                        "text/plain", "Request timed out");
            }
        } catch (InterruptedException e) {
            pendingRequests.remove(id);
            Thread.currentThread().interrupt();
            return NanoHTTPD.newFixedLengthResponse(Response.Status.INTERNAL_ERROR,
                    "text/plain", "Interrupted while waiting for response");
        }

        JSONObject headers = req.headers;
        String body = req.body != null ? req.body : "";
        String mime = "text/plain; charset=utf-8";
        if (headers != null) {
            for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                String key = it.next();
                if ("content-type".equalsIgnoreCase(key)) {
                    mime = headers.optString(key, mime);
                }
            }
        }
        Response response = NanoHTTPD.newFixedLengthResponse(statusFor(req.status, ""), mime, body);
        if (headers != null) {
            for (Iterator<String> it = headers.keys(); it.hasNext(); ) {
                String key = it.next();
                if (!"content-type".equalsIgnoreCase(key)) {
                    response.addHeader(key, headers.optString(key, ""));
                }
            }
        }
        return response;
    }

    // Serves an existing file from the static root for GET requests; returns null to
    // fall through to the JS handler (never crosses the bridge, so binary is safe).
    private Response tryServeStatic(StaticConfig config, IHTTPSession session) {
        if (session.getMethod() != NanoHTTPD.Method.GET) {
            return null;
        }
        String path = session.getUri();
        if (path.contains("..")) {
            return null;
        }
        String rel = path.startsWith("/") ? path.substring(1) : path;
        if (rel.isEmpty() || path.endsWith("/")) {
            rel = rel + config.index;
        }
        Response response = serveStaticFile(config, rel);
        if (response != null) {
            return response;
        }
        if (!rel.endsWith(config.index)) {
            response = serveStaticFile(config, rel + "/" + config.index);
            if (response != null) {
                return response;
            }
        }
        // SPA fallback: extension-less GET paths outside the excluded prefixes.
        if (config.fallback != null && !config.isExcluded(path)) {
            int lastSlash = path.lastIndexOf('/');
            if (path.indexOf('.', lastSlash + 1) == -1) {
                return serveStaticFile(config, config.fallback);
            }
        }
        return null;
    }

    private Response serveStaticFile(StaticConfig config, String rel) {
        String mime = mimeFor(rel);
        if (config.assetBase != null) {
            try {
                InputStream in = cordova.getActivity().getAssets().open(config.assetBase + rel);
                return NanoHTTPD.newChunkedResponse(Response.Status.OK, mime, in);
            } catch (IOException e) {
                return null;
            }
        }
        File file = new File(config.fsBase, rel);
        try {
            if (!file.getCanonicalPath().startsWith(config.fsBase.getCanonicalPath())) {
                return null;
            }
        } catch (IOException e) {
            return null;
        }
        if (!file.isFile()) {
            return null;
        }
        try {
            return NanoHTTPD.newFixedLengthResponse(Response.Status.OK, mime,
                    new FileInputStream(file), file.length());
        } catch (IOException e) {
            return null;
        }
    }

    private static String mimeFor(String name) {
        int dot = name.lastIndexOf('.');
        String mime = dot == -1 ? null : MIME_TYPES.get(name.substring(dot + 1).toLowerCase());
        return mime != null ? mime : "application/octet-stream";
    }

    private void stopServerInternal() {
        staticConfig = null;
        unregisterNsd();
        stopHostResponder();
        stopForegroundService();
        if (wsServer != null) {
            wsServer.stop();
            wsServer = null;
        }
        if (wsPinger != null) {
            wsPinger.shutdownNow();
            wsPinger = null;
        }
        wsClients.clear();
        if (server != null) {
            server.stop();
            server = null;
        }
        for (PendingRequest req : pendingRequests.values()) {
            req.respond(503, null, "Server stopped");
        }
        pendingRequests.clear();
    }

    private void sendResponse(String requestId, JSONObject response, CallbackContext callback) {
        PendingRequest req = pendingRequests.remove(requestId);
        if (req == null) {
            callback.error("Unknown or expired requestId: " + requestId);
            return;
        }
        req.respond(response.optInt("status", 200), response.optJSONObject("headers"),
                response.optString("body", ""));
        callback.success("Response sent for " + requestId);
    }

    private void wsSend(String clientId, String data, CallbackContext callback) {
        WsClient client = wsClients.get(clientId);
        if (client == null) {
            callback.error("Unknown WebSocket clientId: " + clientId);
            return;
        }
        try {
            client.send(data);
            callback.success();
        } catch (IOException e) {
            callback.error("Failed to send: " + e.getMessage());
        }
    }

    private void wsBroadcast(String data, CallbackContext callback) {
        int sent = 0;
        for (WsClient client : wsClients.values()) {
            try {
                client.send(data);
                sent++;
            } catch (IOException ignored) {
            }
        }
        callback.success(sent);
    }

    private void wsClose(String clientId, int code, String reason, CallbackContext callback) {
        WsClient client = wsClients.get(clientId);
        if (client == null) {
            callback.error("Unknown WebSocket clientId: " + clientId);
            return;
        }
        try {
            NanoWSD.WebSocketFrame.CloseCode closeCode = NanoWSD.WebSocketFrame.CloseCode.find(code);
            client.close(closeCode != null ? closeCode : NanoWSD.WebSocketFrame.CloseCode.NormalClosure, reason, false);
            callback.success();
        } catch (IOException e) {
            callback.error("Failed to close: " + e.getMessage());
        }
    }

    private void listWsClients(CallbackContext callback) {
        JSONArray list = new JSONArray();
        try {
            for (WsClient client : wsClients.values()) {
                list.put(client.describe());
            }
        } catch (JSONException e) {
            callback.error(e.getMessage());
            return;
        }
        callback.success(list);
    }

    private void emitWsEvent(String type, WsClient client, JSONObject extra) {
        CallbackContext callback = wsCallback;
        if (callback == null) {
            return;
        }
        try {
            JSONObject event = client.describe();
            event.put("type", type);
            if (extra != null) {
                for (Iterator<String> it = extra.keys(); it.hasNext(); ) {
                    String key = it.next();
                    event.put(key, extra.get(key));
                }
            }
            PluginResult result = new PluginResult(PluginResult.Status.OK, event);
            result.setKeepCallback(true);
            callback.sendPluginResult(result);
        } catch (JSONException ignored) {
        }
    }

    private void registerNsd(String name, int port) {
        try {
            NsdServiceInfo info = new NsdServiceInfo();
            info.setServiceName(name);
            info.setServiceType("_http._tcp.");
            info.setPort(port);
            nsdManager = (NsdManager) cordova.getContext().getSystemService(Context.NSD_SERVICE);
            nsdListener = new NsdManager.RegistrationListener() {
                @Override
                public void onServiceRegistered(NsdServiceInfo serviceInfo) {
                }

                @Override
                public void onRegistrationFailed(NsdServiceInfo serviceInfo, int errorCode) {
                }

                @Override
                public void onServiceUnregistered(NsdServiceInfo serviceInfo) {
                }

                @Override
                public void onUnregistrationFailed(NsdServiceInfo serviceInfo, int errorCode) {
                }
            };
            nsdManager.registerService(info, NsdManager.PROTOCOL_DNS_SD, nsdListener);
        } catch (Exception ignored) {
            nsdListener = null;
        }
    }

    private void unregisterNsd() {
        if (nsdManager != null && nsdListener != null) {
            try {
                nsdManager.unregisterService(nsdListener);
            } catch (Exception ignored) {
            }
        }
        nsdListener = null;
    }

    @Override
    public void onReset() {
        // WebView navigated/reloaded: the JS callback ids are dead, so a running
        // server could only answer 504s. Stop it; the new page can start() again.
        stopServerInternal();
        requestCallback = null;
        wsCallback = null;
    }

    @Override
    public void onDestroy() {
        stopServerInternal();
        requestCallback = null;
        wsCallback = null;
    }

    // One connected WebSocket client. NanoWSD calls the onX hooks from its client
    // thread; pings keep the socket alive across the server's read timeout.
    private class WsClient extends NanoWSD.WebSocket {
        final String id = UUID.randomUUID().toString();
        private final String path;
        private final String query;
        private final String remoteAddress;
        private ScheduledFuture<?> pingTask;

        WsClient(IHTTPSession handshake) {
            super(handshake);
            this.path = handshake.getUri();
            this.query = handshake.getQueryParameterString() != null ? handshake.getQueryParameterString() : "";
            this.remoteAddress = handshake.getRemoteIpAddress();
        }

        JSONObject describe() throws JSONException {
            JSONObject obj = new JSONObject();
            obj.put("clientId", id);
            obj.put("path", path);
            obj.put("query", query);
            obj.put("remoteAddress", remoteAddress);
            return obj;
        }

        @Override
        protected void onOpen() {
            wsClients.put(id, this);
            ScheduledExecutorService pinger = wsPinger;
            if (pinger != null) {
                pingTask = pinger.scheduleWithFixedDelay(new Runnable() {
                    @Override
                    public void run() {
                        try {
                            ping(new byte[0]);
                        } catch (IOException e) {
                            // Dead socket; the read loop notices and fires onClose.
                        }
                    }
                }, WS_PING_INTERVAL_MS, WS_PING_INTERVAL_MS, TimeUnit.MILLISECONDS);
            }
            emitWsEvent("open", this, null);
        }

        @Override
        protected void onClose(NanoWSD.WebSocketFrame.CloseCode code, String reason, boolean initiatedByRemote) {
            if (pingTask != null) {
                pingTask.cancel(false);
            }
            wsClients.remove(id);
            JSONObject extra = new JSONObject();
            try {
                extra.put("code", code != null ? code.getValue() : 1005);
                extra.put("reason", reason != null ? reason : "");
            } catch (JSONException ignored) {
            }
            emitWsEvent("close", this, extra);
        }

        @Override
        protected void onMessage(NanoWSD.WebSocketFrame message) {
            JSONObject extra = new JSONObject();
            try {
                if (message.getOpCode() == NanoWSD.WebSocketFrame.OpCode.Binary) {
                    extra.put("data", Base64.encodeToString(message.getBinaryPayload(), Base64.NO_WRAP));
                    extra.put("binary", true);
                } else {
                    extra.put("data", message.getTextPayload());
                    extra.put("binary", false);
                }
            } catch (JSONException ignored) {
            }
            emitWsEvent("message", this, extra);
        }

        @Override
        protected void onPong(NanoWSD.WebSocketFrame pong) {
        }

        @Override
        protected void onException(IOException exception) {
        }
    }

    private static JSONObject requestToJSON(IHTTPSession session, String id) throws JSONException {
        String body = "";
        NanoHTTPD.Method method = session.getMethod();
        if (method == NanoHTTPD.Method.POST || method == NanoHTTPD.Method.PUT
                || method == NanoHTTPD.Method.PATCH || method == NanoHTTPD.Method.DELETE) {
            try {
                Map<String, String> files = new HashMap<>();
                session.parseBody(files);
                // NanoHTTPD puts a non-form raw body (e.g. JSON) under "postData";
                // form-encoded bodies land in the query parameters instead.
                String postData = files.get("postData");
                if (postData != null) {
                    body = postData;
                }
            } catch (Exception e) {
                body = "";
            }
        }
        JSONObject obj = new JSONObject();
        obj.put("requestId", id);
        obj.put("method", method.name());
        obj.put("path", session.getUri());
        obj.put("query", session.getQueryParameterString() != null ? session.getQueryParameterString() : "");
        obj.put("headers", new JSONObject(session.getHeaders()));
        obj.put("body", body);
        obj.put("remoteAddress", session.getRemoteIpAddress());
        return obj;
    }

    // NanoHTTPD's Status enum doesn't cover every code (e.g. 504); pass anything else
    // through as-is.
    private static Response.IStatus statusFor(final int code, final String fallbackReason) {
        Response.IStatus known = Response.Status.lookup(code);
        if (known != null) {
            return known;
        }
        return new Response.IStatus() {
            @Override
            public String getDescription() {
                return (code + " " + fallbackReason).trim();
            }

            @Override
            public int getRequestStatus() {
                return code;
            }
        };
    }

    private void startForegroundService(String title, String text) {
        Context context = cordova.getContext();
        Intent intent = WebserverForegroundService.intentFor(context, title, text);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
            foregroundActive = true;
        } catch (Exception e) {
            // Android 12+ refuses a foreground service started from the background;
            // the server still runs, it just will not survive being backgrounded.
            Log.w(TAG, "foreground service not started: " + e.getMessage());
            foregroundActive = false;
        }
    }

    private void stopForegroundService() {
        if (!foregroundActive) return;
        foregroundActive = false;
        try {
            Context context = cordova.getContext();
            context.stopService(new Intent(context, WebserverForegroundService.class));
        } catch (Exception e) {
            Log.w(TAG, "foreground service not stopped: " + e.getMessage());
        }
    }

    private void stopHostResponder() {
        MdnsHostResponder responder = hostResponder;
        hostResponder = null;
        if (responder != null) responder.stop();
    }

    private static byte[] ipBytes(String ip) throws java.net.UnknownHostException {
        byte[] b = java.net.InetAddress.getByName(ip).getAddress();
        if (b.length != 4) throw new java.net.UnknownHostException("not an IPv4 address: " + ip);
        return b;
    }

    private String getLocalIpAddress() {
        try {
            for (java.util.Enumeration<java.net.NetworkInterface> en = java.net.NetworkInterface.getNetworkInterfaces(); en.hasMoreElements(); ) {
                java.net.NetworkInterface intf = en.nextElement();
                for (java.util.Enumeration<java.net.InetAddress> enumIpAddr = intf.getInetAddresses(); enumIpAddr.hasMoreElements(); ) {
                    java.net.InetAddress inetAddress = enumIpAddr.nextElement();
                    if (!inetAddress.isLoopbackAddress() && inetAddress instanceof java.net.Inet4Address) {
                        return inetAddress.getHostAddress();
                    }
                }
            }
        } catch (Exception ignored) {
        }
        return "127.0.0.1";
    }

    // Parsed static-serving config: either an APK asset base ('www/remote-ui/') or an
    // absolute filesystem base.
    private static class StaticConfig {
        final String assetBase;
        final File fsBase;
        final String index;
        final String fallback;
        final String[] exclude;

        private StaticConfig(String assetBase, File fsBase, String index, String fallback, String[] exclude) {
            this.assetBase = assetBase;
            this.fsBase = fsBase;
            this.index = index;
            this.fallback = fallback;
            this.exclude = exclude;
        }

        boolean isExcluded(String path) {
            for (String prefix : exclude) {
                if (!prefix.isEmpty() && path.startsWith(prefix)) {
                    return true;
                }
            }
            return false;
        }

        static StaticConfig parse(JSONObject opts) {
            String root = opts.optString("root", "");
            if (root.isEmpty()) {
                return null;
            }
            String index = opts.optString("index", "index.html");
            String fallback = opts.isNull("fallback") ? null : opts.optString("fallback", null);
            String[] exclude;
            JSONArray excludeArr = opts.optJSONArray("exclude");
            if (excludeArr != null) {
                exclude = new String[excludeArr.length()];
                for (int i = 0; i < excludeArr.length(); i++) {
                    exclude[i] = excludeArr.optString(i, "");
                }
            } else {
                exclude = new String[] { "/api" };
            }
            if (root.startsWith("file://")) {
                root = root.substring("file://".length());
            }
            if (root.startsWith("/")) {
                return new StaticConfig(null, new File(root), index, fallback, exclude);
            }
            return new StaticConfig(root.endsWith("/") ? root : root + "/", null, index, fallback, exclude);
        }
    }

    private static class PendingRequest {
        final CountDownLatch latch = new CountDownLatch(1);
        volatile int status = 200;
        volatile JSONObject headers;
        volatile String body = "";

        void respond(int status, JSONObject headers, String body) {
            this.status = status;
            this.headers = headers;
            this.body = body;
            latch.countDown();
        }
    }
}
