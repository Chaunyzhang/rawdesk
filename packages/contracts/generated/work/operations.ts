// Generated from packages/contracts/schema/work.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/work.json";
export const operations = {
  "organization.listWorkers": {
    "description": "Read temporary roles, their current occupancy and chat addresses.",
    "kind": "query",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/WorkerListParams",
    "result": "#/definitions/WorkerList",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "list-workers"
    ],
    "mcp": "organization_list_workers"
  },
  "organization.spawnWorker": {
    "description": "Spawn a temporary role of the addressed initiator using the selected base role.",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/SpawnWorkerParams",
    "result": "#/definitions/Worker",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "spawn-worker"
    ],
    "mcp": "organization_spawn_worker"
  },
  "occupancy.close": {
    "description": "Close the addressed worker generation and archive its role reference. Without expectedVersion or occupancyGeneration the engine closes the worker as it is now.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/CloseWorkerParams",
    "result": "#/definitions/Worker",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "close"
    ],
    "mcp": "occupancy_close"
  },
  "occupancy.dispatchStatus": {
    "description": "Read the role’s new-round dispatch setting and its conditional-write version.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RoleControlParams",
    "result": "#/definitions/DispatchStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "dispatch-status"
    ],
    "mcp": "occupancy_dispatch_status"
  },
  "occupancy.pause": {
    "description": "Pause new round dispatch for the addressed role.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RoleControlParams",
    "result": "#/definitions/DispatchStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "pause"
    ],
    "mcp": "occupancy_pause"
  },
  "occupancy.resume": {
    "description": "Resume new round dispatch for the addressed role.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RoleControlParams",
    "result": "#/definitions/DispatchStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "resume"
    ],
    "mcp": "occupancy_resume"
  },
  "assignments.dispatch": {
    "description": "Commit a dispatch from the addressed role and remember its original mailbox.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/DispatchParams",
    "result": "#/definitions/AssignmentView",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "dispatch"
    ],
    "mcp": "assignments_dispatch"
  },
  "assignments.delegate": {
    "description": "Hand a task to a role in one step: create a temporary role of the caller's execution scope unless params.to names an existing role, dispatch the task to it, and record the claim for a role created here.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/DelegateParams",
    "result": "#/definitions/DelegateResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "delegate"
    ],
    "mcp": "assignments_delegate"
  },
  "assignments.claim": {
    "description": "Claim the observed version for the addressed worker.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/AssignmentKey",
    "result": "#/definitions/AssignmentClaim",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "claim"
    ],
    "mcp": "assignments_claim"
  },
  "assignments.deliver": {
    "description": "Deliver to the original mailbox. Include registered artifact refs or report a commit, tests and PR with the delivery text.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/DeliverParams",
    "result": "#/definitions/Delivery",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "deliver"
    ],
    "mcp": "assignments_deliver"
  },
  "assignments.returnForRework": {
    "description": "Send the requested changes as a reply to the assignment.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ReworkParams",
    "result": "#/definitions/MailboxRef",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "return-for-rework"
    ],
    "mcp": "assignments_return_for_rework"
  },
  "assignments.list": {
    "description": "Find assignments issued to, dispatched, claimed or delivered by a role, including a recalled worker. Use assignments.read for receipts, worktrees and delivery text.",
    "kind": "query",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/AssignmentListParams",
    "result": "#/definitions/AssignmentList",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "list"
    ],
    "mcp": "assignments_list"
  },
  "assignments.revisions": {
    "description": "Read local assignment and ownership revisions and the latest delivery's acceptance, without loading delivery history.",
    "kind": "query",
    "owner": "assignments",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/AssignmentRevisionParams",
    "result": "#/definitions/AssignmentRevisions",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "occupancy.statuses": {
    "description": "Read the current occupancy of the specified roles in one local world snapshot.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/OccupancyStatusesParams",
    "result": "#/definitions/OccupancyStatuses",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "assignments.read": {
    "description": "Read the assignment, winning claimant, worktrees, original records and registered deliveries.",
    "kind": "query",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/AssignmentKey",
    "result": "#/definitions/AssignmentView",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "read"
    ],
    "mcp": "assignments_read"
  },
  "workspaces.createWorktree": {
    "description": "Create an independent checkout for the addressed worker at its holder.",
    "kind": "command",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/CreateWorktreeParams",
    "result": "#/definitions/Worktree",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "create-worktree"
    ],
    "mcp": "workspaces_create_worktree"
  },
  "workspaces.releaseWorktree": {
    "description": "Release the specified registered checkout at its holder.",
    "kind": "command",
    "owner": "workspaces",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/WorktreeKey",
    "result": "#/definitions/Worktree",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "workspaces",
      "release-worktree"
    ],
    "mcp": "workspaces_release_worktree"
  },
  "artifacts.register": {
    "description": "Register the bytes, commit, tests and optional PR against the original assignment.",
    "kind": "command",
    "owner": "artifact-store",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RegisterArtifactParams",
    "result": "#/definitions/ArtifactVersion",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "artifacts",
      "register"
    ],
    "mcp": "artifacts_register"
  },
  "artifacts.read": {
    "description": "Read an authorized byte range and provenance of one registered version.",
    "kind": "query",
    "owner": "artifact-store",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReadArtifactParams",
    "result": "#/definitions/ArtifactChunk",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "artifacts",
      "read"
    ],
    "mcp": "artifacts_read"
  }
} as const;

export interface OperationTypes {
  "organization.listWorkers": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").WorkerListParams;
    result: import("./types.js").WorkerList;
  };
  "organization.spawnWorker": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").SpawnWorkerParams;
    result: import("./types.js").Worker;
  };
  "occupancy.close": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").CloseWorkerParams;
    result: import("./types.js").Worker;
  };
  "occupancy.dispatchStatus": {
    target: import("../base/types.js").RoleAddress;
    params: Record<string, never>;
    result: import("./types.js").DispatchStatus;
  };
  "occupancy.pause": {
    target: import("../base/types.js").RoleAddress;
    params: Record<string, never>;
    result: import("./types.js").DispatchStatus;
  };
  "occupancy.resume": {
    target: import("../base/types.js").RoleAddress;
    params: Record<string, never>;
    result: import("./types.js").DispatchStatus;
  };
  "assignments.dispatch": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").DispatchParams;
    result: import("./types.js").AssignmentView;
  };
  "assignments.delegate": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").DelegateParams;
    result: import("./types.js").DelegateResult;
  };
  "assignments.claim": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").AssignmentKey;
    result: import("./types.js").AssignmentClaim;
  };
  "assignments.deliver": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").DeliverParams;
    result: import("./types.js").Delivery;
  };
  "assignments.returnForRework": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ReworkParams;
    result: import("./types.js").MailboxRef;
  };
  "assignments.list": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").AssignmentListParams;
    result: import("./types.js").AssignmentList;
  };
  "assignments.revisions": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").AssignmentRevisionParams;
    result: import("./types.js").AssignmentRevisions;
  };
  "occupancy.statuses": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").OccupancyStatusesParams;
    result: import("./types.js").OccupancyStatuses;
  };
  "assignments.read": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").AssignmentKey;
    result: import("./types.js").AssignmentView;
  };
  "workspaces.createWorktree": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").CreateWorktreeParams;
    result: import("./types.js").Worktree;
  };
  "workspaces.releaseWorktree": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").WorktreeKey;
    result: import("./types.js").Worktree;
  };
  "artifacts.register": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").RegisterArtifactParams;
    result: import("./types.js").ArtifactVersion;
  };
  "artifacts.read": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadArtifactParams;
    result: import("./types.js").ArtifactChunk;
  };
}
