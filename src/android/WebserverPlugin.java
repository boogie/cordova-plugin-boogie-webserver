package hu.barthazi.webserver;

import org.apache.cordova.CallbackContext;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import fi.iki.elonen.NanoHTTPD;
import fi.iki.elonen.NanoHTTPD.IHTTPSession;
import fi.iki.elonen.NanoHTTPD.Response;

import java.io.IOException;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

public class WebserverPlugin extends CordovaPlugin {

    private NanoHTTPD server;
    private int serverPort;
    private volatile long requestTimeoutMs = 30000;
    private volatile CallbackContext requestCallback;
    private final Map<String, PendingRequest> pendingRequests = new ConcurrentHashMap<>();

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
            default:
                return false;
        }
    }

    private void startServer(JSONObject options, CallbackContext callback) {
        if (server != null) {
            callback.error("Server already running on port " + serverPort);
            return;
        }
        final int port = options.optInt("port", 8080);
        requestTimeoutMs = options.optLong("timeout", 30000);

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

        try {
            String ip = getLocalIpAddress();
            JSONObject result = new JSONObject();
            result.put("ip", ip);
            result.put("port", port);
            result.put("url", "http://" + ip + ":" + port);
            callback.success(result);
        } catch (JSONException e) {
            callback.error("Failed to build start result: " + e.getMessage());
        }
    }

    // Runs on a NanoHTTPD client thread: forwards the request to JS, then blocks until
    // sendResponse() releases the latch or the timeout elapses.
    private Response handleRequest(IHTTPSession session) {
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

    private void stopServerInternal() {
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

    @Override
    public void onReset() {
        // WebView navigated/reloaded: the JS callback id is dead, so a running server
        // could only answer 504s. Stop it; the new page can start() again.
        stopServerInternal();
        requestCallback = null;
    }

    @Override
    public void onDestroy() {
        stopServerInternal();
        requestCallback = null;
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
