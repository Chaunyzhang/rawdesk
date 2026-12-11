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
  "devices.name": {
    "description": "Read the name people see for this instance. A paired peer reads it after it connects.",
    "kind": "query",
    "owner": "devices",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/DeviceNameParams",
    "result": "#/definitions/DeviceNameStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "devices.rename": {
    "description": "Give this instance the name people see. It is an ordinary setting: no owner proof, and each change is kept in revisions.",
    "kind": "command",
    "owner": "devices",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/RenameDeviceParams",
    "result": "#/definitions/DeviceNameStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "devices.attachVm": {
    "description": "Locate a self-managed VM as a pairing candidate.",
    "kind": "command",
    "owner": "devices",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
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
    "description": "Change an individual credential or browser identity grant on its owning world.",
    "kind": "command",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "owner.json#/definitions/SetResourceGrantParams",
    "result": "owner.json#/definitions/OwnerChangeReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "conversation.send": {
    "description": "给本世界的岗位直接传话，recipients 填一个或多个完整岗位地址，并提供 messageId 和 body。引擎按参与岗位确定会话。默认叫醒其他收件岗位，指定 mentions 时只叫醒被点名的收件岗位。给老板的话直接写在这一轮的回复里，不要用这个工具。群内显式发言用 kind=post，只叫醒 mentions 点名的岗位。也支持跨世界信、盲评答复和揭示。",
    "kind": "command",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SendMailParams",
    "result": "#/definitions/SendMailResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "send"
    ],
    "mcp": "conversation_send"
  },
  "devices.cancelMail": {
    "description": "Cancel an unsent cross-world letter or restrict a possibly sent letter to original receipt lookup.",
    "kind": "command",
    "owner": "devices",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/CancelPeerMailParams",
    "result": "#/definitions/CancelPeerMailResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "devices",
      "cancel-mail"
    ],
    "mcp": "devices_cancel_mail"
  },
  "conversation.deliveryStatus": {
    "description": "Read the target role's in-flight deliveries, processed letters and corrections by send command or conversation, with cross-world delivery evidence; a qualified peer command reads only that peer letter.",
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
    "description": "从自己的岗位派活。给当前世界的岗位时，target 填自己，offeredTo 填接单岗位完整地址，带上 workspace、messageId 和正文 body，可省略 conversationId。引擎把正文送进对方信箱并唤醒它，交货回到原单。公开招领和跨世界派单仍需指定会话。",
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
  "artifacts.upload": {
    "description": "Upload one piece of a file the owner will attach to a message. The last piece returns the attachment.",
    "kind": "command",
    "owner": "artifact-store",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/UploadAttachmentParams",
    "result": "#/definitions/UploadAttachmentResult",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "artifacts.read": {
    "description": "Read a local artifact or an authorized range of a scoped peer version.",
    "kind": "query",
    "owner": "artifact-store",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReadAssetParams",
    "result": "#/definitions/ReadAssetResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "artifacts",
      "read"
    ],
    "mcp": "artifacts_read"
  },
  "organization.spawnWorker": {
    "description": "叫一个临时 Worker，默认沿用创建者的 Agent。要指定其他已登记的 Agent，填写 deviceId、instanceId 和 selection.accountRef。",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/SpawnPlacementParams",
    "result": "work.json#/definitions/Worker",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "spawn-worker"
    ],
    "mcp": "organization_spawn_worker"
  },
  "occupancy.start": {
    "description": "Start the addressed role on the selected execution instance.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/StartPlacementParams",
    "result": "harness.json#/definitions/PlacementReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "start"
    ],
    "mcp": "occupancy_start"
  },
  "occupancy.replace": {
    "description": "Replace the occupant using the selected account, instance and workspace.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ReplacePlacementParams",
    "result": "harness.json#/definitions/PlacementReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "replace"
    ],
    "mcp": "occupancy_replace"
  },
  "workspaces.list": {
    "description": "List visible entries under a root on its holder.",
    "kind": "query",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "work.json#/definitions/ListWorkspaceParams",
    "result": "work.json#/definitions/WorkspaceListing",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "list"
    ],
    "mcp": "workspaces_list"
  },
  "workspaces.find": {
    "description": "Find by name or content under the selected directory on its holder.",
    "kind": "query",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "work.json#/definitions/FindWorkspaceParams",
    "result": "work.json#/definitions/WorkspaceListing",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "find"
    ],
    "mcp": "workspaces_find"
  },
  "workspaces.read": {
    "description": "Read the current file or an exact readable version from its holder.",
    "kind": "query",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "work.json#/definitions/ReadWorkspaceParams",
    "result": "work.json#/definitions/WorkspaceFileContents",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "read"
    ],
    "mcp": "workspaces_read"
  },
  "workspaces.write": {
    "description": "Conditionally create or replace a file on its holder.",
    "kind": "command",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "work.json#/definitions/WriteWorkspaceParams",
    "result": "work.json#/definitions/WorkspaceWriteReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "write"
    ],
    "mcp": "workspaces_write"
  },
  "workspaces.diff": {
    "description": "Compare two file revisions or two commits on the holder.",
    "kind": "query",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/CompareWorkspaceParams",
    "result": "work.json#/definitions/WorkspaceDiff",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "diff"
    ],
    "mcp": "workspaces_diff"
  },
  "workspaces.transfer": {
    "description": "Copy a pinned source and selected changes to a named destination.",
    "kind": "command",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "work.json#/definitions/TransferWorkspaceParams",
    "result": "#/definitions/WorkspaceTransferReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "transfer"
    ],
    "mcp": "workspaces_transfer"
  },
  "workspaces.gitGraph": {
    "description": "Read observed commits, parents and refs on the repository holder.",
    "kind": "query",
    "owner": "workspaces",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "work.json#/definitions/ListWorkspaceParams",
    "result": "work.json#/definitions/WorkspaceCommitGraph",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "devices.listPorts": {
    "description": "Observe listeners on the specified online instance.",
    "kind": "query",
    "owner": "devices",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/ListPortsParams",
    "result": "#/definitions/ListenerSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "devices.openPortPreview": {
    "description": "Bind one client preview session to an observed listener and live route.",
    "kind": "command",
    "owner": "devices",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/OpenPortPreviewParams",
    "result": "#/definitions/PortPreviewReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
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
  "devices.name": {
    target: import("../base/types.js").InstanceAddress;
    params: Record<string, never>;
    result: import("./types.js").DeviceNameStatus;
  };
  "devices.rename": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").RenameDeviceParams;
    result: import("./types.js").DeviceNameStatus;
  };
  "devices.attachVm": {
    target: import("../base/types.js").WorldAddress;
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
    target: import("../base/types.js").WorldAddress;
    params: import("../owner/types.js").SetResourceGrantParams;
    result: import("../owner/types.js").OwnerChangeReceipt;
  };
  "conversation.send": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SendMailParams;
    result: import("./types.js").SendMailResult;
  };
  "devices.cancelMail": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").CancelPeerMailParams;
    result: import("./types.js").CancelPeerMailResult;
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
  "artifacts.upload": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").UploadAttachmentParams;
    result: import("./types.js").UploadAttachmentResult;
  };
  "artifacts.read": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadAssetParams;
    result: import("./types.js").ReadAssetResult;
  };
  "organization.spawnWorker": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").SpawnPlacementParams;
    result: import("../work/types.js").Worker;
  };
  "occupancy.start": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").StartPlacementParams;
    result: import("../harness/types.js").PlacementReceipt;
  };
  "occupancy.replace": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ReplacePlacementParams;
    result: import("../harness/types.js").PlacementReceipt;
  };
  "workspaces.list": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../work/types.js").ListWorkspaceParams;
    result: import("../work/types.js").WorkspaceListing;
  };
  "workspaces.find": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../work/types.js").FindWorkspaceParams;
    result: import("../work/types.js").WorkspaceListing;
  };
  "workspaces.read": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../work/types.js").ReadWorkspaceParams;
    result: import("../work/types.js").WorkspaceFileContents;
  };
  "workspaces.write": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../work/types.js").WriteWorkspaceParams;
    result: import("../work/types.js").WorkspaceWriteReceipt;
  };
  "workspaces.diff": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").CompareWorkspaceParams;
    result: import("../work/types.js").WorkspaceDiff;
  };
  "workspaces.transfer": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../work/types.js").TransferWorkspaceParams;
    result: import("./types.js").WorkspaceTransferReceipt;
  };
  "workspaces.gitGraph": {
    target: import("../base/types.js").InstanceAddress;
    params: import("../work/types.js").ListWorkspaceParams;
    result: import("../work/types.js").WorkspaceCommitGraph;
  };
  "devices.listPorts": {
    target: import("../base/types.js").InstanceAddress;
    params: Record<string, never>;
    result: import("./types.js").ListenerSnapshot;
  };
  "devices.openPortPreview": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").OpenPortPreviewParams;
    result: import("./types.js").PortPreviewReceipt;
  };
}
