// The supervisor passes open directory descriptors 3 and 4 through stdio.
// Both names are individual entries, independent of later symlink retargeting.
#include <errno.h>
#include <inttypes.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <fcntl.h>

static int name_ok(const char *s) {
    return *s && !strchr(s, '/') && strcmp(s, ".") && strcmp(s, "..");
}

static int expected(const struct stat *st, const char *volume, const char *inode) {
    char dev[32], ino[32];
    if (!S_ISREG(st->st_mode) || st->st_nlink != 1) return 0;
    snprintf(dev, sizeof dev, "%ju", (uintmax_t)st->st_dev);
    snprintf(ino, sizeof ino, "%ju", (uintmax_t)st->st_ino);
    return !strcmp(dev, volume) && !strcmp(ino, inode);
}

static int matches(int dir, const char *name, const char *volume, const char *inode) {
    struct stat st;
    return !fstatat(dir, name, &st, AT_SYMLINK_NOFOLLOW) && expected(&st, volume, inode);
}

static int full_sync(int fd) {
    int rc;
    do { rc = fcntl(fd, F_FULLFSYNC); } while (rc < 0 && errno == EINTR);
    if (rc == 0 || (errno != ENOTSUP && errno != EINVAL && errno != ENOTTY)) return rc;
    do { rc = fsync(fd); } while (rc < 0 && errno == EINTR);
    return rc;
}

int main(int argc, char **argv) {
    if (argc != 8 || !name_ok(argv[2]) || !name_ok(argv[3])) return 1;
    int staged = openat(3, argv[2], O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (staged < 0) return 3;
    struct stat held;
    int same = !fstat(staged, &held) && expected(&held, argv[4], argv[5]);
    int synced = same && full_sync(staged) == 0;
    close(staged);
    if (!same) return 3;
    if (!synced) return 1;
    if (!matches(3, argv[2], argv[4], argv[5])) return 3;
    int r;
    if (!strcmp(argv[1], "create"))
        r = renameatx_np(3, argv[2], 4, argv[3], RENAME_EXCL);
    else if (!strcmp(argv[1], "exchange")) {
        if (!matches(4, argv[3], argv[6], argv[7])) return 3;
        r = renameatx_np(3, argv[2], 4, argv[3], RENAME_SWAP);
    }
    else return 1;
    if (r == -1) {
        if (errno == EXDEV || errno == ENOTSUP || errno == EINVAL) return 2;
        if (errno == EEXIST || errno == ENOENT) return 3;
        return 1;
    }
    if (full_sync(3) || full_sync(4)) return 4;
    return 0;
}
