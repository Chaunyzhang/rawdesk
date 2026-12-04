#include "KeyAgentIPC.h"
#include <Security/Security.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

static SecKeyRef copy_client_public_key(void) {
    SecCodeRef running = NULL;
    SecStaticCodeRef code = NULL;
    CFDictionaryRef info = NULL;
    SecKeyRef key = NULL;
    if (SecCodeCopySelf(0, &running) || SecCodeCheckValidity(running, 0, NULL) ||
        SecCodeCopyStaticCode(running, 0, &code) ||
        SecCodeCopySigningInformation(code, kSecCSSigningInformation, &info)) goto done;
    CFArrayRef certs = CFDictionaryGetValue(info, kSecCodeInfoCertificates);
    if (certs && CFArrayGetCount(certs))
        key = SecCertificateCopyKey((SecCertificateRef)CFArrayGetValueAtIndex(certs, 0));
done:
    if (info) CFRelease(info);
    if (code) CFRelease(code);
    if (running) CFRelease(running);
    return key;
}

static int pinned_hash(const char *root, const char *id, char hash[41]) {
    char path[PATH_MAX];
    if (snprintf(path, sizeof(path), "%s/key-agent.cdhash", root) >= (int)sizeof(path)) return 0;
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd < 0) return 0;
    struct stat st;
    CFMutableDataRef data = NULL;
    CFPropertyListRef envelope = NULL;
    SecKeyRef key = NULL;
    int valid = 0;
    if (fstat(fd, &st) || !S_ISREG(st.st_mode) || st.st_size <= 0) goto done;
    data = CFDataCreateMutable(NULL, st.st_size);
    CFDataSetLength(data, st.st_size);
    size_t offset = 0;
    while (offset < (size_t)st.st_size) {
        ssize_t size = read(fd, CFDataGetMutableBytePtr(data)+offset, (size_t)st.st_size-offset);
        if (size <= 0) goto done;
        offset += (size_t)size;
    }
    envelope = CFPropertyListCreateWithData(NULL, data, kCFPropertyListImmutable, NULL, NULL);
    if (!envelope || CFGetTypeID(envelope) != CFDictionaryGetTypeID()) goto done;
    CFDataRef payload = CFDictionaryGetValue(envelope, CFSTR("payload"));
    CFDataRef signature = CFDictionaryGetValue(envelope, CFSTR("signature"));
    if (!payload || !signature || CFGetTypeID(payload) != CFDataGetTypeID() ||
        CFGetTypeID(signature) != CFDataGetTypeID()) goto done;
    key = copy_client_public_key();
    if (!key || !SecKeyVerifySignature(key, kSecKeyAlgorithmECDSASignatureMessageX962SHA256, payload, signature, NULL)) goto done;
    const char prefix[] = "RawDesk/key-agent.cdhash/v1\n";
    size_t p = sizeof(prefix)-1, n = strlen(id);
    const UInt8 *bytes = CFDataGetBytePtr(payload);
    if ((size_t)CFDataGetLength(payload) != p+n+1+40 || memcmp(bytes, prefix, p) ||
        memcmp(bytes+p, id, n) || bytes[p+n] != '\n') goto done;
    memcpy(hash, bytes+p+n+1, 40);
    hash[40] = 0;
    valid = strspn(hash, "0123456789abcdef") == 40;
done:
    if (key) CFRelease(key);
    if (envelope) CFRelease(envelope);
    if (data) CFRelease(data);
    close(fd);
    return valid;
}

static xpc_object_t failure(const char *reason) {
    xpc_object_t reply = xpc_dictionary_create_empty();
    xpc_dictionary_set_bool(reply, "ok", false);
    xpc_dictionary_set_string(reply, "error", reason);
    return reply;
}

xpc_object_t rd_key_agent_call(const char *instance, const char *root, rd_key_service service,
                               uint64_t version, const char *operation, const void *bytes, size_t length,
                               const char *operation_digest) {
    char resolved[PATH_MAX], name[128], hash[41], requirement[60];
    if (rd_key_root(instance, root, resolved)) return failure("INSTANCE_MISMATCH");
    if (!operation || (!bytes && length) || rd_key_service_name(instance, service, name, sizeof(name)))
        return failure("INVALID_ARGUMENT");
    if (!pinned_hash(resolved, instance, hash)) return failure("ACCESS_DENIED");
    snprintf(requirement, sizeof(requirement), "cdhash H\"%s\"", hash);
    xpc_connection_t connection = xpc_connection_create_mach_service(name, NULL, 0);
    if (!connection) return failure("XPC_ERROR");
    if (xpc_connection_set_peer_code_signing_requirement(connection, requirement)) {
        xpc_release(connection);
        return failure("ACCESS_DENIED");
    }
    xpc_connection_set_event_handler(connection, ^(xpc_object_t event) { (void)event; });
    xpc_connection_activate(connection);
    xpc_object_t request = xpc_dictionary_create_empty();
    xpc_dictionary_set_uint64(request, "version", version);
    xpc_dictionary_set_string(request, "instance", instance);
    xpc_dictionary_set_string(request, "operation", operation);
    xpc_dictionary_set_data(request, "data", bytes ? bytes : "", length);
    if (operation_digest) xpc_dictionary_set_string(request, "digest", operation_digest);
    xpc_object_t reply = xpc_connection_send_message_with_reply_sync(connection, request);
    xpc_release(request);
    xpc_connection_cancel(connection);
    xpc_release(connection);
    if (xpc_get_type(reply) == XPC_TYPE_DICTIONARY) {
        uint64_t actual = xpc_dictionary_get_uint64(reply, "version");
        if (actual == version && xpc_dictionary_get_value(reply, "version")) return reply;
        xpc_release(reply);
        xpc_object_t mismatch = failure("PROTOCOL_UNSUPPORTED");
        xpc_dictionary_set_uint64(mismatch, "version", actual);
        xpc_dictionary_set_uint64(mismatch, "requiredVersion", version);
        return mismatch;
    }
    const char *reason = "XPC_ERROR";
    if (reply == XPC_ERROR_PEER_CODE_SIGNING_REQUIREMENT) reason = "ACCESS_DENIED";
    else if (reply == XPC_ERROR_CONNECTION_INTERRUPTED) reason = "CONNECTION_REJECTED";
    else if (reply == XPC_ERROR_CONNECTION_INVALID) reason = "HOST_OFFLINE";
    xpc_release(reply);
    return failure(reason);
}
