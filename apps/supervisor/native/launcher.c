// xcrun clang -std=c17 -Wall -Wextra -Werror launcher.c -o rawdesk-launcher
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <poll.h>
#include <stdio.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/sysctl.h>
#include <unistd.h>
#include <fcntl.h>

static _Noreturn void fail(const char *message) {
    perror(message);
    exit(EXIT_FAILURE);
}

static void raise_nofile(void) {
    struct rlimit limit;
    int maxfiles;
    size_t size = sizeof(maxfiles);
    if (getrlimit(RLIMIT_NOFILE, &limit) < 0 ||
        sysctlbyname("kern.maxfilesperproc", &maxfiles, &size, NULL, 0) < 0) fail("RLIMIT_NOFILE");
    rlim_t target = (rlim_t)maxfiles;
    if (target > limit.rlim_max) target = limit.rlim_max;
    if (target > limit.rlim_cur) {
        limit.rlim_cur = target;
        if (setrlimit(RLIMIT_NOFILE, &limit) < 0) perror("setrlimit(RLIMIT_NOFILE)");
    }
    if (getrlimit(RLIMIT_NOFILE, &limit) < 0) fail("getrlimit");
    char actual[32];
    snprintf(actual, sizeof(actual), "%" PRIuMAX, (uintmax_t)(limit.rlim_cur < (rlim_t)maxfiles ? limit.rlim_cur : (rlim_t)maxfiles));
    if (setenv("RAWDESK_NOFILE", actual, 1) < 0) fail("RAWDESK_NOFILE");
}

static int exited_successfully(pid_t child) {
    int status;
    while (waitpid(child, &status, 0) < 0) {
        if (errno != EINTR) fail("waitpid");
    }
    return WIFEXITED(status) && WEXITSTATUS(status) == 0;
}

// plutil belongs to macOS and remains usable with a broken candidate runtime.
static int plist_field(const char *path, int lock, const char *key, const char *type, char *out, size_t cap) {
    int fds[2];
    if (pipe(fds) < 0) fail("journal pipe");
    pid_t child = fork();
    if (child < 0) fail("journal reader");
    if (child == 0) {
        if (lock >= 0) close(lock);
        close(fds[0]);
        if (fds[1] != STDOUT_FILENO) {
            if (dup2(fds[1], STDOUT_FILENO) < 0) _exit(1);
            close(fds[1]);
        }
        // A missing optional observation is normal. Discard plutil's diagnostic
        // with its output on failure, as determined by the exit status.
        if (dup2(STDOUT_FILENO, STDERR_FILENO) < 0) _exit(1);
        execl("/usr/bin/plutil", "plutil", "-extract", key, "raw", "-expect", type,
              "-n", "-o", "-", path, (char *)NULL);
        _exit(1);
    }
    close(fds[1]);
    size_t size = 0;
    while (size < cap) {
        ssize_t n = read(fds[0], out + size, cap - size);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) fail("read journal field");
        if (!n) break;
        size += (size_t)n;
    }
    close(fds[0]);
    if (!exited_successfully(child) || !size || size == cap || memchr(out, 0, size)) return 0;
    out[size] = 0;
    return 1;
}

static int journal_field(int lock, const char *key, const char *type, char *out, size_t cap) {
    return plist_field("supervisor-updates.json", lock, key, type, out, cap);
}

static int journal_build(int lock, long index, const char *field, char *out, size_t cap) {
    char key[96], build[NAME_MAX + 1], digest[65];
    snprintf(key, sizeof(key), "updates.%ld.%s.buildId", index, field);
    if (!journal_field(lock, key, "string", build, sizeof(build)) || strchr(build, '/')) return 0;
    snprintf(key, sizeof(key), "updates.%ld.%s.artifactDigest", index, field);
    if (!journal_field(lock, key, "string", digest, sizeof(digest)) ||
        strlen(digest) != 64 || strspn(digest, "0123456789abcdef") != 64) return 0;
    return (size_t)snprintf(out, cap, "versions/%s-%s", build, digest) < cap;
}

static void full_sync(int fd) {
    while (fcntl(fd, F_FULLFSYNC) < 0) {
        if (errno != EINTR) fail("sync cold start state");
    }
}

#ifndef COLD_START_OBSERVATION_MS
#define COLD_START_OBSERVATION_MS 60000
#endif

static int survived_startup(int lifetime, uint64_t deadline) {
    struct pollfd fd = { .fd = lifetime, .events = POLLIN };
    for (;;) {
        uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC);
        int ms = now >= deadline ? 0 : (int)((deadline - now + 999999) / 1000000);
        int result = poll(&fd, 1, ms);
        if (result < 0 && errno == EINTR) continue;
        if (result < 0) fail("poll cold start lifetime");
        if (result > 0) return 0;
        // Check the write end once more at the deadline, including after a delayed wakeup.
        if (ms == 0) return 1;
    }
}

static int has_marker(int dir, const char *name) {
    if (faccessat(dir, name, F_OK, 0) == 0) return 1;
    if (errno != ENOENT) fail("read cold start state");
    return 0;
}

static void observe_startup(int lock, int dir, const char *trial, const char *passed) {
    int lifetime[2];
    if (pipe(lifetime) < 0) fail("cold start pipe");
    uint64_t deadline = clock_gettime_nsec_np(CLOCK_MONOTONIC) + COLD_START_OBSERVATION_MS * 1000000ULL;
    pid_t intermediate = fork();
    if (intermediate < 0) fail("cold start observer");
    if (intermediate == 0) {
        close(lock);
        close(lifetime[1]);
        pid_t observer = fork();
        if (observer < 0) _exit(1);
        if (observer > 0) _exit(0);
        close(STDIN_FILENO);
        close(STDOUT_FILENO);
        close(STDERR_FILENO);
        if (survived_startup(lifetime[0], deadline)) {
            if (renameat(dir, trial, dir, passed) == 0) full_sync(dir);
            else if (errno != ENOENT) _exit(1);
        }
        _exit(0);
    }
    close(lifetime[0]);
    if (!exited_successfully(intermediate)) fail("detach cold start observer");
    // Only the actual supervisor inherits the write end across exec.
}

// There is one marker per trial in the append-only journal. Renaming the same
// .try inode to .ok or .failed makes success and KeepAlive recovery mutually
// exclusive, even if the observer wakes late or another update has started.
static int cold_start_failed(int lock, long updates, const char *digest) {
    const char *directory = "supervisor-cold-start";
    if (mkdir(directory, 0700) == 0) {
        int root = open(".", O_RDONLY | O_DIRECTORY);
        if (root < 0) fail("instance directory");
        full_sync(root);
        close(root);
    } else if (errno != EEXIST) fail("cold start directory");
    int dir = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (dir < 0) fail("open cold start directory");
    char trial[96], passed[96], failed[96];
    snprintf(trial, sizeof(trial), "%ld-%s.try", updates, digest);
    snprintf(passed, sizeof(passed), "%ld-%s.ok", updates, digest);
    snprintf(failed, sizeof(failed), "%ld-%s.failed", updates, digest);

    int fallback;
    if (renameat(dir, trial, dir, failed) == 0) {
        full_sync(dir);
        fallback = 1;
    } else {
        if (errno != ENOENT) fail("record failed cold start");
        fallback = has_marker(dir, failed);
        if (!fallback && !has_marker(dir, passed)) {
            int marker = openat(dir, trial, O_CREAT | O_EXCL | O_WRONLY, 0600);
            if (marker < 0) fail("record cold start trial");
            full_sync(marker);
            close(marker);
            full_sync(dir);
            observe_startup(lock, dir, trial, passed);
        }
    }
    close(dir);
    return fallback;
}

static void select_supervisor(int lock, char *version, size_t cap) {
    char count[32], key[96], outcome[32], candidate[PATH_MAX], healthy[PATH_MAX], current[PATH_MAX];
    if (access("supervisor-updates.json", F_OK) < 0 ||
        !journal_field(lock, "updates", "array", count, sizeof(count))) return;
    char *end;
    long updates = strtol(count, &end, 10);
    if (*end || updates <= 0) return;
    snprintf(key, sizeof(key), "updates.%ld.observation.outcome", updates - 1);
    if (journal_field(lock, key, "string", outcome, sizeof(outcome)) && strcmp(outcome, "healthy") == 0) return;
    if (!journal_build(lock, updates - 1, "candidate", candidate, sizeof(candidate)) ||
        !journal_build(lock, updates - 1, "healthy", healthy, sizeof(healthy))) return;
    ssize_t len = readlink("current", current, sizeof(current));
    if (len != (ssize_t)strlen(candidate) || memcmp(current, candidate, (size_t)len) ||
        strcmp(healthy, candidate) == 0) return;
    // journal_build appended the validated 64-character artifact digest.
    if (!cold_start_failed(lock, updates, strrchr(candidate, '-') + 1)) return;

    char resolved[PATH_MAX], expected[PATH_MAX], root[PATH_MAX];
    if (!getcwd(root, sizeof(root)) ||
        (size_t)snprintf(expected, sizeof(expected), "%s/%s", root, healthy) >= sizeof(expected) ||
        !realpath(healthy, resolved) || strcmp(resolved, expected)) {
        fputs("invalid previous healthy build directory\n", stderr);
        exit(EXIT_FAILURE);
    }
    snprintf(version, cap, "%s", healthy);
}

int main(int argc, char **argv) {
    if (argc < 3 || strncmp(argv[1], "--instance=", 11) != 0 || argv[1][11] == '\0') {
        fputs("usage: rawdesk-launcher --instance=<id> supervisor|desktop|cli [args...]\n", stderr);
        return EXIT_FAILURE;
    }
    int root_index = 0, root_last = 0;
    const char *requested_root = NULL;
    for (int i = 3; i < argc; ++i) {
        if (strcmp(argv[2], "desktop") == 0 && !root_index &&
            (strncmp(argv[i], "--instance-root=", 16) == 0 || (strcmp(argv[i], "--instance-root") == 0 && i + 1 < argc))) {
            root_index = i;
            requested_root = argv[i][15] == '=' ? argv[i] + 16 : argv[++i];
            root_last = i;
            continue;
        }
        if (strcmp(argv[i], "--instance") == 0 || strncmp(argv[i], "--instance=", 11) == 0 ||
            strcmp(argv[i], "--instance-root") == 0 || strncmp(argv[i], "--instance-root=", 16) == 0) {
            fputs("INSTANCE_MISMATCH\n", stderr);
            return EXIT_FAILURE;
        }
    }
    const char *id = argv[1] + 11;
    const char *alphanumeric = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    if (!strchr(alphanumeric, id[0]) ||
        strspn(id, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-") != strlen(id)) {
        fputs("INSTANCE_MISMATCH\n", stderr);
        return EXIT_FAILURE;
    }
    char executable[PATH_MAX], root[PATH_MAX];
    uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable, &size) != 0 || !realpath(executable, root)) fail("launcher path");
    // Installed at <instance>/bin/rawdesk-launcher.
    char *file = strrchr(root, '/');
    if (file) *file = '\0';
    char *bin = file ? strrchr(root, '/') : NULL;
    if (!bin || strcmp(bin + 1, "bin") != 0) {
        fputs("INSTANCE_MISMATCH\n", stderr);
        return EXIT_FAILURE;
    }
    *bin = '\0';
    if (chdir(root) != 0) fail("instance root");
    const char *leaf = strrchr(root, '/');
    const char *marked = getenv("RAWDESK_INSTANCE_ID"), *session = getenv("RAWDESK_INSTANCE");
    const char *inherited = getenv("RAWDESK_INSTANCE_ROOT");
    char registered[PATH_MAX], resolved[PATH_MAX];
    int has_identity = access("local-identity.json", F_OK) == 0;
    if ((has_identity ? (!plist_field("local-identity.json", -1, "instance.instanceId", "string", registered, sizeof(registered)) ||
                         strcmp(id, registered)) : (!leaf || strcmp(id, leaf + 1))) ||
        (marked && strcmp(marked, id)) || (session && strcmp(session, id)) ||
        (inherited && (!realpath(inherited, resolved) || strcmp(resolved, root))) ||
        (requested_root && (*requested_root != '/' || !realpath(requested_root, resolved) || strcmp(resolved, root)))) {
        fputs("INSTANCE_MISMATCH: launcher ID, instance root or inherited instance differs\n", stderr);
        return EXIT_FAILURE;
    }
    // A role session's HOME is isolated. Keep its verified ID-named directory for the transport.
    if (setenv("RAWDESK_INSTANCE_ID", id, 1) || setenv("RAWDESK_INSTANCE_ROOT", root, 0)) fail("instance environment");
    int supervisor = strcmp(argv[2], "supervisor") == 0;
    int desktop = strcmp(argv[2], "desktop") == 0;
    if (!supervisor && !desktop && strcmp(argv[2], "cli") != 0) return EXIT_FAILURE;
    char version[PATH_MAX] = "current";
    if (supervisor) {
        // The lock follows exec and excludes another supervisor while reclaiming its stable socket.
        int lock = open("supervisor.lock", O_CREAT | O_RDWR, 0600);
        if (lock < 0 || flock(lock, LOCK_EX | LOCK_NB) < 0) fail("supervisor lock");
        char fd[24];
        snprintf(fd, sizeof(fd), "%d", lock);
        if (setenv("RAWDESK_SUPERVISOR_LOCK_FD", fd, 1) < 0) fail("supervisor lock fd");
        raise_nofile();
        select_supervisor(lock, version, sizeof(version));
    }
    if (chdir(version) != 0) fail("selected version");
    char **args = calloc((size_t)argc + 2, sizeof(*args));
    if (!args) fail("launcher arguments");
    int n = 0;
    args[n++] = desktop ? "RawDesk.app/Contents/MacOS/RawDesk" : "runtime/bin/node";
    if (!desktop) args[n++] = supervisor ? "bin/supervisor.js" : "bin/cli.js";
    args[n++] = argv[1];
    char root_arg[sizeof("--instance-root=") + PATH_MAX];
    if (desktop) {
        snprintf(root_arg, sizeof(root_arg), "--instance-root=%s", root);
        args[n++] = root_arg;
    }
    for (int i = 3; i < argc; ++i) {
        if (i < root_index || i > root_last) args[n++] = argv[i];
    }
    execv(args[0], args);
    fail("exec selected build");
}
