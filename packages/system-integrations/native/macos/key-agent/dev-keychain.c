// The non-prod LaunchAgent execs its fixed agent in the same launchd job after unlocking.
#define __STDC_WANT_LIB_EXT1__ 1
#include "KeyAgentIPC.h"
#include <Security/Security.h>
#include <dlfcn.h>
#include <fcntl.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <unistd.h>

static void check(OSStatus result, const char *operation) {
    if (result) {
        fprintf(stderr, "%s: %d\n", operation, (int)result);
        exit(1);
    }
}

int main(int argc, char **argv) {
    int prepare = argc == 2 && strcmp(argv[1], "prepare") == 0;
    if (argc != 1 && !prepare) return 2;
    char executable[PATH_MAX], root[PATH_MAX], path[PATH_MAX], canonical[PATH_MAX];
    uint32_t capacity = sizeof(executable);
    if (_NSGetExecutablePath(executable, &capacity) || !realpath(executable, root)) return 1;
    char *bin = strrchr(root, '/');
    if (!bin) return 1;
    *bin = 0;
    bin = strrchr(root, '/');
    if (!bin || strcmp(bin, "/bin")) return 1;
    *bin = 0;
    if (!strcasecmp(RAWDESK_DEV_ID, "prod") ||
        snprintf(path, sizeof(path), "%s/Library/Keychains/test.keychain-db", root) >= (int)sizeof(path) ||
        rd_key_paths(RAWDESK_DEV_ID, root, path, "simulated", canonical) || strcmp(canonical, root)) {
        fputs("INSTANCE_MISMATCH: invalid development keychain path\n", stderr);
        return 1;
    }
    if (chdir(root)) { perror("instance root"); return 1; }
    int fd = open("test-keychain.password", O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    struct stat st;
    // The installer writes 32 random bytes as hex plus one newline, in an owner-only file.
    char password[65];
    if (fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_uid != getuid() ||
        (st.st_mode & 0777) != 0600 || st.st_size != sizeof(password) ||
        read(fd, password, sizeof(password)) != sizeof(password) || password[64] != '\n') {
        fputs("Missing or invalid private test-keychain.password\n", stderr);
        return 1;
    }
    close(fd);
    check(SecKeychainSetUserInteractionAllowed(false), "Disable keychain prompts");
    SecKeychainRef keychain = NULL;
    int create = prepare && access(path, F_OK) != 0;
    OSStatus status;
    if (create) status = SecKeychainCreate(path, 64, password, false, NULL, &keychain);
    else {
        status = SecKeychainOpen(path, &keychain);
        if (!status) status = SecKeychainUnlock(keychain, 64, password, true);
    }
    memset_s(password, sizeof(password), 0, sizeof(password));
    check(status, create ? "Create instance test keychain" : "Unlock instance test keychain");
    if (prepare) {
        typedef OSStatus (*GetVersion)(SecKeychainRef, UInt32 *);
        GetVersion version = (GetVersion)dlsym(RTLD_DEFAULT, "SecKeychainGetKeychainVersion");
        if (!version) { fputs("SecKeychainGetKeychainVersion unavailable\n", stderr); return 1; }
        UInt32 measured = 0;
        check(version(keychain, &measured), "Read keychain version");
        if (measured != 512) { fprintf(stderr, "Unexpected test keychain version %u\n", (unsigned)measured); return 1; }
        SecKeychainSettings settings = { SEC_KEYCHAIN_SETTINGS_VERS1, false, false, INT_MAX };
        check(SecKeychainSetSettings(keychain, &settings), "Set keychain lock settings");
        SecKeychainSettings actual = { SEC_KEYCHAIN_SETTINGS_VERS1, true, 0xff, 0 };
        check(SecKeychainCopySettings(keychain, &actual), "Read keychain lock settings");
        // Security.framework versions that return only the persisted timeout leave
        // useLockInterval untouched. INT_MAX is their encoding of disabled idle lock.
        if (actual.useLockInterval == 0xff) actual.useLockInterval = actual.lockInterval != INT_MAX;
        printf("keychain version=%u lockOnSleep=%d idleLock=%d\n", (unsigned)measured,
               actual.lockOnSleep, actual.useLockInterval);
        CFRelease(keychain);
        return actual.lockOnSleep || actual.useLockInterval || actual.lockInterval != INT_MAX;
    }
    CFRelease(keychain);
    execl("bin/RawDeskKeyAgent", "RawDeskKeyAgent", (char *)NULL);
    perror("exec RawDeskKeyAgent");
    return 1;
}
