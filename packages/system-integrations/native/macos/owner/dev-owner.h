// Linked only into the module loaded by a development Electron main process.
#import <Foundation/Foundation.h>
#include "KeyAgentIPC.h"

struct DevOwner {
    NSString *instance;
    NSString *requirement;
};

DevOwner devOwner(NSString *instance, NSString *root);
xpc_object_t devOwnerRequest(NSString *instance, bool enroll, NSString *json, NSString *digest,
                             NSString *details, NSString *binding);
xpc_object_t devOwnerCall(const DevOwner &owner, bool enroll, NSString *json, NSString *digest,
                          NSString *details, NSString *binding);
