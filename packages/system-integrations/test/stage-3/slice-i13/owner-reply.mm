// Substitute only the XPC reply; Node loads the production macOS addon.
#import <Foundation/Foundation.h>
#include "KeyAgentIPC.h"

xpc_object_t rd_key_agent_call(const char *, const char *, rd_key_service, uint64_t,
                               const char *operation, const void *bytes, size_t length, const char *) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    if (strcmp(operation, "enroll") == 0 && length && static_cast<const char *>(bytes)[0] == 'a') {
        // Old service acknowledges enrollment without endorsing the budget credential.
        NSDictionary *record = @{
            @"controlId": @"control-698bea63dc44a344663ff1429aea10842df27b6b991ef25866b2c6c02cdcc5be",
            @"publicKey": @"BGsX0fLhLEJH+Lzm5WOkQPJ3A32BLeszoPShOUXYmMKWT+NC4v4af5uO5+tKfA+eFivOM1drMV7Oy7ZAaDe/UfU="
        };
        NSData *data = [NSJSONSerialization dataWithJSONObject:record options:0 error:nil];
        xpc_dictionary_set_bool(reply, "ok", true);
        xpc_dictionary_set_data(reply, "data", data.bytes, data.length);
    } else {
        xpc_dictionary_set_string(reply, "error", "OWNER_CANCELLED");
    }
    return reply;
}
