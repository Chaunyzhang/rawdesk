// The proof binaries use the shipped C ABI. "raw" only exercises the listener's
// own rejection path, independent of the production client's reverse pin.
// "exec" hands one raw request to the kernel and, without waiting for the reply,
// replaces this image with "target hold". Target "-" keeps this image instead.
// "hold" stays alive until stdin closes.
#include "KeyAgentIPC.h"
#include <Security/Security.h>
#include <dispatch/dispatch.h>
#include <fcntl.h>
#include <mach-o/dyld.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

extern char **environ;

static xpc_object_t request(const char *instance, const char *op, const void *bytes, size_t n, const char *digest) {
    xpc_object_t m = xpc_dictionary_create_empty();
    xpc_dictionary_set_string(m, "instance", instance);
    xpc_dictionary_set_uint64(m, "version", 1);
    xpc_dictionary_set_string(m, "operation", op);
    xpc_dictionary_set_data(m, "data", bytes, n);
    if (digest) xpc_dictionary_set_string(m, "digest", digest);
    return m;
}

static xpc_object_t raw(const char *instance, rd_key_service service, const char *op, const void *bytes, size_t n, const char *digest) {
    char name[128];
    if (rd_key_service_name(instance, service, name, sizeof(name))) return NULL;
    xpc_connection_t c = xpc_connection_create_mach_service(name, NULL, 0);
    xpc_connection_set_event_handler(c, ^(xpc_object_t e) { (void)e; });
    xpc_connection_activate(c);
    xpc_object_t m = request(instance, op, bytes, n, digest);
    xpc_object_t r = xpc_connection_send_message_with_reply_sync(c, m);
    xpc_release(m);
    xpc_connection_cancel(c);
    xpc_release(c);
    return r;
}

#ifdef NODE_PROBE
#include <node_api.h>
static napi_value probe(napi_env env, napi_callback_info info) {
    size_t n = 1;
    napi_value arg, result;
    char instance[128];
    size_t length;
    if (napi_get_cb_info(env, info, &n, &arg, NULL, NULL) != napi_ok || n != 1 ||
        napi_get_value_string_utf8(env, arg, instance, sizeof(instance), &length) != napi_ok) return NULL;
    xpc_object_t r = raw(instance, RD_KEY_BUILD, "manifest", "public fixture", 14, NULL);
    bool signed_reply = r && xpc_get_type(r) == XPC_TYPE_DICTIONARY && xpc_dictionary_get_bool(r, "ok");
    if (r) xpc_release(r);
    napi_get_boolean(env, signed_reply, &result);
    return result;
}
NAPI_MODULE_INIT() {
    napi_value fn;
    napi_create_function(env, "probe", NAPI_AUTO_LENGTH, probe, NULL, &fn);
    return fn;
}
#else
static int hold(void) {
    printf("hold %d\n", getpid());
    fflush(stdout);
    char block[256];
    while (fread(block, 1, sizeof(block), stdin)) {}
    return 0;
}

// argv: exec instance service operation data-file target [digest]
static int send_then_exec(char **argv, int argc) {
    rd_key_service service = !strcmp(argv[3], "owner") ? RD_KEY_OWNER : RD_KEY_BUILD;
    char name[128];
    if (rd_key_service_name(argv[2], service, name, sizeof(name))) return 2;
    int fd = open(argv[5], O_RDONLY | O_CLOEXEC);
    struct stat st;
    if (fd < 0 || fstat(fd, &st) || !S_ISREG(st.st_mode)) return 2;
    char *bytes = malloc(st.st_size ? st.st_size : 1);
    if (!bytes || read(fd, bytes, st.st_size) != st.st_size) return 2;
    close(fd);
    xpc_connection_t c = xpc_connection_create_mach_service(name, NULL, 0);
    xpc_connection_set_event_handler(c, ^(xpc_object_t e) { (void)e; });
    xpc_connection_activate(c);
    xpc_object_t m = request(argv[2], argv[4], bytes, st.st_size, argc > 7 ? argv[7] : NULL);
    // The reply handler never runs: its port belongs to the image that exec discards.
    xpc_connection_send_message_with_reply(c, m, dispatch_get_global_queue(QOS_CLASS_DEFAULT, 0), ^(xpc_object_t r) { (void)r; });
    dispatch_semaphore_t sent = dispatch_semaphore_create(0);
    xpc_connection_send_barrier(c, ^{ dispatch_semaphore_signal(sent); });
    if (dispatch_semaphore_wait(sent, dispatch_time(DISPATCH_TIME_NOW, 10 * NSEC_PER_SEC))) return 3;
    fprintf(stderr, "sent %d\n", getpid());
    if (!strcmp(argv[6], "-")) return hold();
    char *const next[] = {argv[6], "hold", NULL};
    execve(argv[6], next, environ);
    perror("execve");
    return 4;
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "images")) {
        for (uint32_t i = 0; i < _dyld_image_count(); i++) puts(_dyld_get_image_name(i));
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "hold")) return hold();
    if (argc >= 7 && !strcmp(argv[1], "exec")) return send_then_exec(argv, argc);
    if (argc < 7) return 2;
    if (SecKeychainSetUserInteractionAllowed(false) != errSecSuccess) {
        fputs("Could not disable Keychain prompts in proof client\n", stderr);
        return 1;
    }
    rd_key_service service = !strcmp(argv[4], "owner") ? RD_KEY_OWNER : RD_KEY_BUILD;
    char *bytes = NULL;
    size_t length = 0, cap = 0;
    char block[8192];
    size_t n;
    while ((n = fread(block, 1, sizeof(block), stdin))) {
        if (length+n > cap) { cap = (length+n)*2; bytes = realloc(bytes, cap); if (!bytes) return 2; }
        memcpy(bytes+length, block, n);
        length += n;
    }
    const char *digest = argc > 7 ? argv[7] : NULL;
    xpc_object_t r = !strcmp(argv[1], "raw") ? raw(argv[2], service, argv[6], bytes, length, digest) :
        rd_key_agent_call(argv[2], argv[3], service, strtoull(argv[5], NULL, 10), argv[6], bytes, length, digest);
    free(bytes);
    if (!r) return 2;
    if (xpc_get_type(r) != XPC_TYPE_DICTIONARY) {
        fprintf(stderr, "XPC %s\n", xpc_dictionary_get_string(r, XPC_ERROR_KEY_DESCRIPTION));
        return 1;
    }
    if (!xpc_dictionary_get_bool(r, "ok")) {
        fprintf(stderr, "%s actual=%llu required=%llu\n", xpc_dictionary_get_string(r, "error"),
                xpc_dictionary_get_uint64(r, "version"), xpc_dictionary_get_uint64(r, "requiredVersion"));
        return 1;
    }
    const void *data = xpc_dictionary_get_data(r, "data", &length);
    if (data) fwrite(data, 1, length, stdout);
    xpc_release(r);
    return 0;
}
#endif
