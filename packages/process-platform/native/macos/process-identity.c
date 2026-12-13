#include <inttypes.h>
#include <libproc.h>
#include <mach/mach.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/sysctl.h>
#include <sys/un.h>
#include <unistd.h>

static int kernel_int(const char *name, int *value) {
    size_t size = sizeof(*value);
    return sysctlbyname(name, value, &size, NULL, 0) == 0 && size == sizeof(*value);
}

// Collect kernel limits and the memory-pressure sample in one short-lived helper.
// free_count already includes speculative pages. Never count them twice.
static int capacity_sample(int processes) {
    int maxproc, maxfiles, files;
    if (!kernel_int("kern.maxproc", &maxproc) || !kernel_int("kern.maxfiles", &maxfiles) ||
        !kernel_int("kern.num_files", &files)) return EXIT_FAILURE;
    printf("{\"maxProc\":%d,\"processes\":%d,\"maxFiles\":%d,\"files\":%d",
           maxproc, processes, maxfiles, files);
    vm_statistics64_data_t vm = {0};
    mach_msg_type_number_t count = HOST_VM_INFO64_COUNT;
    int pressure;
    if (kernel_int("kern.memorystatus_vm_pressure_level", &pressure) &&
        host_statistics64(mach_host_self(), HOST_VM_INFO64, (host_info64_t)&vm, &count) == KERN_SUCCESS &&
        count >= HOST_VM_INFO64_REV1_COUNT) {
        printf(",\"pressure\":%d,\"free\":%u,\"inactive\":%u,\"fileBacked\":%u,"
               "\"speculative\":%u,\"pageSize\":%u", pressure, vm.free_count, vm.inactive_count,
               vm.external_page_count, vm.speculative_count, (unsigned)vm_page_size);
    }
    puts("}");
    return EXIT_SUCCESS;
}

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

    if (argc == 2 && strcmp(argv[1], "--capacity") == 0) {
        free(pids);
        return capacity_sample(count);
    }
    if (argc == 2 && strcmp(argv[1], "--count") == 0) {
        printf("%d\n", count);
        free(pids);
        return EXIT_SUCCESS;
    }
    int usage = argc == 2 && strcmp(argv[1], "--usage") == 0;
    const char *separator = "";
    putchar('[');
    for (int i = 0; i < count; i++) {
        if (pids[i] <= 0) continue;
        struct proc_taskallinfo sample;
        struct proc_bsdinfo info;
        int has_memory = proc_pidinfo(pids[i], PROC_PIDTASKALLINFO, 0, &sample, sizeof(sample)) == sizeof(sample);
        if (has_memory) info = sample.pbsd;
        else if (proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) {
            if (usage) continue;
            // Exited-but-unreaped children return ESRCH from proc_pidinfo; fall back to sysctl strictly for SZOMB.
            int mib[4] = { CTL_KERN, KERN_PROC, KERN_PROC_PID, pids[i] };
            struct kinfo_proc kp;
            size_t len = sizeof(kp);
            if (sysctl(mib, 4, &kp, &len, NULL, 0) != 0 || len != sizeof(kp)) continue;
            if (kp.kp_proc.p_stat != SZOMB || kp.kp_proc.p_pid != pids[i] ||
                kp.kp_eproc.e_ppid < 0 || kp.kp_eproc.e_pgid <= 0 ||
                kp.kp_proc.p_starttime.tv_sec < 0 || kp.kp_proc.p_starttime.tv_usec < 0) continue;
            uint64_t started = (uint64_t)kp.kp_proc.p_starttime.tv_sec * UINT64_C(1000000) +
                               (uint64_t)kp.kp_proc.p_starttime.tv_usec;
            if (started == 0) continue;
            printf("%s{\"pid\":%d,\"parentPid\":%d,\"processGroupId\":%d,"
                   "\"startedAtUnixMicros\":%" PRIu64 ",\"rssBytes\":null,\"exited\":true}",
                   separator, (int)kp.kp_proc.p_pid, (int)kp.kp_eproc.e_ppid,
                   (int)kp.kp_eproc.e_pgid, started);
            separator = ",";
            continue;
        }
        if (info.pbi_pgid == 0) continue;
        uint64_t started = info.pbi_start_tvsec * UINT64_C(1000000) + info.pbi_start_tvusec;
        printf("%s{\"pid\":%u,\"parentPid\":%u,\"processGroupId\":%u,"
               "\"startedAtUnixMicros\":%" PRIu64 ",\"rssBytes\":",
               separator, info.pbi_pid, info.pbi_ppid, info.pbi_pgid, started);
        if (usage) {
            if (has_memory) printf("%" PRIu64 ",\"threads\":%d", (uint64_t)sample.ptinfo.pti_resident_size, sample.ptinfo.pti_threadnum);
            else fputs("null,\"threads\":null", stdout);
            int bytes = proc_pidinfo(pids[i], PROC_PIDLISTFDS, 0, NULL, 0);
            struct proc_fdinfo *fds = bytes > 0 ? malloc(bytes) : NULL;
            int used = fds ? proc_pidinfo(pids[i], PROC_PIDLISTFDS, 0, fds, bytes) : -1;
            free(fds);
            if (used >= 0) printf(",\"fileDescriptors\":%d}", used / (int)sizeof(struct proc_fdinfo));
            else fputs(",\"fileDescriptors\":null}", stdout);
        } else if (has_memory) printf("%" PRIu64 "}", (uint64_t)sample.ptinfo.pti_resident_size);
        else fputs("null}", stdout);
        separator = ",";
    }
    puts("]");
    free(pids);
    return EXIT_SUCCESS;
}
