// Generated from packages/contracts/schema/collaboration.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/collaboration.json";
export const operations = {
  "conversation.open": {
    "description": "Open a named group with an optional blind collector.",
    "kind": "command",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/OpenConversationParams",
    "result": "#/definitions/MembershipSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "open"
    ],
    "mcp": "conversation_open"
  },
  "conversation.setMembers": {
    "description": "Replace the current member snapshot.",
    "kind": "command",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SetMembersParams",
    "result": "#/definitions/MembershipSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "set-members"
    ],
    "mcp": "conversation_set_members"
  },
  "assignments.transfer": {
    "description": "Transfer the original assignment at its current ownership version.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/TransferParams",
    "result": "work.json#/definitions/AssignmentAction",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "transfer"
    ],
    "mcp": "assignments_transfer"
  },
  "assignments.withdraw": {
    "description": "Withdraw an assignment and preserve its original claim.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/WithdrawAssignmentParams",
    "result": "work.json#/definitions/AssignmentAction",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "withdraw"
    ],
    "mcp": "assignments_withdraw"
  },
  "assignments.putTodo": {
    "description": "Save the caller’s todo and display status.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "work.json#/definitions/Todo",
    "result": "work.json#/definitions/Todo",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "put-todo"
    ],
    "mcp": "assignments_put_todo"
  },
  "assignments.setGraph": {
    "description": "Save the caller’s dependencies and explicitly selected follow-up work.",
    "kind": "command",
    "owner": "assignments",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/TodoGraph",
    "result": "#/definitions/TodoGraph",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "assignments",
      "set-graph"
    ],
    "mcp": "assignments_set_graph"
  },
  "inbox.requestMaterial": {
    "description": "Ask for materials and identify the originating role and chat.",
    "kind": "command",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RequestMaterialParams",
    "result": "#/definitions/InboxItem",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "request-material"
    ],
    "mcp": "inbox_request_material"
  },
  "inbox.ask": {
    "description": "Send a question or decision card to the selected recipient.",
    "kind": "command",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/AskParams",
    "result": "#/definitions/InboxItem",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "ask"
    ],
    "mcp": "inbox_ask"
  },
  "inbox.reply": {
    "description": "Forward the same item, give an invited opinion, answer a question, or make an authenticated owner decision.",
    "kind": "command",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReplyItemParams",
    "result": "#/definitions/InboxItem",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "reply"
    ],
    "mcp": "inbox_reply"
  },
  "inbox.withdraw": {
    "description": "Withdraw the open question, keeping its original chat and history.",
    "kind": "command",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/WithdrawItemParams",
    "result": "#/definitions/InboxItem",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "withdraw"
    ],
    "mcp": "inbox_withdraw"
  },
  "wakeups.wait": {
    "description": "Register the condition against the already-seen position and return its wait ID immediately.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/WaitParams",
    "result": "#/definitions/WaitRegistration",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "wait"
    ],
    "mcp": "wakeups_wait"
  },
  "wakeups.schedule": {
    "description": "Register a prompt schedule in its local time zone.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ScheduleRule",
    "result": "#/definitions/ScheduleRegistration",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "schedule"
    ],
    "mcp": "wakeups_schedule"
  },
  "wakeups.subscribeSource": {
    "description": "Register a versioned local command source with an opaque cursor.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/SourceDefinition",
    "result": "#/definitions/SourceRegistration",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "subscribe-source"
    ],
    "mcp": "wakeups_subscribe_source"
  },
  "wakeups.setLoop": {
    "description": "Configure self-loop wakeups from a confirmed terminal round.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/LoopRule",
    "result": "#/definitions/LoopRegistration",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "set-loop"
    ],
    "mcp": "wakeups_set_loop"
  },
  "wakeups.update": {
    "description": "Change or pause the selected versioned rule or source.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/UpdateWakeParams",
    "result": "#/definitions/WakeRegistration",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "update"
    ],
    "mcp": "wakeups_update"
  },
  "wakeups.remove": {
    "description": "Disable the identified schedule, source or loop at its current version.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/RemoveWakeParams",
    "result": "#/definitions/WakeRegistration",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "remove"
    ],
    "mcp": "wakeups_remove"
  },
  "wakeups.status": {
    "description": "Read wait progress, configuration and actual occurrence evidence.",
    "kind": "query",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/WakeStatusParams",
    "result": "#/definitions/WakeStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "wakeups",
      "status"
    ],
    "mcp": "wakeups_status"
  },
  "notifications.configure": {
    "description": "Set local system notifications, sound, which events notify and which roles are muted.",
    "kind": "command",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/NotificationSettings",
    "result": "#/definitions/NotificationStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "notifications",
      "configure"
    ],
    "mcp": "notifications_configure"
  },
  "notifications.status": {
    "description": "Read the configured notification and sound settings.",
    "kind": "query",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/NotificationStatusParams",
    "result": "#/definitions/NotificationStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "notifications",
      "status"
    ],
    "mcp": "notifications_status"
  },
  "power.configure": {
    "description": "Turn on or off keeping this computer from idle sleep while roles of this world are working.",
    "kind": "command",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/KeepAwakeSettings",
    "result": "#/definitions/KeepAwakeStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "power",
      "configure"
    ],
    "mcp": "power_configure"
  },
  "power.status": {
    "description": "Read whether this world keeps the computer awake now, and which roles or schedule keep it awake.",
    "kind": "query",
    "owner": "wakeups",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/KeepAwakeStatusParams",
    "result": "#/definitions/KeepAwakeStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "power",
      "status"
    ],
    "mcp": "power_status"
  },
  "conversation.list": {
    "description": "List the explicit group and blind conversations visible to the caller.",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListConversationsParams",
    "result": "#/definitions/ConversationList",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "list"
    ],
    "mcp": "conversation_list"
  },
  "conversation.members": {
    "description": "Read the current members and version of a visible group.",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ConversationMembersParams",
    "result": "#/definitions/MembershipSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "members"
    ],
    "mcp": "conversation_members"
  }
} as const;

export interface OperationTypes {
  "conversation.open": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").OpenConversationParams;
    result: import("./types.js").MembershipSnapshot;
  };
  "conversation.setMembers": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SetMembersParams;
    result: import("./types.js").MembershipSnapshot;
  };
  "assignments.transfer": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").TransferParams;
    result: import("../work/types.js").AssignmentAction;
  };
  "assignments.withdraw": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").WithdrawAssignmentParams;
    result: import("../work/types.js").AssignmentAction;
  };
  "assignments.putTodo": {
    target: import("../base/types.js").RoleAddress;
    params: import("../work/types.js").Todo;
    result: import("../work/types.js").Todo;
  };
  "assignments.setGraph": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").TodoGraph;
    result: import("./types.js").TodoGraph;
  };
  "inbox.requestMaterial": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").RequestMaterialParams;
    result: import("./types.js").InboxItem;
  };
  "inbox.ask": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").AskParams;
    result: import("./types.js").InboxItem;
  };
  "inbox.reply": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReplyItemParams;
    result: import("./types.js").InboxItem;
  };
  "inbox.withdraw": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").WithdrawItemParams;
    result: import("./types.js").InboxItem;
  };
  "wakeups.wait": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").WaitParams;
    result: import("./types.js").WaitRegistration;
  };
  "wakeups.schedule": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").ScheduleRule;
    result: import("./types.js").ScheduleRegistration;
  };
  "wakeups.subscribeSource": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").SourceDefinition;
    result: import("./types.js").SourceRegistration;
  };
  "wakeups.setLoop": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").LoopRule;
    result: import("./types.js").LoopRegistration;
  };
  "wakeups.update": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").UpdateWakeParams;
    result: import("./types.js").WakeRegistration;
  };
  "wakeups.remove": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").RemoveWakeParams;
    result: import("./types.js").WakeRegistration;
  };
  "wakeups.status": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").WakeStatusParams;
    result: import("./types.js").WakeStatus;
  };
  "notifications.configure": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").NotificationSettings;
    result: import("./types.js").NotificationStatus;
  };
  "notifications.status": {
    target: import("../base/types.js").WorldAddress;
    params: Record<string, never>;
    result: import("./types.js").NotificationStatus;
  };
  "power.configure": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").KeepAwakeSettings;
    result: import("./types.js").KeepAwakeStatus;
  };
  "power.status": {
    target: import("../base/types.js").WorldAddress;
    params: Record<string, never>;
    result: import("./types.js").KeepAwakeStatus;
  };
  "conversation.list": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ListConversationsParams;
    result: import("./types.js").ConversationList;
  };
  "conversation.members": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ConversationMembersParams;
    result: import("./types.js").MembershipSnapshot;
  };
}
