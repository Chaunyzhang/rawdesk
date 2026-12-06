#import <Foundation/Foundation.h>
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

napi_value openDevice(napi_env env, napi_callback_info call) {
    @autoreleasepool {
        try {
            size_t argc = 3, size = 0;
            napi_value args[3], result;
            if (napi_get_cb_info(env, call, &argc, args, nullptr, nullptr) != napi_ok || argc != 3)
                throw std::runtime_error("INVALID_ARGUMENT");
            const auto root = text(env, args[0]), instance = text(env, args[1]), device = text(env, args[2]);
            auto reply = rd_key_agent_call(instance.c_str(), root.c_str(), RD_KEY_OWNER, RD_KEY_DEVICE_VERSION,
                                           "device-key", device.data(), device.size(), nullptr);
            if (!reply || !xpc_dictionary_get_bool(reply, "ok")) {
                const char *reason = reply ? xpc_dictionary_get_string(reply, "error") : nullptr;
                throw std::runtime_error(reason ? reason : unavailable);
            }
            const void *der = xpc_dictionary_get_data(reply, "data", &size);
            if (!der || !size || napi_create_buffer_copy(env, size, der, nullptr, &result) != napi_ok)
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
