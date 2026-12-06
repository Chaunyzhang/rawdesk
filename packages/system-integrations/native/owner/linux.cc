#include "vault.h"
#include <fcntl.h>
#include <libsecret/secret.h>
#include <memory>
#include <polkit/polkit.h>
#include <sys/file.h>
#include <unistd.h>

namespace {
template<class T> auto object(T *pointer) {
    return std::unique_ptr<T, decltype(&g_object_unref)>(pointer, g_object_unref);
}
struct Directory {
    int fd;
    ~Directory() { if (fd >= 0) close(fd); }
};
void checkSecret(GError *error) {
    if (!error) return;
    if (g_error_matches(error, SECRET_ERROR, SECRET_ERROR_IS_LOCKED)) throw std::runtime_error("OWNER_KEY_LOCKED");
    if (g_error_matches(error, G_IO_ERROR, G_IO_ERROR_CANCELLED)) throw std::runtime_error("OWNER_CANCELLED");
    throw std::runtime_error("OWNER_KEY_UNAVAILABLE");
}
}

KeyBytes instanceKey(const std::string &root, const std::string &service, std::span<const uint8_t> candidate) {
    // Serialize first provision across independent clients, including after one dies.
    Directory lock{open(root.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC)};
    require(lock.fd >= 0 && flock(lock.fd, LOCK_EX) == 0, "OWNER_KEY_UNAVAILABLE");
    g_autoptr(GError) error = nullptr;
    auto store = object(secret_service_get_sync(SECRET_SERVICE_OPEN_SESSION, nullptr, &error));
    checkSecret(error);
    require(store != nullptr, "OWNER_KEY_UNAVAILABLE");
    auto collection = object(secret_collection_for_alias_sync(store.get(), SECRET_COLLECTION_DEFAULT,
        SECRET_COLLECTION_NONE, nullptr, &error));
    checkSecret(error);
    require(collection != nullptr, "OWNER_KEY_UNAVAILABLE");
    require(!secret_collection_get_locked(collection.get()), "OWNER_KEY_LOCKED");

    static const SecretSchema schema = {"org.rawdesk.InstanceKey", SECRET_SCHEMA_NONE,
        {{"service", SECRET_SCHEMA_ATTRIBUTE_STRING}, {nullptr, SECRET_SCHEMA_ATTRIBUTE_STRING}}};
    g_autoptr(GHashTable) attributes = secret_attributes_build(&schema, "service", service.c_str(), nullptr);
    const auto freeItems = [](GList *items) { g_list_free_full(items, g_object_unref); };
    std::unique_ptr<GList, decltype(freeItems)> items(secret_collection_search_sync(collection.get(), &schema,
        attributes, static_cast<SecretSearchFlags>(SECRET_SEARCH_ALL | SECRET_SEARCH_LOAD_SECRETS),
        nullptr, &error), freeItems);
    checkSecret(error);
    if (items) {
        require(!items->next, "OWNER_KEY_UNAVAILABLE");
        auto *item = SECRET_ITEM(items->data);
        require(!secret_item_get_locked(item), "OWNER_KEY_LOCKED");
        g_autoptr(SecretValue) value = secret_item_get_secret(item);
        require(value != nullptr, "OWNER_KEY_UNAVAILABLE");
        gsize length = 0;
        const auto *bytes = secret_value_get(value, &length);
        require(bytes && length, "OWNER_KEY_UNAVAILABLE");
        return KeyBytes(bytes, bytes + length);
    }

    require(!candidate.empty(), "OWNER_KEY_UNAVAILABLE");
    g_autoptr(SecretValue) value = secret_value_new(reinterpret_cast<const char *>(candidate.data()), candidate.size(),
                                                     "application/octet-stream");
    auto item = object(secret_item_create_sync(collection.get(), &schema, attributes, service.c_str(), value,
                                               SECRET_ITEM_CREATE_NONE, nullptr, &error));
    checkSecret(error);
    require(item != nullptr, "OWNER_KEY_UNAVAILABLE");
    return KeyBytes(candidate.begin(), candidate.end());
}

void verifyPresence(const std::string &message) {
    g_autoptr(GError) error = nullptr;
    auto bus = object(g_bus_get_sync(G_BUS_TYPE_SYSTEM, nullptr, &error));
    require(bus != nullptr, "OWNER_AUTH_UNAVAILABLE");
    // Use our authenticated unique bus name. No PID lookup or inherited token.
    auto subject = object(polkit_system_bus_name_new(g_dbus_connection_get_unique_name(bus.get())));
    auto authority = object(polkit_authority_get_sync(nullptr, &error));
    require(authority != nullptr, "OWNER_AUTH_UNAVAILABLE");
    auto details = object(polkit_details_new());
    polkit_details_insert(details.get(), "rawdesk.operation", message.c_str());
    const auto action = "org.rawdesk.confirm.u" + std::to_string(getuid());
    auto check = [&](PolkitCheckAuthorizationFlags flags) {
        auto result = object(polkit_authority_check_authorization_sync(authority.get(), subject.get(), action.c_str(),
            details.get(), flags, nullptr, &error));
        require(result != nullptr, "OWNER_AUTH_UNAVAILABLE");
        return result;
    };
    // A site policy granting this silently cannot attest to this transaction.
    auto pending = check(POLKIT_CHECK_AUTHORIZATION_FLAGS_NONE);
    require(polkit_authorization_result_get_is_challenge(pending.get()) &&
            !polkit_authorization_result_get_retains_authorization(pending.get()), "OWNER_AUTH_UNAVAILABLE");
    auto result = check(POLKIT_CHECK_AUTHORIZATION_FLAGS_ALLOW_USER_INTERACTION);
    if (polkit_authorization_result_get_dismissed(result.get())) throw std::runtime_error("OWNER_CANCELLED");
    require(polkit_authorization_result_get_is_authorized(result.get()), "OWNER_AUTH_UNAVAILABLE");
}
