// The updater signs this executable with the instance certificate. KeyAgentIPC
// uses that leaf to verify the fixed service's registered CDHash on every call.
#import <Foundation/Foundation.h>
#include "KeyAgentIPC.h"

int main(int argc, const char **argv) {
    @autoreleasepool {
        // The read-only version query can negotiate either protocol. All owner
        // operations require the protocol whose system prompt includes details.
        const BOOL query = argc == 5 && strcmp(argv[3], "version") == 0;
        uint64_t version = RD_KEY_OWNER_CLI_VERSION;
        if (query) {
            NSString *requested = @(argv[4]);
            if ([requested isEqualToString:@(RD_KEY_OWNER_VERSION).stringValue]) version = RD_KEY_OWNER_VERSION;
            else if (![requested isEqualToString:@(RD_KEY_OWNER_CLI_VERSION).stringValue]) return 2;
        } else if (argc != 4 || (strcmp(argv[3], "enroll") && strcmp(argv[3], "confirm"))) return 2;
        NSData *input = [[NSFileHandle fileHandleWithStandardInput] readDataToEndOfFile];
        xpc_object_t reply = rd_key_agent_call(argv[1], argv[2], RD_KEY_OWNER, version,
            argv[3], input.bytes, input.length, NULL);
        NSDictionary *response;
        if (query && xpc_dictionary_get_bool(reply, "ok")) {
            response = @{@"version": @(xpc_dictionary_get_uint64(reply, "version"))};
        } else if (xpc_dictionary_get_bool(reply, "ok")) {
            size_t length;
            const void *bytes = xpc_dictionary_get_data(reply, "data", &length);
            if (!bytes || !length) return 1;
            NSData *data = [NSData dataWithBytes:bytes length:length];
            if (strcmp(argv[3], "enroll") == 0) {
                id registration = [NSJSONSerialization JSONObjectWithData:data options:0 error:NULL];
                if (![registration isKindOfClass:NSDictionary.class]) return 1;
                response = @{@"registration": registration};
            } else {
                response = @{@"signature": [data base64EncodedStringWithOptions:0]};
            }
        } else {
            const char *reason = xpc_dictionary_get_string(reply, "error");
            response = @{@"error": @(reason ?: "XPC_ERROR"),
                         @"version": @(xpc_dictionary_get_uint64(reply, "version")),
                         @"requiredVersion": @(version)};
        }
        NSData *output = [NSJSONSerialization dataWithJSONObject:response options:0 error:NULL];
        [[NSFileHandle fileHandleWithStandardOutput] writeData:output];
        return 0;
    }
}
