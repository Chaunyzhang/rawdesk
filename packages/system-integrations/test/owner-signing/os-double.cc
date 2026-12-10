#include "vault.h"
#include <cstdlib>
#include <map>
namespace { std::map<std::string, std::vector<uint8_t>> slots; }
KeyBytes instanceKey(const std::string &, const std::string &service, std::span<const uint8_t> candidate) {
    require(!std::getenv("RAWDESK_TEST_LOCKED"), "OWNER_KEY_LOCKED");
    if (!slots.count(service)) {
        require(!candidate.empty(), "OWNER_KEY_UNAVAILABLE");
        slots[service] = std::vector<uint8_t>(candidate.begin(), candidate.end());
    }
    const auto &s = slots.at(service);
    return KeyBytes(s.begin(), s.end());
}
void verifyPresence(const std::string &) {
    require(!std::getenv("RAWDESK_TEST_CANCEL"), "OWNER_CANCELLED");
}
