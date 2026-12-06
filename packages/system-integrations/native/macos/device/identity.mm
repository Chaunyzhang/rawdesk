#import <Foundation/Foundation.h>
#import <Security/Security.h>
#include <node_api.h>
#include <stdexcept>
#include <string>
#include "KeyAgentIPC.h"

namespace {
constexpr auto unavailable = "OWNER_KEY_UNAVAILABLE";

std::string text(napi_env env, napi_value value) {
    size_t length;
    if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok || !length)
        throw std::runtime_error("INVALID_ARGUMENT");
    std::string result(length + 1, '\0');
    if (napi_get_value_string_utf8(env, value, &result[0], result.size(), &length) != napi_ok)
        throw std::runtime_error("INVALID_ARGUMENT");
    result.resize(length);
    if (result.find('\0') != std::string::npos) throw std::runtime_error("INVALID_ARGUMENT");
    return result;
}

// Both endpoints authenticate the running peer. The fixed agent knows its
// own keychain location and requests presence only for first enrollment.
NSString *keychainPath(const std::string &root, const std::string &instance, const std::string &device, const char *op) {
    auto reply = rd_key_agent_call(instance.c_str(), root.c_str(), RD_KEY_OWNER, RD_KEY_DEVICE_VERSION,
                                   op, device.data(), device.size(), nullptr);
    if (!reply || !xpc_dictionary_get_bool(reply, "ok")) {
        const char *reason = reply ? xpc_dictionary_get_string(reply, "error") : nullptr;
        throw std::runtime_error(reason ? reason : unavailable);
    }
    size_t size = 0;
    const void *bytes = xpc_dictionary_get_data(reply, "data", &size);
    NSString *path = bytes ? [[NSString alloc] initWithBytes:bytes length:size encoding:NSUTF8StringEncoding] : nil;
    char canonical[PATH_MAX];
    if (!path || rd_key_paths(instance.c_str(), root.c_str(), path.fileSystemRepresentation, "system", canonical) ||
        canonical != root) throw std::runtime_error("INSTANCE_MISMATCH");
    return path;
}

void checked(OSStatus status) {
    if (status == errSecInteractionNotAllowed || status == errSecAuthFailed) throw std::runtime_error("OWNER_KEY_LOCKED");
    if (status != errSecSuccess) throw std::runtime_error(unavailable);
}

NSData *deviceKey(const std::string &root, const std::string &instance, const std::string &device, NSData *candidate) {
    NSString *path = keychainPath(root, instance, device, "open-device");
    SecKeychainRef chain = nullptr;
    checked(SecKeychainOpen(path.fileSystemRepresentation, &chain));
    id chainObject = CFBridgingRelease(chain);
    SecKeychainStatus state;
    checked(SecKeychainGetStatus(chain, &state));
    if (!(state & kSecUnlockStateStatus)) throw std::runtime_error("OWNER_KEY_LOCKED");
    char name[128];
    if (rd_key_service_name(instance.c_str(), RD_KEY_OWNER, name, sizeof(name))) throw std::runtime_error("INSTANCE_MISMATCH");
    NSDictionary *item = @{(__bridge id)kSecClass: (__bridge id)kSecClassGenericPassword,
        (__bridge id)kSecAttrService: [@(name) stringByAppendingString:@".device-tls"],
        (__bridge id)kSecAttrAccount: @(device.c_str()), (__bridge id)kSecUseDataProtectionKeychain: @NO};
    NSMutableDictionary *query = [item mutableCopy];
    query[(__bridge id)kSecMatchSearchList] = @[chainObject];
    query[(__bridge id)kSecReturnData] = @YES;
    query[(__bridge id)kSecUseAuthenticationUI] = (__bridge id)kSecUseAuthenticationUIFail;
    CFTypeRef value = nullptr;
    OSStatus status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &value);
    if (status == errSecItemNotFound && candidate.length) {
        if (![path isEqualToString:keychainPath(root, instance, device, "enroll-device")]) throw std::runtime_error("INSTANCE_MISMATCH");
        NSMutableDictionary *entry = [item mutableCopy];
        entry[(__bridge id)kSecUseKeychain] = chainObject;
        entry[(__bridge id)kSecValueData] = candidate;
        status = SecItemAdd((__bridge CFDictionaryRef)entry, nullptr);
        if (status != errSecDuplicateItem) checked(status);
        status = SecItemCopyMatching((__bridge CFDictionaryRef)query, &value);
    }
    checked(status);
    NSData *key = CFBridgingRelease(value);
    if (![key isKindOfClass:NSData.class] || !key.length) throw std::runtime_error(unavailable);
    return key;
}

napi_value openDevice(napi_env env, napi_callback_info call) {
    @autoreleasepool {
        try {
            size_t argc = 4, size = 0;
            napi_value args[4], result;
            void *candidate;
            if (napi_get_cb_info(env, call, &argc, args, nullptr, nullptr) != napi_ok || argc != 4 ||
                napi_get_buffer_info(env, args[3], &candidate, &size) != napi_ok) throw std::runtime_error("INVALID_ARGUMENT");
            NSData *key = deviceKey(text(env, args[0]), text(env, args[1]), text(env, args[2]),
                                    [NSData dataWithBytesNoCopy:candidate length:size freeWhenDone:NO]);
            if (napi_create_buffer_copy(env, key.length, key.bytes, nullptr, &result) != napi_ok)
                throw std::runtime_error(unavailable);
            return result;
        } catch (const std::exception &error) {
            napi_throw_error(env, nullptr, error.what());
            return nullptr;
        }
    }
}
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor method = {"device", nullptr, openDevice, nullptr, nullptr, nullptr, napi_default, nullptr};
    return napi_define_properties(env, exports, 1, &method) == napi_ok ? exports : nullptr;
}
