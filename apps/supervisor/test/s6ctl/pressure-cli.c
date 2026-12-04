// Model Claude's stream-json input while a separate stdout writer can be backpressured.
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <uuid/uuid.h>

static atomic_bool interrupted;
static char session[128], prompt[128];

static void exit_on_sigint(int sig) {
    (void)sig;
    _exit(0);
}

static void string_field(const char *line, const char *key, char out[128]) {
    char field[64];
    snprintf(field, sizeof(field), "\"%s\":\"", key);
    const char *p = strstr(line, field);
    if (!p) exit(2);
    p += strlen(field);
    size_t n = strcspn(p, "\"");
    if (!n || n >= 128) exit(2);
    memcpy(out, p, n);
    out[n] = 0;
}

static void new_uuid(char out[37]) {
    uuid_t uuid;
    uuid_generate(uuid);
    uuid_unparse_lower(uuid, out);
}

static void *pressure(void *unused) {
    (void)unused;
    while (!atomic_load(&interrupted) && access("start-pressure", F_OK) < 0) usleep(10000);
    if (atomic_load(&interrupted) || unlink("start-pressure") < 0) return NULL;
    char block[4096], uuid[37];
    for (int i = 0; i < 512 && !atomic_load(&interrupted); ++i) {
        new_uuid(uuid);
        int n = snprintf(block, sizeof(block), "{\"type\":\"system\",\"subtype\":\"status\",\"status\":null,"
                         "\"uuid\":\"%s\",\"session_id\":\"%s\"}", uuid, session);
        if (n < 0 || (size_t)n >= sizeof(block)) exit(3);
        memset(block + n, ' ', sizeof(block) - (size_t)n - 1);
        block[sizeof(block) - 1] = '\n';
        if (fwrite(block, 1, sizeof(block), stdout) != sizeof(block)) exit(3);
    }
    return NULL;
}

int main(void) {
    struct sigaction handler = { .sa_handler = exit_on_sigint };
    sigemptyset(&handler.sa_mask);
    if (sigaction(SIGINT, &handler, NULL)) return 1;
    setvbuf(stdout, NULL, _IONBF, 0);
    char *line = NULL, uuid[37];
    size_t cap = 0;
    pthread_t writer;
    int active = 0;
    while (getline(&line, &cap, stdin) > 0) {
        if (strstr(line, "\"type\":\"control_request\"")) {
            char id[128];
            string_field(line, "request_id", id);
            if (strstr(line, "\"subtype\":\"interrupt\"")) {
                if (!active) return 3;
                FILE *log = fopen("interrupt-input.ndjson", "a");
                if (!log || fputs(line, log) == EOF || fclose(log)) return 3;
                atomic_store(&interrupted, 1);
                if (pthread_join(writer, NULL)) return 3;
                printf("{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"%s\","
                       "\"response\":{\"still_queued\":[]}}}\n", id);
                new_uuid(uuid);
                printf("{\"type\":\"result\",\"subtype\":\"error_during_execution\",\"uuid\":\"%s\",\"session_id\":\"%s\","
                       "\"user_message_uuid\":\"%s\",\"terminal_reason\":\"aborted_streaming\",\"is_error\":true,"
                       "\"errors\":[],\"usage\":{},\"modelUsage\":{},\"permission_denials\":[]}\n", uuid, session, prompt);
                active = 0;
            } else {
                const char *response = strstr(line, "\"subtype\":\"initialize\"")
                    ? "{\"commands\":[],\"agents\":[],\"models\":[],\"account\":{},\"output_style\":\"default\",\"available_output_styles\":[\"default\"]}"
                    : "{\"added\":[\"rawdesk\"],\"removed\":[],\"errors\":{}}";
                printf("{\"type\":\"control_response\",\"response\":{\"subtype\":\"success\",\"request_id\":\"%s\",\"response\":%s}}\n", id, response);
            }
        } else if (strstr(line, "\"type\":\"user\"")) {
            if (active) return 3;
            string_field(line, "session_id", session);
            string_field(line, "uuid", prompt);
            new_uuid(uuid);
            printf("{\"type\":\"system\",\"subtype\":\"init\",\"uuid\":\"%s\",\"session_id\":\"%s\","
                   "\"model\":\"fixture-model\",\"tools\":[],\"mcp_servers\":[]}\n", uuid, session);
            printf("{\"isReplay\":true,%s", line + 1);
            atomic_store(&interrupted, 0);
            if (pthread_create(&writer, NULL, pressure, NULL)) return 3;
            active = 1;
        }
    }
    free(line);
    return 0;
}
