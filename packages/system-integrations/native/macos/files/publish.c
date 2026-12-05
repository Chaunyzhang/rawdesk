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

static int matches(int dir, const char *name, const char *volume, const char *inode) {
    char dev[32], ino[32];
    struct stat st;
    if (fstatat(dir, name, &st, AT_SYMLINK_NOFOLLOW) || !S_ISREG(st.st_mode)) return 0;
    snprintf(dev, sizeof dev, "%ju", (uintmax_t)st.st_dev);
    snprintf(ino, sizeof ino, "%ju", (uintmax_t)st.st_ino);
    return !strcmp(dev, volume) && !strcmp(ino, inode);
}

int main(int argc, char **argv) {
    if (argc != 8 || !name_ok(argv[2]) || !name_ok(argv[3])) return 1;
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
    if (fsync(3) || fsync(4)) return 4;
    return 0;
}
