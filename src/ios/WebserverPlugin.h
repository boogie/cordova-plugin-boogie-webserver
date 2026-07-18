#import <Cordova/CDVPlugin.h>
#import "GCDWebServer.h"
#import "GCDWebServerDataRequest.h"
#import "GCDWebServerDataResponse.h"

@class BoogiePendingRequest;

@interface WebserverPlugin : CDVPlugin {
    GCDWebServer* webServer;
    NSInteger serverPort;
    NSTimeInterval requestTimeout;
    NSString* requestCallbackId;
    NSMutableDictionary<NSString*, BoogiePendingRequest*>* pendingRequests;
}

- (void)start:(CDVInvokedUrlCommand*)command;
- (void)stop:(CDVInvokedUrlCommand*)command;
- (void)onRequest:(CDVInvokedUrlCommand*)command;
- (void)sendResponse:(CDVInvokedUrlCommand*)command;
- (void)isRunning:(CDVInvokedUrlCommand*)command;

@end
