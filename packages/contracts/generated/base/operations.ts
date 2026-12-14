// Generated from packages/contracts/schema/base.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/base.json";
export const operations = {
  "organization.create": {
    "description": "Create a world with built-in RAW on the local owner connection, or a node or role in the authenticated world.",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/OrganizationCreateTarget",
    "params": "#/definitions/OrganizationCreateParams",
    "result": "#/definitions/OrganizationCreateResult",
    "error": "#/definitions/CommandError",
    "cli": [
      "organization",
      "create"
    ],
    "mcp": "organization_create"
  },
  "organization.read": {
    "description": "List the worlds on this instance with their current organization version, workspace and role roster.",
    "kind": "query",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/InstanceAddress",
    "params": "#/definitions/ReadOrganizationParams",
    "result": "#/definitions/OrganizationSnapshot",
    "error": "#/definitions/CommandError",
    "cli": [
      "organization",
      "read"
    ],
    "mcp": "organization_read"
  },
  "conversation.send": {
    "description": "Commit a message. An empty recipient list is rejected from roles and accepted only from the owner, recording the owner's message in this conversation with no role delivery or wakeup.",
    "kind": "command",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/WorldAddress",
    "params": "#/definitions/SendMessageParams",
    "result": "#/definitions/SentMessage",
    "error": "#/definitions/CommandError",
    "cli": [
      "conversation",
      "send"
    ],
    "mcp": "conversation_send"
  },
  "conversation.read": {
    "description": "读指定岗位在所有会话中收到和发出的信及逐封回执。只看某段会话时传 conversationId。派单读 assignments.list，轮次读 conversation.readRounds。",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/RoleAddress",
    "params": "#/definitions/ReadConversationParams",
    "result": "#/definitions/ConversationSnapshot",
    "error": "#/definitions/CommandError",
    "cli": [
      "conversation",
      "read"
    ],
    "mcp": "conversation_read"
  },
  "conversation.subscribe": {
    "description": "Follow a role’s mailbox after the snapshot watermark.",
    "kind": "subscription",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/RoleAddress",
    "params": "#/definitions/SubscribeConversationParams",
    "result": "#/definitions/ConversationUpdate",
    "error": "#/definitions/CommandError",
    "cli": [
      "conversation",
      "subscribe"
    ],
    "mcp": "conversation_subscribe"
  },
  "activity.query": {
    "description": "Read committed activity in stable order. Accepts optional limit, event kind filters, role snapshot toggle, and maxBytes budget.",
    "kind": "query",
    "owner": "search-views",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/WorldAddress",
    "params": "#/definitions/QueryActivityParams",
    "result": "#/definitions/ActivitySnapshot",
    "error": "#/definitions/CommandError",
    "cli": [
      "activity",
      "query"
    ],
    "mcp": "activity_query"
  },
  "activity.subscribe": {
    "description": "Follow committed activity after an exclusive commit or in-commit position.",
    "kind": "subscription",
    "owner": "search-views",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/WorldAddress",
    "params": "#/definitions/SubscribeActivityParams",
    "result": "#/definitions/ActivityUpdate",
    "error": "#/definitions/CommandError",
    "cli": [
      "activity",
      "subscribe"
    ],
    "mcp": "activity_subscribe"
  },
  "runtime.subscribe": {
    "description": "Observe committed changes to one authorized local world. The first frame and gaps require a fresh snapshot.",
    "kind": "subscription",
    "owner": "engine",
    "callers": [
      "owner"
    ],
    "target": "#/definitions/WorldAddress",
    "params": "#/definitions/SubscribeWorldParams",
    "result": "#/definitions/WorldChange",
    "error": "#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "runtime.status": {
    "description": "Read the running build and the committed sequence for each world on the instance.",
    "kind": "query",
    "owner": "engine",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/InstanceAddress",
    "params": "#/definitions/RuntimeStatusParams",
    "result": "#/definitions/RuntimeStatus",
    "error": "#/definitions/CommandError",
    "cli": [
      "runtime",
      "status"
    ],
    "mcp": "runtime_status"
  }
} as const;

export interface OperationTypes {
  "organization.create": {
    target: import("./types.js").OrganizationCreateTarget;
    params: import("./types.js").OrganizationCreateParams;
    result: import("./types.js").OrganizationCreateResult;
  };
  "organization.read": {
    target: import("./types.js").InstanceAddress;
    params: import("./types.js").ReadOrganizationParams;
    result: import("./types.js").OrganizationSnapshot;
  };
  "conversation.send": {
    target: import("./types.js").WorldAddress;
    params: import("./types.js").SendMessageParams;
    result: import("./types.js").SentMessage;
  };
  "conversation.read": {
    target: import("./types.js").RoleAddress;
    params: import("./types.js").ReadConversationParams;
    result: import("./types.js").ConversationSnapshot;
  };
  "conversation.subscribe": {
    target: import("./types.js").RoleAddress;
    params: import("./types.js").SubscribeConversationParams;
    result: import("./types.js").ConversationUpdate;
  };
  "activity.query": {
    target: import("./types.js").WorldAddress;
    params: import("./types.js").QueryActivityParams;
    result: import("./types.js").ActivitySnapshot;
  };
  "activity.subscribe": {
    target: import("./types.js").WorldAddress;
    params: import("./types.js").SubscribeActivityParams;
    result: import("./types.js").ActivityUpdate;
  };
  "runtime.subscribe": {
    target: import("./types.js").WorldAddress;
    params: Record<string, never>;
    result: import("./types.js").WorldChange;
  };
  "runtime.status": {
    target: import("./types.js").InstanceAddress;
    params: import("./types.js").RuntimeStatusParams;
    result: import("./types.js").RuntimeStatus;
  };
}
