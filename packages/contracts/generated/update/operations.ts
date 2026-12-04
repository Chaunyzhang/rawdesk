// Generated from packages/contracts/schema/update.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/update.json";
export const operations = {
  "runtime.updateStatus": {
    "description": "Read the running build, supervisor selection and company activation for the current or named update.",
    "kind": "query",
    "owner": "supervisor",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/UpdateLookup",
    "result": "#/definitions/UpdateStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "runtime",
      "update-status"
    ],
    "mcp": "runtime_update_status"
  },
  "runtime.watchStatus": {
    "description": "Follow the supervisor selection and company activation. A desktop identifies its loaded version directory on its lifetime connection.",
    "kind": "subscription",
    "owner": "supervisor",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/WatchStatusParams",
    "result": "#/definitions/UpdateStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "runtime",
      "watch-status"
    ],
    "mcp": "runtime_watch_status"
  },
  "runtime.rollback": {
    "description": "Ask the supervisor to select the previous healthy build on the current company database.",
    "kind": "command",
    "owner": "supervisor",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/UpdateLookup",
    "result": "#/definitions/UpdateStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "runtime",
      "rollback"
    ],
    "mcp": "runtime_rollback"
  }
} as const;

export interface OperationTypes {
  "runtime.updateStatus": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").UpdateLookup;
    result: import("./types.js").UpdateStatus;
  };
  "runtime.watchStatus": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").WatchStatusParams;
    result: import("./types.js").UpdateStatus;
  };
  "runtime.rollback": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").UpdateLookup;
    result: import("./types.js").UpdateStatus;
  };
}
