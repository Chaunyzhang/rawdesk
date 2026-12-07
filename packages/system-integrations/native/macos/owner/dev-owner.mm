#include "dev-owner.h"
// The public installation identity is compiled into this addon. Neither
// Electron arguments nor a file alongside a running module can replace it.
DevOwner devOwner(NSString *instance, NSString *root) {
    char canonical[PATH_MAX];
    if (![instance hasPrefix:@"dev-"] || ![instance isEqual:@RD_DEV_INSTANCE] ||
        rd_key_root(instance.UTF8String, root.UTF8String, canonical)) return {};
    NSData *bytes = [[NSData alloc] initWithBase64EncodedString:@RD_DEV_ROOT_B64 options:0];
    NSString *expected = [[NSString alloc] initWithData:bytes encoding:NSUTF8StringEncoding];
    if (![@(canonical) isEqual:expected]) return {};
    return {instance, @"cdhash H\"" RD_DEV_CDHASH "\"" };
}

static xpc_object_t failure(const char *reason) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(reply, "error", reason);
    return reply;
}

// A request without an operation is a local validation failure. It never
// reaches XPC. The service checks the full preimage before prompting.
xpc_object_t devOwnerRequest(NSString *instance, bool enroll, NSString *json, NSString *digest,
                             NSString *details, NSString *binding) {
    NSData *packet;
    if (enroll) {
        packet = [json dataUsingEncoding:NSUTF8StringEncoding];
    } else {
        NSDictionary *challenge = [NSJSONSerialization JSONObjectWithData:[json dataUsingEncoding:NSUTF8StringEncoding]
            options:0 error:nil];
        if (![challenge isKindOfClass:NSDictionary.class]) return failure("INVALID_ARGUMENT");
        NSDictionary *request = challenge[@"request"];
        if (![request isKindOfClass:NSDictionary.class] || ![digest isEqual:request[@"operationDigest"]])
            return failure("OWNER_DIGEST_MISMATCH");
        NSMutableDictionary *fields = [@{@"challenge": json, @"details": details} mutableCopy];
        if (binding) fields[@"binding"] = binding;
        packet = [NSJSONSerialization dataWithJSONObject:fields options:0 error:nil];
        if (!packet) return failure("INVALID_ARGUMENT");
    }
    xpc_object_t request = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(request, "instance", instance.UTF8String);
    xpc_dictionary_set_uint64(request, "version", RD_KEY_OWNER_CLI_VERSION);
    xpc_dictionary_set_string(request, "operation", enroll ? "enroll" : "confirm");
    xpc_dictionary_set_data(request, "data", packet.bytes ?: "", packet.length);
    return request;
}

xpc_object_t devOwnerCall(const DevOwner &owner, bool enroll, NSString *json, NSString *digest,
                          NSString *details, NSString *binding) {
    xpc_object_t request = devOwnerRequest(owner.instance, enroll, json, digest, details, binding);
    if (xpc_dictionary_get_string(request, "error")) return request;
    char name[128];
    if (rd_key_service_name(owner.instance.UTF8String, RD_KEY_OWNER, name, sizeof(name))) return failure("INSTANCE_MISMATCH");
    xpc_connection_t peer = xpc_connection_create_mach_service(name, nullptr, 0);
    if (!peer) return failure("HOST_OFFLINE");
    if (xpc_connection_set_peer_code_signing_requirement(peer, owner.requirement.UTF8String)) return failure("ACCESS_DENIED");
    xpc_connection_set_event_handler(peer, ^(xpc_object_t) {});
    xpc_connection_activate(peer);
    xpc_object_t reply = xpc_connection_send_message_with_reply_sync(peer, request);
    xpc_connection_cancel(peer);
    if (xpc_get_type(reply) != XPC_TYPE_DICTIONARY) {
        if (reply == XPC_ERROR_PEER_CODE_SIGNING_REQUIREMENT) return failure("ACCESS_DENIED");
        if (reply == XPC_ERROR_CONNECTION_INVALID) return failure("HOST_OFFLINE");
        if (reply == XPC_ERROR_CONNECTION_INTERRUPTED) return failure("CONNECTION_REJECTED");
        return failure("XPC_ERROR");
    }
    if (xpc_dictionary_get_uint64(reply, "version") != RD_KEY_OWNER_CLI_VERSION) {
        xpc_object_t mismatch = failure("PROTOCOL_UNSUPPORTED");
        xpc_dictionary_set_uint64(mismatch, "version", xpc_dictionary_get_uint64(reply, "version"));
        xpc_dictionary_set_uint64(mismatch, "requiredVersion", RD_KEY_OWNER_CLI_VERSION);
        return mismatch;
    }
    return reply;
}
