#pragma once
#include <openssl/crypto.h>
#include <cstdint>
#include <span>
#include <stdexcept>
#include <string>
#include <vector>

inline void require(bool condition, const char *code) {
    if (!condition) throw std::runtime_error(code);
}

struct KeyBytes : std::vector<uint8_t> {
    using std::vector<uint8_t>::vector;
    KeyBytes(KeyBytes &&) = default;
    ~KeyBytes() { if (!empty()) OPENSSL_cleanse(data(), size()); }
};

KeyBytes instanceKey(const std::string &root, const std::string &service, std::span<const uint8_t> candidate);
void verifyPresence(const std::string &message);
