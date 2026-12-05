// Generated from packages/contracts/schema/devices.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/devices.json";
export const operations = {
  "devices.status": {
    "description": "Read paired device observations at the snapshot watermark.",
    "kind": "query",
    "owner": "devices",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/DeviceQueryTarget",
    "params": "#/definitions/StatusParams",
    "result": "#/definitions/DeviceSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "devices",
      "status"
    ],
    "mcp": "devices_status"
  },
  "devices.capabilities": {
    "description": "Read observed pairing and native VM embedding capabilities.",
    "kind": "query",
    "owner": "devices",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/DeviceQueryTarget",
    "params": "#/definitions/StatusParams",
    "result": "#/definitions/DeviceCapabilities",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "devices",
      "capabilities"
    ],
    "mcp": "devices_capabilities"
  },
  "devices.attachVm": {
    "description": "Locate a self-managed VM as a pairing candidate.",
    "kind": "command",
    "owner": "devices",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/VirtualMachineLocation",
    "result": "#/definitions/PeerIdentity",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "devices",
      "attach-vm"
    ],
    "mcp": "devices_attach_vm"
  },
  "owner.challenge": {
    "description": "Issue a device-local pair or unpair challenge to its registered owner control.",
    "kind": "command",
    "owner": "owner-control",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "owner.json#/definitions/DeviceChallengeRequest",
    "result": "owner.json#/definitions/DeviceOwnerChallenge",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "devices.pair": {
    "description": "Consume a fresh local owner decision for this one-time pairing session.",
    "kind": "command",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "#/definitions/DeviceQueryTarget",
    "params": "#/definitions/PairParams",
    "result": "owner.json#/definitions/OwnerChangeReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "devices.unpair": {
    "description": "Consume a fresh local owner decision and revoke this trust record, including on an active connection.",
    "kind": "command",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "#/definitions/DeviceQueryTarget",
    "params": "#/definitions/UnpairParams",
    "result": "owner.json#/definitions/OwnerChangeReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "privacy.setGrant": {
    "description": "Change an individual credential or browser identity grant on its owning company.",
    "kind": "command",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "owner.json#/definitions/SetResourceGrantParams",
    "result": "owner.json#/definitions/OwnerChangeReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "conversation.send": {
    "description": "Send a local or cross-company letter, post to a group, file a blind reply or reveal it.",
    "kind": "command",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/SendMailParams",
    "result": "#/definitions/SendMailResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "send"
    ],
    "mcp": "conversation_send"
  },
  "conversation.deliveryStatus": {
    "description": "Read delivery evidence by local lookup or by qualified peer command.",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/MailDeliveryLookup",
    "result": "intervention.json#/definitions/DeliveryStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "delivery-status"
    ],
    "mcp": "conversation_delivery_status"
  },
  "assignments.dispatch": {
    "description": "Dispatch an assignment locally or to an offered role on a peer company.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/DispatchAssignmentParams",
    "result": "work.json#/definitions/AssignmentView",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "dispatch"
    ],
    "mcp": "assignments_dispatch"
  },
  "assignments.deliver": {
    "description": "File a delivery against the original local or peer assignment.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/DeliverAssignmentParams",
    "result": "#/definitions/DeliverAssignmentResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "deliver"
    ],
    "mcp": "assignments_deliver"
  },
  "assignments.read": {
    "description": "Read an assignment by local ID or qualified original reference.",
    "kind": "query",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/AssignmentReadTarget",
    "params": "#/definitions/ReadAssignmentParams",
    "result": "work.json#/definitions/AssignmentView",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "read"
    ],
    "mcp": "assignments_read"
  },
  "artifacts.register": {
    "description": "Register a local artifact or a verified version on its receiving holder.",
    "kind": "command",
    "owner": "artifact-store",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RegisterAssetParams",
    "result": "#/definitions/RegisterAssetResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "artifacts",
      "register"
    ],
    "mcp": "artifacts_register"
  },
  "artifacts.read": {
    "description": "Read a local artifact or an authorized range of a scoped peer version.",
    "kind": "query",
    "owner": "artifact-store",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/ReadAssetParams",
    "result": "#/definitions/ReadAssetResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "artifacts",
      "read"
    ],
    "mcp": "artifacts_read"
  }
} as const;

export interface OperationTypes {
  "devices.status": {
    target: import("./types.js").DeviceQueryTarget;
    params: import("./types.js").StatusParams;
    result: import("./types.js").DeviceSnapshot;
  };
  "devices.capabilities": {
    target: import("./types.js").DeviceQueryTarget;
    params: import("./types.js").StatusParams;
    result: import("./types.js").DeviceCapabilities;
  };
  "devices.attachVm": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").VirtualMachineLocation;
    result: import("./types.js").PeerIdentity;
  };
  "owner.challenge": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../owner/types.js").DeviceChallengeRequest;
    result: import("../owner/types.js").DeviceOwnerChallenge;
  };
  "devices.pair": {
    target: import("./types.js").DeviceQueryTarget;
    params: import("./types.js").PairParams;
    result: import("../owner/types.js").OwnerChangeReceipt;
  };
  "devices.unpair": {
    target: import("./types.js").DeviceQueryTarget;
    params: import("./types.js").UnpairParams;
    result: import("../owner/types.js").OwnerChangeReceipt;
  };
  "privacy.setGrant": {
    target: import("../base/types.js").CompanyAddress;
    params: import("../owner/types.js").SetResourceGrantParams;
    result: import("../owner/types.js").OwnerChangeReceipt;
  };
  "conversation.send": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").SendMailParams;
    result: import("./types.js").SendMailResult;
  };
  "conversation.deliveryStatus": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").MailDeliveryLookup;
    result: import("../intervention/types.js").DeliveryStatus;
  };
  "assignments.dispatch": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").DispatchAssignmentParams;
    result: import("../work/types.js").AssignmentView;
  };
  "assignments.deliver": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").DeliverAssignmentParams;
    result: import("./types.js").DeliverAssignmentResult;
  };
  "assignments.read": {
    target: import("./types.js").AssignmentReadTarget;
    params: import("./types.js").ReadAssignmentParams;
    result: import("../work/types.js").AssignmentView;
  };
  "artifacts.register": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").RegisterAssetParams;
    result: import("./types.js").RegisterAssetResult;
  };
  "artifacts.read": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").ReadAssetParams;
    result: import("./types.js").ReadAssetResult;
  };
}
