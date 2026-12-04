// The test sandbox denies kern.bootsessionuuid. Substitute this one probe in
// the compiled proxy. All socket credentials, kqueue and MCP code run normally.
#include <spawn.h>
#include <string.h>

#define INTERPOSE_SPAWN(name)                                                   \
    static int test_##name(pid_t *pid, const char *path,                        \
        const posix_spawn_file_actions_t *actions, const posix_spawnattr_t *attr, \
        char *const argv[], char *const env[]) {                                \
        if (!strcmp(path, "/usr/sbin/sysctl") && argv[1] && argv[2] &&          \
            !strcmp(argv[1], "-n") && !strcmp(argv[2], "kern.bootsessionuuid")) { \
            char *const reply[] = {"echo", "fixture-boot", NULL};               \
            return name(pid, "/bin/echo", actions, attr, reply, env);           \
        }                                                                      \
        return name(pid, path, actions, attr, argv, env);                       \
    }                                                                          \
    __attribute__((used, section("__DATA,__interpose")))                        \
    static const struct { const void *replacement, *original; }                 \
        interpose_##name = {(const void *)test_##name, (const void *)name};

INTERPOSE_SPAWN(posix_spawnp)
INTERPOSE_SPAWN(posix_spawn)
