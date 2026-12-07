#import <Foundation/Foundation.h>
#include "KeyAgentIPC.h"
#ifdef RAWDESK_DEVELOPMENT_OWNER
#include "dev-owner.h"
#endif
#include <node_api.h>
#include <pwd.h>
#include <unistd.h>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <string>

namespace {
struct Failure { const char *reason; };

NSString *launchInstance(NSArray<NSString *> *args) {
    for (NSUInteger i = 1; i < args.count; ++i) {
        if ([args[i] hasPrefix:@"--instance="]) return [args[i] substringFromIndex:11];
        if ([args[i] isEqual:@"--instance"] && i + 1 < args.count) return args[i + 1];
    }
    throw Failure{"INSTANCE_MISMATCH"};
}

NSString *instanceRoot(NSString *instance, NSArray<NSString *> *args) {
    if (![instance isEqual:@"prod"]) {
        NSString *prefix = @"--instance-root=";
        for (NSString *arg in args) {
            if ([arg hasPrefix:prefix]) return [arg substringFromIndex:prefix.length];
        }
    }
    // Match the fixed agent's account home even if the process inherited another HOME.
    struct passwd account, *found = nullptr;
    char buffer[16384], home[PATH_MAX];
    if (getpwuid_r(getuid(), &account, buffer, sizeof(buffer), &found) || !found || !realpath(account.pw_dir, home))
        throw Failure{"INSTANCE_MISMATCH"};
    return [NSString stringWithFormat:@"%s/Library/Application Support/RawDesk/instances/%@", home, instance];
}

#ifdef RAWDESK_DEVELOPMENT_OWNER
const DevOwner &developmentOwner() {
    static const DevOwner owner = [] {
        NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
        NSUInteger instances = 0, roots = 0;
        for (NSString *arg in args) {
            if ([arg isEqual:@"--instance"] || [arg hasPrefix:@"--instance="]) ++instances;
            if ([arg isEqual:@"--instance-root"]) throw Failure{"INSTANCE_MISMATCH"};
            if ([arg hasPrefix:@"--instance-root="]) ++roots;
        }
        if (instances != 1 || roots > 1) throw Failure{"INSTANCE_MISMATCH"};
        NSString *instance = launchInstance(args);
        DevOwner verified = devOwner(instance, instanceRoot(instance, args));
        if (!verified.requirement) throw Failure{"INSTANCE_MISMATCH"};
        return verified;
    }();
    return owner;
}
#endif

void check(napi_status status) {
    if (status != napi_ok) throw Failure{"INVALID_ARGUMENT"};
}

napi_value jsString(napi_env env, NSString *text) {
    NSData *utf8 = [text dataUsingEncoding:NSUTF8StringEncoding];
    napi_value value;
    check(napi_create_string_utf8(env, utf8.length ? static_cast<const char *>(utf8.bytes) : "", utf8.length, &value));
    return value;
}

NSString *nativeString(napi_env env, napi_value value) {
    size_t size;
    check(napi_get_value_string_utf8(env, value, nullptr, 0, &size));
    std::string buffer(size + 1, '\0');
    check(napi_get_value_string_utf8(env, value, buffer.data(), buffer.size(), &size));
    return [[NSString alloc] initWithBytes:buffer.data() length:size encoding:NSUTF8StringEncoding];
}

napi_value call(napi_env env, napi_value receiver, const char *method, size_t count, napi_value *args) {
    napi_value function, result;
    check(napi_get_named_property(env, receiver, method, &function));
    check(napi_call_function(env, receiver, function, count, args, &result));
    return result;
}

napi_value jsonCall(napi_env env, const char *method, napi_value value) {
    napi_value global, json;
    check(napi_get_global(env, &global));
    check(napi_get_named_property(env, global, "JSON", &json));
    return call(env, json, method, 1, &value);
}

// Use JavaScript's JSON spelling and UTF-16 key order, including numeric-looking
// property names. Arrays retain their order. Every member of the snapshot is signed.
void encode(napi_env env, napi_value value, NSMutableString *bytes) {
    napi_valuetype type;
    check(napi_typeof(env, value, &type));
    if (type != napi_object) {
        [bytes appendString:nativeString(env, jsonCall(env, "stringify", value))];
        return;
    }
    bool array;
    check(napi_is_array(env, value, &array));
    napi_value items = value;
    if (!array) {
        check(napi_get_all_property_names(env, value, napi_key_own_only, napi_key_enumerable, napi_key_numbers_to_strings, &items));
        call(env, items, "sort", 0, nullptr);
    }
    uint32_t count;
    check(napi_get_array_length(env, items, &count));
    [bytes appendString:array ? @"[" : @"{"];
    for (uint32_t i = 0; i < count; ++i) {
        if (i) [bytes appendString:@","];
        napi_value item;
        check(napi_get_element(env, items, i, &item));
        if (!array) {
            napi_value key = item;
            [bytes appendString:nativeString(env, jsonCall(env, "stringify", key))];
            [bytes appendString:@":"];
            check(napi_get_property(env, value, key, &item));
        }
        encode(env, item, bytes);
    }
    [bytes appendString:array ? @"]" : @"}"];
}

NSString *snapshot(napi_env env, napi_value challenge) {
    napi_value frozen = jsonCall(env, "parse", jsonCall(env, "stringify", challenge));
    NSMutableString *json = [NSMutableString string];
    encode(env, frozen, json);
    return [json copy];
}

struct Work {
    bool enroll = false, cancelled = false;
    NSString *json = nil, *digest = nil, *control = nil, *endorsement = nil;
#ifdef RAWDESK_DEVELOPMENT_OWNER
    NSString *details = nil, *binding = nil;
#endif
    NSData *output = nil;
    std::string failure;
    uint64_t version = 0, requiredVersion = 0;
    napi_async_work work = nullptr;
    napi_deferred deferred = nullptr;
};

bool nonempty(id value) { return [value isKindOfClass:NSString.class] && [value length] > 0; }

void perform(napi_env, void *data) {
    Work &job = *static_cast<Work *>(data);
    @autoreleasepool {
        try {
#ifdef RAWDESK_DEVELOPMENT_OWNER
            xpc_object_t reply = devOwnerCall(developmentOwner(), job.enroll, job.json, job.digest, job.details, job.binding);
#else
            NSArray<NSString *> *args = NSProcessInfo.processInfo.arguments;
            NSString *instance = launchInstance(args);
            NSString *root = instanceRoot(instance, args);
            NSData *message = [job.json dataUsingEncoding:NSUTF8StringEncoding];
            // The shared client checks the root and pins the service. Only the
            // agent can access the control key and confirm this particular call.
            xpc_object_t reply = rd_key_agent_call(instance.UTF8String, root.UTF8String,
                RD_KEY_OWNER, RD_KEY_OWNER_VERSION, job.enroll ? "enroll" : "confirm",
                message.bytes, message.length, job.digest.UTF8String);
#endif
            if (!xpc_dictionary_get_bool(reply, "ok")) {
                const char *reason = xpc_dictionary_get_string(reply, "error");
                if (reason && strcmp(reason, "OWNER_CANCELLED") == 0) job.cancelled = true;
                else {
                    job.failure = reason ? reason : "OWNER_AUTH_UNAVAILABLE";
                    job.version = xpc_dictionary_get_uint64(reply, "version");
                    job.requiredVersion = xpc_dictionary_get_uint64(reply, "requiredVersion");
                }
                return;
            }
            size_t length = 0;
            const void *bytes = xpc_dictionary_get_data(reply, "data", &length);
            if (!bytes || !length) throw Failure{"OWNER_KEY_UNAVAILABLE"};
            job.output = [NSData dataWithBytes:bytes length:length];
            if (job.enroll) {
                NSDictionary *record = [NSJSONSerialization JSONObjectWithData:job.output options:0 error:nil];
                if (![record isKindOfClass:NSDictionary.class] || !nonempty(record[@"controlId"]) || !nonempty(record[@"publicKey"]))
                    throw Failure{"OWNER_KEY_UNAVAILABLE"};
                job.control = record[@"controlId"];
                if (job.json) {
                    if (!nonempty(record[@"endorsement"])) throw Failure{"PROTOCOL_UNSUPPORTED"};
                    job.endorsement = record[@"endorsement"];
                }
                job.output = [[NSData alloc] initWithBase64EncodedString:record[@"publicKey"] options:0];
                if (job.output.length != 65 || static_cast<const uint8_t *>(job.output.bytes)[0] != 4)
                    throw Failure{"OWNER_KEY_UNAVAILABLE"};
            }
        } catch (const Failure &failure) { job.failure = failure.reason; }
    }
}

NSString *base64url(NSData *data) {
    NSString *base64 = [data base64EncodedStringWithOptions:0];
    return [[[base64 stringByReplacingOccurrencesOfString:@"+" withString:@"-"]
        stringByReplacingOccurrencesOfString:@"/" withString:@"_"] stringByReplacingOccurrencesOfString:@"=" withString:@""];
}

void reject(napi_env env, const Work &job, const char *reason) {
    bool pending = false;
    napi_is_exception_pending(env, &pending);
    if (pending) { napi_value ignored; napi_get_and_clear_last_exception(env, &ignored); }
    napi_value key, error;
    napi_create_string_utf8(env, reason, NAPI_AUTO_LENGTH, &key);
    napi_create_error(env, key, key, &error);
    if (job.failure == "PROTOCOL_UNSUPPORTED" && (job.version || job.requiredVersion)) {
        napi_value version, required;
        napi_create_double(env, job.version, &version);
        napi_create_double(env, job.requiredVersion, &required);
        napi_set_named_property(env, error, "version", version);
        napi_set_named_property(env, error, "requiredVersion", required);
    }
    napi_reject_deferred(env, job.deferred, error);
}

void complete(napi_env env, napi_status status, void *data) {
    std::unique_ptr<Work> job(static_cast<Work *>(data));
    try {
        if (status != napi_ok) throw Failure{"OWNER_AUTH_UNAVAILABLE"};
        if (!job->failure.empty()) throw Failure{job->failure.c_str()};
        napi_value result;
        if (job->cancelled) result = jsString(env, @"cancelled");
        else if (job->enroll) {
            napi_value jwk;
            check(napi_create_object(env, &jwk));
            check(napi_set_named_property(env, jwk, "kty", jsString(env, @"EC")));
            check(napi_set_named_property(env, jwk, "crv", jsString(env, @"P-256")));
            check(napi_set_named_property(env, jwk, "x", jsString(env, base64url([job->output subdataWithRange:NSMakeRange(1,32)]))));
            check(napi_set_named_property(env, jwk, "y", jsString(env, base64url([job->output subdataWithRange:NSMakeRange(33,32)]))));
            check(napi_create_object(env, &result));
            check(napi_set_named_property(env, result, "controlId", jsString(env, job->control)));
            check(napi_set_named_property(env, result, "publicKey", jwk));
            if (job->endorsement) check(napi_set_named_property(env, result, "endorsement", jsString(env, job->endorsement)));
        } else {
            check(napi_create_object(env, &result));
            check(napi_set_named_property(env, result, "challenge", jsonCall(env, "parse", jsString(env, job->json))));
            check(napi_set_named_property(env, result, "signature", jsString(env, [job->output base64EncodedStringWithOptions:0])));
        }
        check(napi_resolve_deferred(env, job->deferred, result));
    } catch (const Failure &error) { reject(env, *job, error.reason); }
    napi_delete_async_work(env, job->work);
}

napi_value start(napi_env env, napi_callback_info info) {
    auto job = std::make_unique<Work>();
    napi_value promise;
    if (napi_create_promise(env, &job->deferred, &promise) != napi_ok) return nullptr;
    try {
        napi_value args[5]; // Four supported arguments plus one to detect excess input.
        size_t argc = sizeof(args) / sizeof(args[0]);
        void *mode;
        check(napi_get_cb_info(env, info, &argc, args, nullptr, &mode));
        job->enroll = mode != nullptr;
        if (job->enroll) {
            if (argc > 1) throw Failure{"INVALID_ARGUMENT"};
            if (argc == 1) {
                job->json = nativeString(env, args[0]);
                NSCharacterSet *hex = [NSCharacterSet characterSetWithCharactersInString:@"0123456789abcdef"];
                if (job->json.length != 64 || [job->json rangeOfCharacterFromSet:hex.invertedSet].location != NSNotFound)
                    throw Failure{"INVALID_ARGUMENT"};
            }
        } else {
#ifdef RAWDESK_DEVELOPMENT_OWNER
            if (argc != 3 && argc != 4) throw Failure{"INVALID_ARGUMENT"};
            job->details = nativeString(env, args[2]);
            if (argc == 4) {
                napi_valuetype type;
                check(napi_typeof(env, args[3], &type));
                if (type != napi_undefined) job->binding = nativeString(env, args[3]);
            }
#else
            if (argc != 2) throw Failure{"INVALID_ARGUMENT"};
#endif
            job->json = snapshot(env, args[0]);
            job->digest = nativeString(env, args[1]);
        }
        check(napi_create_async_work(env, nullptr, jsString(env, @"RawDesk owner confirmation"),
                                     perform, complete, job.get(), &job->work));
        check(napi_queue_async_work(env, job->work));
        job.release();
    } catch (const Failure &error) {
        if (job->work) napi_delete_async_work(env, job->work);
        reject(env, *job, error.reason);
    }
    return promise;
}
} // namespace

NAPI_MODULE_INIT() {
#ifdef RAWDESK_DEVELOPMENT_OWNER
    try {
        @autoreleasepool { developmentOwner(); }
    } catch (const Failure &error) {
        napi_throw_error(env, error.reason, error.reason);
        return nullptr;
    }
#endif
    static bool enrollment = true;
    napi_property_descriptor methods[] = {
        {"confirmAndSign", nullptr, start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"enrollControl", nullptr, start, nullptr, nullptr, nullptr, napi_default, &enrollment},
    };
    if (napi_define_properties(env, exports, 2, methods) != napi_ok) return nullptr;
    return exports;
}
