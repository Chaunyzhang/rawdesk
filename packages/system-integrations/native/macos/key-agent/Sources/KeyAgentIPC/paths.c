#include "KeyAgentIPC.h"
#include <CommonCrypto/CommonDigest.h>
#include <errno.h>
#include <pwd.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static int valid_id(const char *id) {
    const char *chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    return id && *id && strchr(chars, id[0]) && strspn(id, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-") == strlen(id);
}

static int join(char *out, const char *a, const char *b) {
    int n = snprintf(out, PATH_MAX, "%s/%s", a, b);
    return n >= 0 && n < PATH_MAX;
}

// realpath needs an existing leaf. Resolve the longest existing ancestor without
// treating a dangling symlink as a future directory or silently skipping "..".
static int resolve(const char *path, char *out) {
    if (!path || *path != '/' || strlen(path) >= PATH_MAX) return 0;
    if (realpath(path, out)) return 1;
    struct stat st;
    if (errno != ENOENT || lstat(path, &st) == 0 || errno != ENOENT) return 0;
    char parent[PATH_MAX], base[PATH_MAX];
    strlcpy(parent, path, sizeof(parent));
    char *slash = strrchr(parent, '/');
    if (!slash || !slash[1] || !strcmp(slash+1, ".") || !strcmp(slash+1, "..")) return 0;
    strlcpy(base, slash+1, sizeof(base));
    if (slash == parent) slash[1] = 0; else *slash = 0;
    char prefix[PATH_MAX];
    return resolve(parent, prefix) && join(out, !strcmp(prefix, "/") ? "" : prefix, base);
}

static int within(const char *base, const char *path) {
    size_t n = strlen(base);
    return !strncasecmp(base, path, n) && (!path[n] || path[n] == '/');
}

int rd_key_inside(const char *canonical_root, const char *path) {
    char actual[PATH_MAX];
    if (!canonical_root || !resolve(path, actual)) return 0;
    size_t n = strlen(canonical_root);
    return !strncmp(canonical_root, actual, n) && actual[n] == '/';
}

static int account_paths(char *prod, char *login) {
    struct passwd pwd, *account = NULL;
    char buffer[16384], home[PATH_MAX];
    if (getpwuid_r(getuid(), &pwd, buffer, sizeof(buffer), &account) || !account ||
        !realpath(pwd.pw_dir, home)) return 0;
    return join(prod, home, "Library/Application Support/RawDesk/instances/prod") &&
           join(login, home, "Library/Keychains/login.keychain-db");
}

int rd_key_root(const char *instance, const char *root, char *out) {
    char prod[PATH_MAX], login[PATH_MAX], actual_prod[PATH_MAX];
    if (!out || !valid_id(instance) || !account_paths(prod, login) ||
        !resolve(root, out) || !resolve(prod, actual_prod)) return -1;
    if (!strcmp(instance, "prod"))
        return strcmp(root, prod) || strcmp(out, prod) ? -1 : 0;
    return !strcmp(out, "/") || within(actual_prod, out) || within(out, actual_prod) ||
           within(prod, out) || within(out, prod) ? -1 : 0;
}

int rd_key_paths(const char *instance, const char *root, const char *keychain, const char *backend, char *out) {
    char prod[PATH_MAX], login[PATH_MAX], expected[PATH_MAX], actual[PATH_MAX];
    if (!backend || !keychain || rd_key_root(instance, root, out) || !account_paths(prod, login)) return -1;
    if (!strcmp(instance, "prod")) {
        return !strcmp(backend, "system") && !strcmp(keychain, login) &&
               resolve(keychain, actual) && !strcmp(actual, login) ? 0 : -1;
    }
    if (strcmp(backend, "system") && strcmp(backend, "simulated")) return -1;
    if (!join(expected, out, "Library/Keychains/test.keychain-db") || !resolve(keychain, actual) ||
        strcmp(actual, expected) || !resolve(expected, actual) || strcmp(actual, expected)) return -1;
    char actual_login[PATH_MAX];
    if (!resolve(login, actual_login) || !strcasecmp(actual_login, actual)) return -1;
    struct stat st;
    if (lstat(actual, &st) == 0) return S_ISREG(st.st_mode) && st.st_nlink == 1 ? 0 : -1;
    return errno == ENOENT ? 0 : -1;
}

int rd_key_service_name(const char *instance, rd_key_service service, char *name, size_t capacity) {
    if (!valid_id(instance) || !name || (service != RD_KEY_OWNER && service != RD_KEY_BUILD)) return -1;
    unsigned char digest[CC_SHA256_DIGEST_LENGTH];
    CC_SHA256(instance, (CC_LONG)strlen(instance), digest);
    char tag[2 * sizeof(digest) + 1];
    for (size_t i = 0; i < sizeof(digest); i++) snprintf(tag+2*i, 3, "%02x", digest[i]);
    int n = snprintf(name, capacity, "com.rawdesk.keyagent.%s.%s", tag, service == RD_KEY_OWNER ? "owner" : "build");
    return n >= 0 && (size_t)n < capacity ? 0 : -1;
}
