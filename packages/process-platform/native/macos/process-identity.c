#include <inttypes.h>
#include <libproc.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--peer-pid") == 0) {
        pid_t pid;
        socklen_t size = sizeof(pid);
        if (getsockopt(STDIN_FILENO, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) < 0 || pid <= 0)
            return EXIT_FAILURE;
        printf("%d\n", pid);
        return EXIT_SUCCESS;
    }
    int capacity = proc_listallpids(NULL, 0);
    if (capacity <= 0) {
        perror("proc_listallpids");
        return EXIT_FAILURE;
    }

    pid_t *pids;
    int count;
    for (;;) {
        int bytes = capacity * (int)sizeof(pid_t);
        pids = malloc(bytes);
        if (!pids) {
            perror("malloc");
            return EXIT_FAILURE;
        }
        count = proc_listallpids(pids, bytes);
        if (count <= 0) {
            perror("proc_listallpids");
            free(pids);
            return EXIT_FAILURE;
        }
        if (count < capacity) break;
        free(pids);
        capacity *= 2;
    }

    const char *separator = "";
    putchar('[');
    for (int i = 0; i < count; i++) {
        if (pids[i] <= 0) continue;
        struct proc_taskallinfo sample;
        struct proc_bsdinfo info;
        int has_memory = proc_pidinfo(pids[i], PROC_PIDTASKALLINFO, 0, &sample, sizeof(sample)) == sizeof(sample);
        if (has_memory) info = sample.pbsd;
        else if (proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) continue;
        if (info.pbi_pgid == 0) continue;
        uint64_t started = info.pbi_start_tvsec * UINT64_C(1000000) + info.pbi_start_tvusec;
        printf("%s{\"pid\":%u,\"parentPid\":%u,\"processGroupId\":%u,"
               "\"startedAtUnixMicros\":%" PRIu64 ",\"rssBytes\":",
               separator, info.pbi_pid, info.pbi_ppid, info.pbi_pgid, started);
        if (has_memory) printf("%" PRIu64 "}", (uint64_t)sample.ptinfo.pti_resident_size);
        else fputs("null}", stdout);
        separator = ",";
    }
    puts("]");
    free(pids);
    return EXIT_SUCCESS;
}
