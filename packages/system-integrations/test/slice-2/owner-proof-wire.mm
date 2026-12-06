// Extract the development client's actual XPC request. The slice feeds its
// data to the existing Swift service verifier without starting a Mach service.
#include "dev-owner.h"

int main() {
    @autoreleasepool {
        NSData *data = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
        NSDictionary *input = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        xpc_object_t request = devOwnerRequest(input[@"instance"], false, input[@"challenge"],
            input[@"digest"], input[@"details"], input[@"binding"]);
        const char *op = xpc_dictionary_get_string(request, "operation");
        const char *instance = xpc_dictionary_get_string(request, "instance");
        size_t length = 0;
        const void *bytes = xpc_dictionary_get_data(request, "data", &length);
        if (!op || !instance || !bytes) return 1;
        id packet = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:bytes length:length] options:0 error:nil];
        NSDictionary *wire = @{@"operation": @(op), @"instance": @(instance),
            @"version": @(xpc_dictionary_get_uint64(request, "version")), @"packet": packet};
        [NSFileHandle.fileHandleWithStandardOutput writeData:[NSJSONSerialization dataWithJSONObject:wire options:0 error:nil]];
    }
}
