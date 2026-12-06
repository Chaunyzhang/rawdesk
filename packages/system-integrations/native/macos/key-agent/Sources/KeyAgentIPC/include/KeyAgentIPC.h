// C ABI for SwiftPM and node-gyp. Link Security and CoreFoundation.
#pragma once
#include <limits.h>
#include <xpc/xpc.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef enum { RD_KEY_OWNER = 1, RD_KEY_BUILD = 2 } rd_key_service;
#define RD_KEY_OWNER_VERSION 1
#define RD_KEY_OWNER_CLI_VERSION 2
#define RD_KEY_DEVICE_VERSION 3
#define RD_KEY_BUILD_VERSION 1
#define RD_KEY_MANIFEST_MAX (1024 * 1024)

// Resolve the instance root using the real account home. Returns zero on success.
// Supply PATH_MAX bytes. Invalid, overlapping and unresolved symlink paths fail.
int rd_key_root(const char *instance, const char *absolute_root, char *resolved);
int rd_key_paths(const char *instance, const char *absolute_root, const char *keychain,
                 const char *backend, char *resolved);
int rd_key_inside(const char *canonical_root, const char *path);
int rd_key_service_name(const char *instance, rd_key_service service, char *name, size_t capacity);

// Each call verifies key-agent.cdhash with the running client's own validated leaf.
// Reply is owned (+1), including on failure. Fields: ok (bool), error (reason),
// version and requiredVersion (uint64), data (bytes). Cancellation: OWNER_CANCELLED.
// HOST_OFFLINE means the named service is unavailable. CONNECTION_REJECTED means
// the listener rejected the caller or the service exited before replying.
// ACCESS_DENIED covers failure to verify the signed CDHash or enforce its peer
// requirement. Other transport errors return XPC_ERROR.
// Both services: "version". Owner: "enroll" -> UTF-8 JSON {controlId,publicKey},
// "confirm" -> DER signature of the exact challenge bytes, with displayed SHA-256
// passed in operation_digest. Build: "manifest" -> DER signature of input bytes,
// "code" accepts UTF-8 JSON {directory,items:[{path,identifier,entitlements:{...}}]}.
// directory is absolute. Paths are relative to that candidate directory.
xpc_object_t rd_key_agent_call(const char *instance, const char *absolute_root, rd_key_service service,
                               uint64_t version, const char *operation, const void *bytes, size_t length,
                               const char *operation_digest) XPC_RETURNS_RETAINED;
#ifdef __cplusplus
}
#endif
