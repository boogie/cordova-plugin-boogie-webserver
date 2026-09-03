#import <Cordova/CDVPlugin.h>
#import "GCDWebServer.h"
#import "GCDWebServerDataRequest.h"
#import "GCDWebServerDataResponse.h"
#import "GCDWebServerFileResponse.h"
#import "PSWebSocketServer.h"

@class BoogiePendingRequest;

@interface WebserverPlugin : CDVPlugin <PSWebSocketServerDelegate> {
    GCDWebServer* webServer;
    NSInteger serverPort;
    BOOL pingEnabled;
    NSString* staticRootPath;
    NSString* staticIndexFile;
    NSString* staticFallbackFile;
    NSArray<NSString*>* staticExcludePrefixes;
    NSTimeInterval requestTimeout;
    NSString* requestCallbackId;
    NSMutableDictionary<NSString*, BoogiePendingRequest*>* pendingRequests;

    PSWebSocketServer* wsServer;
    NSInteger wsServerPort;
    NSString* wsCallbackId;
    NSMutableDictionary<NSString*, PSWebSocket*>* wsClients;
    NSMutableDictionary<NSValue*, NSString*>* wsClientIds;
    NSMutableDictionary<NSValue*, NSDictionary*>* wsClientMeta;
    NSMutableArray<NSURLRequest*>* wsPendingHandshakes;
}

- (void)start:(CDVInvokedUrlCommand*)command;
- (void)stop:(CDVInvokedUrlCommand*)command;
- (void)onRequest:(CDVInvokedUrlCommand*)command;
- (void)sendResponse:(CDVInvokedUrlCommand*)command;
- (void)isRunning:(CDVInvokedUrlCommand*)command;
- (void)onWebSocketEvent:(CDVInvokedUrlCommand*)command;
- (void)wsSend:(CDVInvokedUrlCommand*)command;
- (void)wsBroadcast:(CDVInvokedUrlCommand*)command;
- (void)wsClose:(CDVInvokedUrlCommand*)command;
- (void)wsClients:(CDVInvokedUrlCommand*)command;
- (void)describe:(CDVInvokedUrlCommand*)command;

@end
