#include "vault.h"
#include "review-source.h"
#include <node_api.h>
#include <v8.h>
#include <openssl/core_names.h>
#include <openssl/evp.h>
#include <openssl/sha.h>
#include <openssl/x509.h>
#include <array>
#include <chrono>
#include <memory>

namespace {
constexpr auto unavailable = "OWNER_KEY_UNAVAILABLE";

std::string sha256(const void *bytes, size_t length) {
    uint8_t digest[SHA256_DIGEST_LENGTH];
    require(SHA256(static_cast<const unsigned char *>(bytes), length, digest) != nullptr, unavailable);
    constexpr char digits[] = "0123456789abcdef";
    std::string result;
    for (auto byte : digest) {
        result.push_back(digits[byte >> 4]);
        result.push_back(digits[byte & 15]);
    }
    return result;
}
std::string hash(const std::string &value) { return sha256(value.data(), value.size()); }

using PrivateKey = std::unique_ptr<EVP_PKEY, decltype(&EVP_PKEY_free)>;
using Pkcs8 = std::unique_ptr<PKCS8_PRIV_KEY_INFO, decltype(&PKCS8_PRIV_KEY_INFO_free)>;

KeyBytes generateKey() {
    PrivateKey key(EVP_PKEY_Q_keygen(nullptr, nullptr, "EC", "prime256v1"), EVP_PKEY_free);
    require(key != nullptr, unavailable);
    Pkcs8 info(EVP_PKEY2PKCS8(key.get()), PKCS8_PRIV_KEY_INFO_free);
    require(info != nullptr, unavailable);
    const int size = i2d_PKCS8_PRIV_KEY_INFO(info.get(), nullptr);
    require(size > 0, unavailable);
    KeyBytes der(size);
    auto *next = der.data();
    require(i2d_PKCS8_PRIV_KEY_INFO(info.get(), &next) == size, unavailable);
    return der;
}
PrivateKey decode(const KeyBytes &bytes) {
    const auto *next = bytes.data();
    Pkcs8 info(d2i_PKCS8_PRIV_KEY_INFO(nullptr, &next, static_cast<long>(bytes.size())), PKCS8_PRIV_KEY_INFO_free);
    require(info && next == bytes.data() + bytes.size(), unavailable);
    PrivateKey key(EVP_PKCS82PKEY(info.get()), EVP_PKEY_free);
    require(key != nullptr, unavailable);
    return key;
}
std::array<uint8_t, 65> publicPoint(EVP_PKEY *key) {
    std::array<uint8_t, 65> point;
    size_t size;
    require(EVP_PKEY_get_octet_string_param(key, OSSL_PKEY_PARAM_PUB_KEY, point.data(), point.size(), &size) == 1 &&
            size == point.size() && point.front() == 4, unavailable);
    return point;
}
std::vector<uint8_t> sign(EVP_PKEY *key, const std::string &bytes) {
    std::unique_ptr<EVP_MD_CTX, decltype(&EVP_MD_CTX_free)> ctx(EVP_MD_CTX_new(), EVP_MD_CTX_free);
    require(ctx && EVP_DigestSignInit(ctx.get(), nullptr, EVP_sha256(), nullptr, key) == 1, unavailable);
    const auto *input = reinterpret_cast<const uint8_t *>(bytes.data());
    size_t size;
    require(EVP_DigestSign(ctx.get(), nullptr, &size, input, bytes.size()) == 1, unavailable);
    std::vector<uint8_t> der(size);
    require(EVP_DigestSign(ctx.get(), der.data(), &size, input, bytes.size()) == 1, unavailable);
    der.resize(size);
    return der;
}

struct Review { std::string prompt; double expiry; };

v8::Local<v8::String> jsText(v8::Isolate *isolate, const std::string &text) {
    v8::Local<v8::String> result;
    require(v8::String::NewFromUtf8(isolate, text.data(), v8::NewStringType::kNormal,
                                    static_cast<int>(text.size())).ToLocal(&result), "INVALID_ARGUMENT");
    return result;
}
template<size_t N> Review review(const char *source, const std::array<std::string, N> &fields) {
    // Only public, immutable strings enter this fresh context. Its code was
    // embedded at build time. The caller cannot supply a caption or verifier.
    auto *isolate = v8::Isolate::GetCurrent();
    v8::HandleScope handles(isolate);
    v8::TryCatch caught(isolate);
    auto context = v8::Context::New(isolate);
    v8::Context::Scope entered(context);
    v8::Local<v8::Script> script;
    v8::Local<v8::Value> fn, result;
    require(v8::Script::Compile(context, jsText(isolate, source)).ToLocal(&script) &&
            script->Run(context).ToLocal(&fn) && fn->IsFunction(), unavailable);
    std::array<v8::Local<v8::Value>, N> args;
    for (size_t i = 0; i < fields.size(); ++i) args[i] = jsText(isolate, fields[i]);
    if (!fn.As<v8::Function>()->Call(context, v8::Undefined(isolate), args.size(), args.data()).ToLocal(&result)) {
        std::string reason = "INVALID_ARGUMENT";
        if (caught.HasCaught()) {
            v8::String::Utf8Value error(isolate, caught.Exception());
            if (*error && std::string(*error) == "Error: INSTANCE_MISMATCH") reason = "INSTANCE_MISMATCH";
            if (*error && std::string(*error) == "Error: OWNER_DIGEST_MISMATCH") reason = "OWNER_DIGEST_MISMATCH";
        }
        throw std::runtime_error(reason);
    }
    require(result->IsObject(), unavailable);
    auto obj = result.As<v8::Object>();
    v8::Local<v8::Value> prompt, expiry;
    require(obj->Get(context, jsText(isolate, "prompt")).ToLocal(&prompt) && prompt->IsString() &&
            obj->Get(context, jsText(isolate, "expiry")).ToLocal(&expiry) && expiry->IsNumber(), unavailable);
    v8::String::Utf8Value text(isolate, prompt);
    require(*text != nullptr, unavailable);
    return {std::string(*text, text.length()), expiry.As<v8::Number>()->Value()};
}
void fresh(double expiry) {
    using namespace std::chrono;
    require(duration_cast<milliseconds>(system_clock::now().time_since_epoch()).count() < expiry,
            "OWNER_CHALLENGE_EXPIRED");
}

std::string text(napi_env env, napi_value value) {
    size_t length;
    require(napi_get_value_string_utf8(env, value, nullptr, 0, &length) == napi_ok, "INVALID_ARGUMENT");
    std::string result(length + 1, '\0');
    require(napi_get_value_string_utf8(env, value, result.data(), result.size(), &length) == napi_ok, "INVALID_ARGUMENT");
    result.resize(length);
    require(result.find('\0') == std::string::npos, "INVALID_ARGUMENT");
    return result;
}
napi_value buffer(napi_env env, std::span<const uint8_t> bytes) {
    napi_value result;
    require(napi_create_buffer_copy(env, bytes.size(), bytes.data(), nullptr, &result) == napi_ok, unavailable);
    return result;
}

enum class Use { Device, Enroll, EnrollDesktop, Confirm };
template<Use use> napi_value invoke(napi_env env, napi_callback_info call) {
    try {
        constexpr size_t expected = use == Use::Confirm ? 6 : use == Use::EnrollDesktop ? 4 : 3;
        size_t count = expected;
        napi_value args[expected];
        require(napi_get_cb_info(env, call, &count, args, nullptr, nullptr) == napi_ok && count == expected, "INVALID_ARGUMENT");
        const auto root = text(env, args[0]), config = text(env, args[1]);
        // The purpose is chosen by the entry point. A device request cannot
        // address a control key even when called directly from another VM.
        const auto slot = "RawDesk/" + hash(root + '\0' + config) + (use == Use::Device ? "/device" : "/owner");
        if constexpr (use == Use::Confirm) {
            const auto control = text(env, args[2]), challenge = text(env, args[3]);
            const auto details = text(env, args[4]), binding = text(env, args[5]);
            const auto approved = review<7>(reviewSource, {config, control, challenge, details, hash(details), binding, hash(binding)});
            fresh(approved.expiry);
            verifyPresence(approved.prompt);
            fresh(approved.expiry);
            auto key = decode(instanceKey(root, slot, {}));
            const auto point = publicPoint(key.get());
            require(control == "control-" + sha256(point.data(), point.size()), unavailable);
            fresh(approved.expiry);
            return buffer(env, sign(key.get(), challenge));
        } else {
            bool provision;
            require(napi_get_value_bool(env, args[2], &provision) == napi_ok, "INVALID_ARGUMENT");
            std::string desktop;
            if constexpr (use == Use::EnrollDesktop) {
                desktop = text(env, args[3]);
                require(desktop.size() == 64 && desktop.find_first_not_of("0123456789abcdef") == std::string::npos, "INVALID_ARGUMENT");
                verifyPresence(review<1>(enrollmentSource, {config}).prompt);
            }
            if constexpr (use == Use::Enroll) verifyPresence("为此 RawDesk 实例登记本人控制端\n" + config);
            auto candidate = provision ? generateKey() : KeyBytes{};
            auto stored = instanceKey(root, slot, candidate);
            if constexpr (use == Use::Device) return buffer(env, stored);
            else {
                auto key = decode(stored);
                const auto point = publicPoint(key.get());
                if constexpr (use == Use::EnrollDesktop) {
                    const auto endorsement = sign(key.get(), "RawDesk/desktop-budget/v1\ncontrol-" + sha256(point.data(), point.size()) + "\n" + desktop);
                    std::vector<uint8_t> result(point.begin(), point.end());
                    result.insert(result.end(), endorsement.begin(), endorsement.end());
                    return buffer(env, result);
                } else return buffer(env, point);
            }
        }
    } catch (const std::exception &error) {
        napi_throw_error(env, nullptr, error.what());
        return nullptr;
    }
}
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor methods[] = {
        {"device", nullptr, invoke<Use::Device>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"enroll", nullptr, invoke<Use::Enroll>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"enrollDesktop", nullptr, invoke<Use::EnrollDesktop>, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"confirm", nullptr, invoke<Use::Confirm>, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    if (napi_define_properties(env, exports, std::size(methods), methods) != napi_ok) return nullptr;
    return exports;
}
