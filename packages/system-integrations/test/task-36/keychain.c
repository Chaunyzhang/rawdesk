// This fixture accepts one newly allocated, non-prod absolute instance root.
#include <Security/Security.h>
#include <dlfcn.h>
#include <limits.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/Library/Keychains/test.keychain-db", argv[2]) >= (int)sizeof(path)) return 2;
    SecKeychainRef kc = NULL;
    OSStatus s = SecKeychainSetUserInteractionAllowed(false);
    if (s) { fprintf(stderr, "SecKeychainSetUserInteractionAllowed %d\n", (int)s); return 1; }
    if (!strcmp(argv[1], "create")) {
        char pw[128];
        ssize_t n = read(STDIN_FILENO, pw, sizeof(pw));
        if (n <= 0 || access(path, F_OK) == 0) return 2;
        s = SecKeychainCreate(path, (UInt32)n, pw, false, NULL, &kc);
        memset_s(pw, sizeof(pw), 0, sizeof(pw));
        printf("SecKeychainCreate %d\n", (int)s);
    } else if (!strcmp(argv[1], "delete")) {
        s = SecKeychainOpen(path, &kc);
        if (!s) s = SecKeychainDelete(kc);
        printf("Delete fixture keychain %d\n", (int)s);
        return s != 0;
    } else { return 2; }
    if (!s) {
        typedef OSStatus (*Version)(SecKeychainRef, UInt32 *);
        Version version = (Version)dlsym(RTLD_DEFAULT, "SecKeychainGetKeychainVersion");
        UInt32 v = 0;
        if (!version) return 1;
        s = version(kc, &v);
        printf("Keychain version status %d, measured %u\n", (int)s, (unsigned)v);
        if (v != 512) return 1;
    }
    if (kc) CFRelease(kc);
    return s != 0;
}
