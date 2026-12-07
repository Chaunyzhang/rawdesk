// Generated from packages/contracts/schema/harness.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/harness.json";
export const operations = {
  "occupancy.start": {
    "description": "Start the addressed role at its observed placement generation.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/StartOccupancyParams",
    "result": "#/definitions/PlacementReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "start"
    ],
    "mcp": "occupancy_start"
  },
  "occupancy.replace": {
    "description": "Replace an occupant with the explicitly selected account and handoff mode.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ReplaceOccupancyParams",
    "result": "#/definitions/PlacementReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "replace"
    ],
    "mcp": "occupancy_replace"
  },
  "occupancy.reset": {
    "description": "Start a clear session for the current occupant and keep the role mailbox.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ResetOccupancyParams",
    "result": "#/definitions/PlacementReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "reset"
    ],
    "mcp": "occupancy_reset"
  },
  "occupancy.registerAccount": {
    "description": "Register an official account configuration reference on its execution instance.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/AccountRegistration",
    "result": "#/definitions/RegisteredAccount",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "register-account"
    ],
    "mcp": "occupancy_register_account"
  },
  "occupancy.bindAccount": {
    "description": "Conditionally bind the selected account to this role and execution scope.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/BindAccountParams",
    "result": "#/definitions/AccountBinding",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "bind-account"
    ],
    "mcp": "occupancy_bind_account"
  },
  "occupancy.stopSubagent": {
    "description": "Request a stop of the selected native child under its original parent round.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/StopSubagentParams",
    "result": "#/definitions/SubagentStopReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "stop-subagent"
    ],
    "mcp": "occupancy_stop_subagent"
  },
  "actions.reconcile": {
    "description": "Recheck an original action or explicitly abandon the attempt.",
    "kind": "command",
    "owner": "actions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ReconcileParams",
    "result": "#/definitions/Reconciliation",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "actions",
      "reconcile"
    ],
    "mcp": "actions_reconcile"
  },
  "occupancy.capabilities": {
    "description": "Read the measured capabilities of the selected runtime combination.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/CapabilityQuery",
    "result": "driver.json#/definitions/HarnessCapabilities",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "capabilities"
    ],
    "mcp": "occupancy_capabilities"
  },
  "occupancy.capacity": {
    "description": "Read capacity and authenticated process tree readings on the execution instance.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/CapacityParams",
    "result": "#/definitions/CapacityStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "capacity"
    ],
    "mcp": "occupancy_capacity"
  },
  "occupancy.recoveryStatus": {
    "description": "Read the original account, pending wake and reasons blocking recovery.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/AccountLookup",
    "result": "#/definitions/RecoveryStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "recovery-status"
    ],
    "mcp": "occupancy_recovery_status"
  },
  "agents.list": {
    "description": "List discovered local Agents and the company registrations.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/AgentListParams",
    "result": "#/definitions/LocalAgentList",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "agents",
      "list"
    ],
    "mcp": "agents_list"
  },
  "agents.rescan": {
    "description": "Refresh the local Agent inventory.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/CapacityParams",
    "result": "#/definitions/AgentScanTime",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "agents",
      "rescan"
    ],
    "mcp": "agents_rescan"
  },
  "occupancy.selectAgent": {
    "description": "Select an Agent and model for a role on its execution instance.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/SelectAgentParams",
    "result": "#/definitions/AgentSelectionReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "select-agent"
    ],
    "mcp": "occupancy_select_agent"
  },
  "agents.login": {
    "description": "Get the official interactive login invocation for an installed local Agent.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/AgentLoginParams",
    "result": "#/definitions/AgentLoginLaunch",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "agents.bindings": {
    "description": "Read effective Agent selections for each role.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/AgentBindingsParams",
    "result": "#/definitions/AgentBindings",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "agents",
      "bindings"
    ],
    "mcp": "agents_bindings"
  }
} as const;

export interface OperationTypes {
  "occupancy.start": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").StartOccupancyParams;
    result: import("./types.js").PlacementReceipt;
  };
  "occupancy.replace": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ReplaceOccupancyParams;
    result: import("./types.js").PlacementReceipt;
  };
  "occupancy.reset": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ResetOccupancyParams;
    result: import("./types.js").PlacementReceipt;
  };
  "occupancy.registerAccount": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").AccountRegistration;
    result: import("./types.js").RegisteredAccount;
  };
  "occupancy.bindAccount": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").BindAccountParams;
    result: import("./types.js").AccountBinding;
  };
  "occupancy.stopSubagent": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").StopSubagentParams;
    result: import("./types.js").SubagentStopReceipt;
  };
  "actions.reconcile": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ReconcileParams;
    result: import("./types.js").Reconciliation;
  };
  "occupancy.capabilities": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").CapabilityQuery;
    result: import("../driver/types.js").HarnessCapabilities;
  };
  "occupancy.capacity": {
    target: import("../base/types.js").InstanceAddress;
    params: Record<string, never>;
    result: import("./types.js").CapacityStatus;
  };
  "occupancy.recoveryStatus": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").AccountLookup;
    result: import("./types.js").RecoveryStatus;
  };
  "agents.list": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").AgentListParams;
    result: import("./types.js").LocalAgentList;
  };
  "agents.rescan": {
    target: import("../base/types.js").CompanyAddress;
    params: Record<string, never>;
    result: import("./types.js").AgentScanTime;
  };
  "occupancy.selectAgent": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").SelectAgentParams;
    result: import("./types.js").AgentSelectionReceipt;
  };
  "agents.login": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").AgentLoginParams;
    result: import("./types.js").AgentLoginLaunch;
  };
  "agents.bindings": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").AgentBindingsParams;
    result: import("./types.js").AgentBindings;
  };
}
