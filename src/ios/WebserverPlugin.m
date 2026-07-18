#import "WebserverPlugin.h"
#import <ifaddrs.h>
#import <arpa/inet.h>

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

    NSError* error = nil;
    BOOL started = [webServer startWithOptions:@{ GCDWebServerOption_Port: @(port),
                                                  GCDWebServerOption_BindToLocalhost: @NO,
                                                  GCDWebServerOption_AutomaticallySuspendInBackground: @NO }
                                         error:&error];
    if (!started) {
        webServer = nil;
        NSString* msg = [NSString stringWithFormat:@"Failed to start server on port %ld: %@",
                         (long)port, error.localizedDescription ?: @"unknown error"];
        CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:msg];
        [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
        return;
    }
    serverPort = port;

    NSString* ip = [self getWiFiAddress];
    NSDictionary* result = @{ @"ip": ip,
                              @"port": @(port),
                              @"url": [NSString stringWithFormat:@"http://%@:%ld", ip, (long)port] };
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:result];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

// Runs on a GCDWebServer worker thread.
- (GCDWebServerResponse*)handleRequest:(GCDWebServerRequest*)request {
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

- (void)stop:(CDVInvokedUrlCommand*)command {
    [self stopServerInternal];
    CDVPluginResult* res = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsString:@"Server stopped"];
    [self.commandDelegate sendPluginResult:res callbackId:command.callbackId];
}

- (void)stopServerInternal {
    // Release parked worker threads first so stop doesn't wait out their timeouts.
    @synchronized (self) {
        for (NSString* key in pendingRequests) {
            BoogiePendingRequest* pending = pendingRequests[key];
            pending.response = @{ @"status": @503, @"body": @"Server stopped" };
            dispatch_semaphore_signal(pending.semaphore);
        }
        [pendingRequests removeAllObjects];
    }
    if (webServer) {
        if (webServer.isRunning) [webServer stop];
        webServer = nil;
    }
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

- (void)onReset {
    // WebView navigated/reloaded: the JS callback id is dead, so a running server
    // could only answer 504s. Stop it; the new page can start() again.
    [self stopServerInternal];
    requestCallbackId = nil;
}

- (void)dispose {
    [self stopServerInternal];
    requestCallbackId = nil;
    [super dispose];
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
