// Extract the development client's actual XPC request. The slice feeds its
// data to the existing Swift service verifier without starting a Mach service.
#include "dev-owner.h"

int main() {
    @autoreleasepool {
        NSData *data = [NSFileHandle.fileHandleWithStandardInput readDataToEndOfFile];
        NSDictionary *input = [NSJSONSerialization JSONObjectWithData:data options:0 error:nil];
        bool enroll = [input[@"operation"] isEqual:@"enroll"];
        xpc_object_t request = devOwnerRequest(input[@"instance"], enroll, enroll ? input[@"credentialDigest"] : input[@"challenge"],
            input[@"digest"], input[@"details"], input[@"binding"]);
        const char *op = xpc_dictionary_get_string(request, "operation");
        const char *instance = xpc_dictionary_get_string(request, "instance");
        size_t length = 0;
        const void *bytes = xpc_dictionary_get_data(request, "data", &length);
        if (!op || !instance || (!bytes && length)) return 1;
        NSData *payload = [NSData dataWithBytes:bytes length:length];
        id packet = enroll ? [[NSString alloc] initWithData:payload encoding:NSUTF8StringEncoding] :
            [NSJSONSerialization JSONObjectWithData:payload options:0 error:nil];
        NSDictionary *wire = @{@"operation": @(op), @"instance": @(instance),
            @"version": @(xpc_dictionary_get_uint64(request, "version")), @"packet": packet};
        [NSFileHandle.fileHandleWithStandardOutput writeData:[NSJSONSerialization dataWithJSONObject:wire options:0 error:nil]];
    }
}
