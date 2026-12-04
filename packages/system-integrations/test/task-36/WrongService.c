// Reverse-pin fixture. This service only returns a version and has no keys.
#include <dispatch/dispatch.h>
#include <xpc/xpc.h>

int main(int argc, char **argv) {
    if (argc != 3) return 2;
    for (int i = 1; i < argc; i++) {
        xpc_connection_t listener = xpc_connection_create_mach_service(argv[i], NULL, XPC_CONNECTION_MACH_SERVICE_LISTENER);
        xpc_connection_set_event_handler(listener, ^(xpc_object_t peer) {
            if (xpc_get_type(peer) != XPC_TYPE_CONNECTION) return;
            xpc_connection_set_event_handler(peer, ^(xpc_object_t event) {
                if (xpc_get_type(event) != XPC_TYPE_DICTIONARY) return;
                xpc_object_t reply = xpc_dictionary_create_reply(event);
                if (!reply) return;
                xpc_dictionary_set_bool(reply, "ok", true);
                xpc_dictionary_set_uint64(reply, "version", 1);
                xpc_connection_send_message(peer, reply);
                xpc_release(reply);
            });
            xpc_connection_activate(peer);
        });
        xpc_connection_activate(listener);
    }
    dispatch_main();
}
