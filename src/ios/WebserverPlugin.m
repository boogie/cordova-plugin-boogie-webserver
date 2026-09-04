#import "WebserverPlugin.h"
#import <ifaddrs.h>
#import <arpa/inet.h>

// Kept in sync with plugin.xml by tests/plugin-structure.test.js.
static NSString* const kPluginId = @"cordova-plugin-boogie-webserver";
static NSString* const kPluginVersion = @"1.5.0";
// Bridge contract version answered by describe:.
static NSInteger const kBridgeApi = 1;
// Reserved path answered natively (health check) — never reaches the JS handler.
static NSString* const kPingPath = @"/__boogie/ping";

// One in-flight HTTP request: the GCDWebServer worker thread parks on the semaphore
// until JS answers (sendResponse) or the timeout elapses.
@interface BoogiePendingRequest : NSObject
@property (nonatomic, strong) dispatch_semaphore_t semaphore;
@property (nonatomic, strong) NSDictionary* response;
@end

@implementation BoogiePendingRequest
@end

@implementation WebserverPlugin

- (void)pluginInitialize {
    pendingRequests = [NSMutableDictionary dictionary];
    requestTimeout = 30.0;
    pingEnabled = YES;
    wsClients = [NSMutableDictionary dictionary];
    wsClientIds = [NSMutableDictionary dictionary];
    wsClientMeta = [NSMutableDictionary dictionary];
    wsPendingHandshakes = [NSMutableArray array];
    keepAliveWanted = NO;
    backgroundTask = UIBackgroundTaskInvalid;
    hostServiceRef = NULL;
    hostName = nil;
    NSNotificationCenter* center = [NSNotificationCenter defaultCenter];
    [center addObserver:self selector:@selector(appDidEnterBackground)
                   name:UIApplicationDidEnterBackgroundNotification object:nil];
    [center addObserver:self selector:@selector(appWillEnterForeground)
                   name:UIApplicationWillEnterForegroundNotification object:nil];
}

- (void)start:(CDVInvokedUrlCommand*)command {
    if (webServer) {
        NSString* msg = [NSString stringWithFormat:@"Server already running on port %ld", (long)serverPort];
        CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:msg];
        [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
        return;
    }

    NSDictionary* options = [command.arguments.firstObject isKindOfClass:[NSDictionary class]]
        ? command.arguments.firstObject : @{};
    NSInteger port = [options[@"port"] integerValue];
    if (port <= 0) port = 8080;
    double timeoutMs = [options[@"timeout"] doubleValue];
    requestTimeout = (timeoutMs > 0 ? timeoutMs : 30000) / 1000.0;
    pingEnabled = options[@"ping"] ? [options[@"ping"] boolValue] : YES;

    staticRootPath = nil;
    NSDictionary* staticOpts = [options[@"static"] isKindOfClass:[NSDictionary class]] ? options[@"static"] : nil;
    if ([staticOpts[@"root"] isKindOfClass:[NSString class]] && [staticOpts[@"root"] length] > 0) {
        NSString* root = staticOpts[@"root"];
        if ([root hasPrefix:@"file://"]) root = [NSURL URLWithString:root].path ?: root;
        if (![root hasPrefix:@"/"]) root = [[NSBundle mainBundle].resourcePath stringByAppendingPathComponent:root];
        staticRootPath = root;
        staticIndexFile = [staticOpts[@"index"] isKindOfClass:[NSString class]] ? staticOpts[@"index"] : @"index.html";
        staticFallbackFile = [staticOpts[@"fallback"] isKindOfClass:[NSString class]] ? staticOpts[@"fallback"] : nil;
        staticExcludePrefixes = [staticOpts[@"exclude"] isKindOfClass:[NSArray class]] ? staticOpts[@"exclude"] : @[@"/api"];
    }

    webServer = [[GCDWebServer alloc] init];
    __weak __typeof__(self) weakSelf = self;

    for (NSString* method in @[@"GET", @"POST", @"PUT", @"DELETE", @"PATCH", @"OPTIONS"]) {
        [webServer addDefaultHandlerForMethod:method
                                 requestClass:[GCDWebServerDataRequest class]
                                 processBlock:^GCDWebServerResponse*(GCDWebServerRequest* request) {
            __strong __typeof__(weakSelf) strongSelf = weakSelf;
            if (!strongSelf) return nil;
            return [strongSelf handleRequest:request];
        }];
    }

    NSMutableDictionary* serverOptions = [@{ GCDWebServerOption_Port: @(port),
                                             GCDWebServerOption_BindToLocalhost: @NO,
                                             GCDWebServerOption_AutomaticallySuspendInBackground: @NO } mutableCopy];
    NSString* advertiseName = [options[@"advertise"] isKindOfClass:[NSString class]] ? options[@"advertise"] : nil;
    if (advertiseName.length > 0) {
        serverOptions[GCDWebServerOption_BonjourName] = advertiseName;
        serverOptions[GCDWebServerOption_BonjourType] = @"_http._tcp";
    }

    NSError* error = nil;
    BOOL started = [webServer startWithOptions:serverOptions error:&error];
    if (!started) {
        webServer = nil;
        NSString* msg = [NSString stringWithFormat:@"Failed to start server on port %ld: %@",
                         (long)port, error.localizedDescription ?: @"unknown error"];
        CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:msg];
        [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
        return;
    }
    serverPort = port;

    // foreground: true or {title, text}. iOS has no persistent service; what it
    // gives is a background task, and the app's own UIBackgroundModes beyond that.
    id foreground = options[@"foreground"];
    keepAliveWanted = foreground != nil && ![foreground isKindOfClass:[NSNull class]]
        && !([foreground isKindOfClass:[NSNumber class]] && ![foreground boolValue]);

    NSString* hostname = [WebserverPlugin sanitizeHostname:options[@"hostname"]];
    if (hostname) [self publishHostname:hostname address:[self getWiFiAddress]];

    if ([options[@"websocket"] boolValue]) {
        NSInteger wsPort = [options[@"wsPort"] integerValue];
        if (wsPort <= 0) wsPort = port + 1;
        // PSWebSocketServer starts asynchronously; a port clash surfaces later via
        // server:didFailWithError: (emitted to JS as a ws 'error' event).
        wsServer = [PSWebSocketServer serverWithHost:nil port:wsPort];
        wsServer.delegate = self;
        wsServer.delegateQueue = dispatch_queue_create("hu.barthazi.webserver.ws", DISPATCH_QUEUE_SERIAL);
        [wsServer start];
        wsServerPort = wsPort;
    }

    NSString* ip = [self getWiFiAddress];
    NSMutableDictionary* result = [@{ @"ip": ip,
                                      @"port": @(port),
                                      @"url": [NSString stringWithFormat:@"http://%@:%ld", ip, (long)port] } mutableCopy];
    if (wsServer) {
        result[@"wsPort"] = @(wsServerPort);
        result[@"wsUrl"] = [NSString stringWithFormat:@"ws://%@:%ld", ip, (long)wsServerPort];
    }
    if (hostName) {
        result[@"hostname"] = [hostName stringByAppendingString:@".local"];
        result[@"hostUrl"] = [NSString stringWithFormat:@"http://%@.local:%ld", hostName, (long)port];
    }
    result[@"foreground"] = @(keepAliveWanted);
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:result];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

// Runs on a GCDWebServer worker thread.
- (GCDWebServerResponse*)handleRequest:(GCDWebServerRequest*)request {
    if (pingEnabled && [request.URL.path isEqualToString:kPingPath]) {
        return [GCDWebServerDataResponse responseWithJSONObject:@{ @"ok": @YES,
                                                                   @"plugin": kPluginId,
                                                                   @"version": kPluginVersion,
                                                                   @"handler": @(requestCallbackId != nil) }];
    }

    GCDWebServerResponse* staticResponse = [self tryServeStatic:request];
    if (staticResponse) return staticResponse;

    if (!requestCallbackId) {
        GCDWebServerDataResponse* res = [GCDWebServerDataResponse responseWithText:@"No JavaScript request handler registered"];
        res.statusCode = 503;
        return res;
    }

    NSString* reqId = [[NSUUID UUID] UUIDString];
    BoogiePendingRequest* pending = [BoogiePendingRequest new];
    pending.semaphore = dispatch_semaphore_create(0);
    @synchronized (self) {
        pendingRequests[reqId] = pending;
    }

    NSString* remoteAddr = @"";
    NSData* addrData = [request respondsToSelector:@selector(remoteAddressData)] ? request.remoteAddressData : nil;
    if (addrData) {
        struct sockaddr *addr = (struct sockaddr*)addrData.bytes;
        char buffer[INET6_ADDRSTRLEN];
        const void* src = (addr->sa_family == AF_INET) ?
            (void*)&((struct sockaddr_in*)addr)->sin_addr :
            (void*)&((struct sockaddr_in6*)addr)->sin6_addr;
        if (inet_ntop(addr->sa_family, src, buffer, sizeof(buffer))) {
            remoteAddr = [NSString stringWithUTF8String:buffer];
        }
    }

    NSString* bodyString = @"";
    if ([request isKindOfClass:[GCDWebServerDataRequest class]]) {
        GCDWebServerDataRequest* dataReq = (GCDWebServerDataRequest*)request;
        if (dataReq.data.length > 0) {
            bodyString = [[NSString alloc] initWithData:dataReq.data encoding:NSUTF8StringEncoding] ?: @"";
        }
    }

    NSDictionary* jsRequest = @{ @"requestId": reqId,
                                 @"method": request.method,
                                 @"path": request.URL.path ?: @"",
                                 @"query": request.URL.query ?: @"",
                                 @"headers": request.headers ?: @{},
                                 @"body": bodyString,
                                 @"remoteAddress": remoteAddr };
    CDVPluginResult* pluginResult = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:jsRequest];
    [pluginResult setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:pluginResult callbackId:requestCallbackId];

    dispatch_time_t deadline = dispatch_time(DISPATCH_TIME_NOW, (int64_t)(requestTimeout * NSEC_PER_SEC));
    long waitResult = dispatch_semaphore_wait(pending.semaphore, deadline);
    @synchronized (self) {
        [pendingRequests removeObjectForKey:reqId];
    }

    NSDictionary* respDict = pending.response;
    if (waitResult != 0 || !respDict) {
        GCDWebServerDataResponse* timeoutRes = [GCDWebServerDataResponse responseWithText:@"Request timed out"];
        timeoutRes.statusCode = 504;
        return timeoutRes;
    }

    NSInteger status = respDict[@"status"] ? [respDict[@"status"] integerValue] : 200;
    NSString* body = [respDict[@"body"] isKindOfClass:[NSString class]] ? respDict[@"body"] : @"";
    NSDictionary* headers = [respDict[@"headers"] isKindOfClass:[NSDictionary class]] ? respDict[@"headers"] : @{};

    NSString* contentType = @"text/plain; charset=utf-8";
    for (NSString* key in headers) {
        if ([key.lowercaseString isEqualToString:@"content-type"]) {
            contentType = headers[key];
        }
    }
    GCDWebServerDataResponse* res = [GCDWebServerDataResponse responseWithData:[body dataUsingEncoding:NSUTF8StringEncoding]
                                                                   contentType:contentType];
    res.statusCode = status;
    for (NSString* key in headers) {
        if (![key.lowercaseString isEqualToString:@"content-type"]) {
            [res setValue:headers[key] forAdditionalHeader:key];
        }
    }
    return res;
}

// Serves an existing file from the static root for GET requests; returns nil to
// fall through to the JS handler (never crosses the bridge, so binary is safe).
- (GCDWebServerResponse*)tryServeStatic:(GCDWebServerRequest*)request {
    if (!staticRootPath) return nil;
    if (![request.method isEqualToString:@"GET"]) return nil;
    NSString* path = request.URL.path ?: @"/";
    if ([path rangeOfString:@".."].location != NSNotFound) return nil;
    NSString* rel = [path hasPrefix:@"/"] ? [path substringFromIndex:1] : path;
    if (rel.length == 0 || [path hasSuffix:@"/"]) {
        rel = [rel stringByAppendingString:staticIndexFile];
    }
    GCDWebServerResponse* response = [self staticFileResponse:rel];
    if (response) return response;
    if (![rel hasSuffix:staticIndexFile]) {
        response = [self staticFileResponse:[NSString stringWithFormat:@"%@/%@", rel, staticIndexFile]];
        if (response) return response;
    }
    // SPA fallback: extension-less GET paths outside the excluded prefixes.
    if (staticFallbackFile && ![self isExcludedPath:path] &&
        [path.lastPathComponent rangeOfString:@"."].location == NSNotFound) {
        return [self staticFileResponse:staticFallbackFile];
    }
    return nil;
}

- (GCDWebServerResponse*)staticFileResponse:(NSString*)rel {
    NSString* full = [staticRootPath stringByAppendingPathComponent:rel];
    BOOL isDirectory = NO;
    if (![[NSFileManager defaultManager] fileExistsAtPath:full isDirectory:&isDirectory] || isDirectory) {
        return nil;
    }
    return [GCDWebServerFileResponse responseWithFile:full];
}

- (BOOL)isExcludedPath:(NSString*)path {
    for (NSString* prefix in staticExcludePrefixes) {
        if (prefix.length > 0 && [path hasPrefix:prefix]) return YES;
    }
    return NO;
}

- (void)stop:(CDVInvokedUrlCommand*)command {
    [self stopServerInternal];
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsString:@"Server stopped"];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)stopServerInternal {
    [self unpublishHostname];
    keepAliveWanted = NO;
    [self endBackgroundTask];
    // Release parked worker threads first so stop doesn't wait out their timeouts.
    @synchronized (self) {
        for (NSString* key in pendingRequests) {
            BoogiePendingRequest* pending = pendingRequests[key];
            pending.response = @{ @"status": @503, @"body": @"Server stopped" };
            dispatch_semaphore_signal(pending.semaphore);
        }
        [pendingRequests removeAllObjects];
    }
    if (wsServer) {
        [wsServer stop];
        wsServer = nil;
    }
    @synchronized (self) {
        [wsClients removeAllObjects];
        [wsClientIds removeAllObjects];
        [wsClientMeta removeAllObjects];
        [wsPendingHandshakes removeAllObjects];
    }
    if (webServer) {
        if (webServer.isRunning) [webServer stop];
        webServer = nil;
    }
    staticRootPath = nil;
}

- (void)onRequest:(CDVInvokedUrlCommand*)command {
    requestCallbackId = command.callbackId;
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_NO_RESULT];
    [res setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)sendResponse:(CDVInvokedUrlCommand*)command {
    NSString* reqId = command.arguments[0];
    NSDictionary* respDict = command.arguments[1];
    BoogiePendingRequest* pending;
    @synchronized (self) {
        pending = pendingRequests[reqId];
    }
    if (pending) {
        pending.response = respDict;
        dispatch_semaphore_signal(pending.semaphore);
        CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK
                                                 messageAsString:[NSString stringWithFormat:@"Response sent for %@", reqId]];
        [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
    } else {
        CDVPluginResult* err = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR
                                                 messageAsString:[NSString stringWithFormat:@"Unknown or expired requestId: %@", reqId]];
        [self.commandDelegate sendPluginResult:err callbackId:command.callbackId];
    }
}

- (void)isRunning:(CDVInvokedUrlCommand*)command {
    BOOL running = (webServer != nil && webServer.isRunning);
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsBool:running];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)onWebSocketEvent:(CDVInvokedUrlCommand*)command {
    wsCallbackId = command.callbackId;
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_NO_RESULT];
    [res setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)wsSend:(CDVInvokedUrlCommand*)command {
    NSString* clientId = command.arguments[0];
    NSString* data = command.arguments[1];
    PSWebSocket* socket;
    @synchronized (self) {
        socket = wsClients[clientId];
    }
    if (!socket) {
        CDVPluginResult* err = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR
                                                 messageAsString:[NSString stringWithFormat:@"Unknown WebSocket clientId: %@", clientId]];
        [self.commandDelegate sendPluginResult:err callbackId:command.callbackId];
        return;
    }
    [socket send:data];
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)wsBroadcast:(CDVInvokedUrlCommand*)command {
    NSString* data = command.arguments[0];
    NSArray<PSWebSocket*>* sockets;
    @synchronized (self) {
        sockets = wsClients.allValues;
    }
    for (PSWebSocket* socket in sockets) {
        [socket send:data];
    }
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsInt:(int)sockets.count];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)wsClose:(CDVInvokedUrlCommand*)command {
    NSString* clientId = command.arguments[0];
    NSInteger code = [command.arguments[1] isKindOfClass:[NSNumber class]] ? [command.arguments[1] integerValue] : 1000;
    NSString* reason = [command.arguments[2] isKindOfClass:[NSString class]] ? command.arguments[2] : @"";
    PSWebSocket* socket;
    @synchronized (self) {
        socket = wsClients[clientId];
    }
    if (!socket) {
        CDVPluginResult* err = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR
                                                 messageAsString:[NSString stringWithFormat:@"Unknown WebSocket clientId: %@", clientId]];
        [self.commandDelegate sendPluginResult:err callbackId:command.callbackId];
        return;
    }
    [socket closeWithCode:code reason:reason];
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)wsClients:(CDVInvokedUrlCommand*)command {
    NSMutableArray* list = [NSMutableArray array];
    @synchronized (self) {
        for (NSString* clientId in wsClients) {
            NSValue* key = [NSValue valueWithNonretainedObject:wsClients[clientId]];
            NSDictionary* meta = wsClientMeta[key];
            [list addObject:@{ @"clientId": clientId,
                               @"path": meta[@"path"] ?: @"",
                               @"query": meta[@"query"] ?: @"",
                               @"remoteAddress": @"" }];
        }
    }
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsArray:list];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

// Bridge contract v1: cheap, side-effect free self-description — what this native
// half is and can do, for app code newer than the frozen JS bridge. Reads only
// compile-time constants; never touches the server. Never fails.
- (void)describe:(CDVInvokedUrlCommand*)command {
    // Every action this class dispatches, sorted — plugin-structure.test.js checks it
    // against the method list.
    NSArray* actions = @[@"describe", @"isRunning", @"onRequest", @"onWebSocketEvent", @"sendResponse", @"start",
                         @"stop", @"wsBroadcast", @"wsClients", @"wsClose", @"wsSend"];
    NSDictionary* envelope = @{ @"id": kPluginId,
                                @"version": kPluginVersion,
                                @"platform": @"ios",
                                @"api": @(kBridgeApi),
                                @"actions": actions,
                                @"features": @{ @"websocket": @YES,
                                                @"bonjour": @YES,
                                                @"static": @YES,
                                                @"ping": @YES,
                                                @"foreground": @YES,
                                                @"foregroundKind": @"task",
                                                @"hostname": @YES } };
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:envelope];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)emitWsEventType:(NSString*)type clientId:(NSString*)clientId meta:(NSDictionary*)meta extra:(NSDictionary*)extra {
    if (!wsCallbackId) return;
    NSMutableDictionary* event = [NSMutableDictionary dictionary];
    event[@"type"] = type;
    if (clientId) event[@"clientId"] = clientId;
    event[@"path"] = meta[@"path"] ?: @"";
    event[@"query"] = meta[@"query"] ?: @"";
    event[@"remoteAddress"] = @"";
    if (extra) [event addEntriesFromDictionary:extra];
    CDVPluginResult* result = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:event];
    [result setKeepCallbackAsBool:YES];
    [self.commandDelegate sendPluginResult:result callbackId:wsCallbackId];
}

#pragma mark - PSWebSocketServerDelegate

- (void)serverDidStart:(PSWebSocketServer *)server {
}

- (void)serverDidStop:(PSWebSocketServer *)server {
}

- (void)server:(PSWebSocketServer *)server didFailWithError:(NSError *)error {
    [self emitWsEventType:@"error" clientId:nil meta:nil
                    extra:@{ @"message": error.localizedDescription ?: @"WebSocket server error" }];
}

- (BOOL)server:(PSWebSocketServer *)server acceptWebSocketWithRequest:(NSURLRequest *)request {
    // Delegate calls arrive on one serial queue and handshakes complete in accept
    // order, so a FIFO pairs each accepted request with the next webSocketDidOpen —
    // that's how path/query reach the open event (PSWebSocket has no request property).
    @synchronized (self) {
        [wsPendingHandshakes addObject:request];
    }
    return YES;
}

- (void)server:(PSWebSocketServer *)server webSocketDidOpen:(PSWebSocket *)webSocket {
    NSURLRequest* handshake = nil;
    @synchronized (self) {
        handshake = wsPendingHandshakes.firstObject;
        if (handshake) [wsPendingHandshakes removeObjectAtIndex:0];
    }
    NSString* clientId = [[NSUUID UUID] UUIDString];
    NSValue* key = [NSValue valueWithNonretainedObject:webSocket];
    NSDictionary* meta = @{ @"path": handshake.URL.path ?: @"",
                            @"query": handshake.URL.query ?: @"" };
    @synchronized (self) {
        wsClients[clientId] = webSocket;
        wsClientIds[key] = clientId;
        wsClientMeta[key] = meta;
    }
    [self emitWsEventType:@"open" clientId:clientId meta:meta extra:nil];
}

- (void)server:(PSWebSocketServer *)server webSocket:(PSWebSocket *)webSocket didReceiveMessage:(id)message {
    NSString* clientId;
    NSDictionary* meta;
    NSValue* key = [NSValue valueWithNonretainedObject:webSocket];
    @synchronized (self) {
        clientId = wsClientIds[key];
        meta = wsClientMeta[key];
    }
    if (!clientId) return;
    NSDictionary* extra;
    if ([message isKindOfClass:[NSData class]]) {
        extra = @{ @"data": [(NSData*)message base64EncodedStringWithOptions:0], @"binary": @YES };
    } else {
        extra = @{ @"data": [message description] ?: @"", @"binary": @NO };
    }
    [self emitWsEventType:@"message" clientId:clientId meta:meta extra:extra];
}

- (void)server:(PSWebSocketServer *)server webSocket:(PSWebSocket *)webSocket didCloseWithCode:(NSInteger)code reason:(NSString *)reason wasClean:(BOOL)wasClean {
    [self removeWebSocket:webSocket code:code reason:reason ?: @""];
}

- (void)server:(PSWebSocketServer *)server webSocket:(PSWebSocket *)webSocket didFailWithError:(NSError *)error {
    // Abnormal termination: PocketSocket fires this instead of didClose.
    [self removeWebSocket:webSocket code:1006 reason:error.localizedDescription ?: @""];
}

- (void)removeWebSocket:(PSWebSocket*)webSocket code:(NSInteger)code reason:(NSString*)reason {
    NSString* clientId;
    NSDictionary* meta;
    NSValue* key = [NSValue valueWithNonretainedObject:webSocket];
    @synchronized (self) {
        clientId = wsClientIds[key];
        meta = wsClientMeta[key];
        if (clientId) {
            [wsClients removeObjectForKey:clientId];
            [wsClientIds removeObjectForKey:key];
            [wsClientMeta removeObjectForKey:key];
        }
    }
    if (!clientId) return;
    [self emitWsEventType:@"close" clientId:clientId meta:meta
                    extra:@{ @"code": @(code), @"reason": reason }];
}

- (void)onReset {
    // WebView navigated/reloaded: the JS callback ids are dead, so a running server
    // could only answer 504s. Stop it; the new page can start() again.
    [self stopServerInternal];
    requestCallbackId = nil;
    wsCallbackId = nil;
}

- (void)dispose {
    [[NSNotificationCenter defaultCenter] removeObserver:self];
    [self stopServerInternal];
    requestCallbackId = nil;
    wsCallbackId = nil;
    [super dispose];
}

#pragma mark - Keeping the server answering in the background

- (void)appDidEnterBackground {
    if (!webServer || !keepAliveWanted || backgroundTask != UIBackgroundTaskInvalid) return;
    __weak __typeof__(self) weakSelf = self;
    backgroundTask = [[UIApplication sharedApplication] beginBackgroundTaskWithName:@"boogie-webserver"
                                                                  expirationHandler:^{
        [weakSelf endBackgroundTask];
    }];
}

- (void)appWillEnterForeground {
    [self endBackgroundTask];
}

- (void)endBackgroundTask {
    if (backgroundTask == UIBackgroundTaskInvalid) return;
    [[UIApplication sharedApplication] endBackgroundTask:backgroundTask];
    backgroundTask = UIBackgroundTaskInvalid;
}

#pragma mark - A host name of our own (<name>.local)

// "PeekSmith.local." -> "peeksmith"; anything unusable -> nil.
+ (NSString*)sanitizeHostname:(id)raw {
    if (![raw isKindOfClass:[NSString class]]) return nil;
    NSString* s = [[raw stringByTrimmingCharactersInSet:[NSCharacterSet whitespaceAndNewlineCharacterSet]] lowercaseString];
    while ([s hasSuffix:@"."]) s = [s substringToIndex:s.length - 1];
    if ([s hasSuffix:@".local"]) s = [s substringToIndex:s.length - 6];
    NSMutableString* out = [NSMutableString string];
    for (NSUInteger i = 0; i < s.length; i++) {
        unichar c = [s characterAtIndex:i];
        if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9')) [out appendFormat:@"%C", c];
        else if (c == '-' || c == ' ' || c == '_') [out appendString:@"-"];
    }
    NSString* name = [out stringByReplacingOccurrencesOfString:@"-+" withString:@"-"
                                                       options:NSRegularExpressionSearch
                                                         range:NSMakeRange(0, out.length)];
    name = [name stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"-"]];
    if (name.length == 0) return nil;
    return name.length > 63 ? [name substringToIndex:63] : name;
}

static void BoogieHostRecordCallback(DNSServiceRef sdRef, DNSRecordRef recordRef, DNSServiceFlags flags,
                                     DNSServiceErrorType errorCode, void* context) {
    if (errorCode != kDNSServiceErr_NoError) {
        NSLog(@"[BoogieWebserver] host record error %d", (int)errorCode);
    }
}

- (void)publishHostname:(NSString*)name address:(NSString*)ip {
    [self unpublishHostname];
    struct in_addr addr;
    if (inet_pton(AF_INET, ip.UTF8String, &addr) != 1) return;
    DNSServiceRef ref = NULL;
    if (DNSServiceCreateConnection(&ref) != kDNSServiceErr_NoError) return;
    DNSRecordRef record = NULL;
    NSString* fqdn = [name stringByAppendingString:@".local."];
    DNSServiceErrorType err = DNSServiceRegisterRecord(ref, &record, kDNSServiceFlagsUnique,
                                                       kDNSServiceInterfaceIndexAny, fqdn.UTF8String,
                                                       kDNSServiceType_A, kDNSServiceClass_IN,
                                                       sizeof(addr.s_addr), &addr.s_addr, 120,
                                                       BoogieHostRecordCallback, NULL);
    if (err != kDNSServiceErr_NoError) {
        NSLog(@"[BoogieWebserver] host name %@.local not published: %d", name, (int)err);
        DNSServiceRefDeallocate(ref);
        return;
    }
    DNSServiceSetDispatchQueue(ref, dispatch_get_main_queue());
    hostServiceRef = ref;
    hostName = name;
}

- (void)unpublishHostname {
    if (hostServiceRef) {
        DNSServiceRefDeallocate(hostServiceRef);   // withdraws the record
        hostServiceRef = NULL;
    }
    hostName = nil;
}

- (NSString*)getWiFiAddress {
    NSString* address = @"127.0.0.1";
    struct ifaddrs* interfaces = NULL;
    struct ifaddrs* temp_addr = NULL;
    if (getifaddrs(&interfaces) == 0) {
        temp_addr = interfaces;
        while (temp_addr != NULL) {
            if (temp_addr->ifa_addr && temp_addr->ifa_addr->sa_family == AF_INET) {
                NSString* ifaName = [NSString stringWithUTF8String:temp_addr->ifa_name];
                if ([ifaName isEqualToString:@"en0"] || [ifaName hasPrefix:@"bridge"] || [ifaName hasPrefix:@"pdp_ip"]) {
                    address = [NSString stringWithUTF8String:inet_ntoa(((struct sockaddr_in*)temp_addr->ifa_addr)->sin_addr)];
                    break;
                }
            }
            temp_addr = temp_addr->ifa_next;
        }
    }
    freeifaddrs(interfaces);
    return address;
}

@end
