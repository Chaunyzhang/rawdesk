#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdlib.h>
#include <sys/file.h>
#include <sys/wait.h>
#include <unistd.h>

static int no_children(void) {
    int status;
    return waitpid(-1, &status, WNOHANG) == -1 && errno == ECHILD;
}

int main(int argc, char **argv) {
    if (!no_children()) return 10;
    if (argc == 3) return 0;
    // Release just our own lock with the lifetime pipe still open. A
    // separate open must be able to lock immediately during the trial.
    close(atoi(getenv("RAWDESK_SUPERVISOR_LOCK_FD")));
    int fd = open("../../supervisor.lock", O_RDWR);
    if (fd < 0 || flock(fd, LOCK_EX | LOCK_NB) < 0) return 12;
    while (access(argv[3], F_OK) < 0) {
        if (errno != ENOENT) return 11;
        poll(NULL, 0, 10);
    }
    return no_children() ? 0 : 13;
}
