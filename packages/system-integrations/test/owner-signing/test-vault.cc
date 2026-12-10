#include "vault.h"
#include <cstdlib>
#include <fstream>
#include <map>

// The production addon owns enrollment, review and signing. Only the OS vault
// and the person's answer are substituted, inside this test's temporary root.
KeyBytes instanceKey(const std::string &root, const std::string &service, std::span<const uint8_t> candidate) {
    static std::map<std::pair<std::string, std::string>, KeyBytes> items;
    auto id = std::make_pair(root, service);
    auto record = items.find(id);
    if (record == items.end()) {
        require(!candidate.empty(), "OWNER_KEY_UNAVAILABLE");
        record = items.emplace(id, KeyBytes(candidate.begin(), candidate.end())).first;
    }
    return KeyBytes(record->second.begin(), record->second.end());
}

void verifyPresence(const std::string &message) {
    if (const char *review = std::getenv("RAWDESK_TEST_REVIEW"); review && *review) {
        std::ofstream(review, std::ios::app) << message << "\n";
    }
    const char *approval = std::getenv("RAWDESK_TEST_APPROVAL");
    require(approval && *approval && std::ifstream(approval).good(), "OWNER_CANCELLED");
}
