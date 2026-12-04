// Generated from packages/contracts/schema/base.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/base.json";
export const operations = {
  "organization.create": {
    "description": "Create a company from a preset on the local owner connection, or a node or role in the authenticated company.",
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
    "description": "List the companies on this instance with their current organization version, workspace and role roster.",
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
    "description": "Commit a message. An empty recipient list sends only to the company owner in this conversation and creates no role delivery.",
    "kind": "command",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/CompanyAddress",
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
    "description": "Read a page of a role’s mailbox at a committed watermark. With a conversationId, include every message visible to that role in the conversation, including its own outgoing messages.",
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
    "description": "Read committed activity in stable order.",
    "kind": "query",
    "owner": "search-views",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/CompanyAddress",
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
    "description": "Follow committed activity after the snapshot watermark.",
    "kind": "subscription",
    "owner": "search-views",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/CompanyAddress",
    "params": "#/definitions/SubscribeActivityParams",
    "result": "#/definitions/ActivityEvent",
    "error": "#/definitions/CommandError",
    "cli": [
      "activity",
      "subscribe"
    ],
    "mcp": "activity_subscribe"
  },
  "runtime.status": {
    "description": "Read the running build and the committed sequence for each company on the instance.",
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

export interface OperationTypes<View extends "legacy" | "wire" = "legacy"> {
  "organization.create": {
    target: import("./types.js").OrganizationCreateTarget;
    params: import("./types.js").OrganizationCreateParams;
    result: import("./types.js").OrganizationCreateResult;
  };
  "organization.read": {
    target: import("./types.js").InstanceAddress;
    params: Record<string, never>;
    result: import("./types.js").OrganizationSnapshot;
  };
  "conversation.send": {
    target: import("./types.js").CompanyAddress;
    params: import("./types.js").SendMessageParams<View>;
    result: import("./types.js").SentMessage;
  };
  "conversation.read": {
    target: import("./types.js").RoleAddress;
    params: import("./types.js").ReadConversationParams;
    result: import("./types.js").ConversationSnapshot<View>;
  };
  "conversation.subscribe": {
    target: import("./types.js").RoleAddress;
    params: import("./types.js").SubscribeConversationParams;
    result: import("./types.js").ConversationUpdate<View>;
  };
  "activity.query": {
    target: import("./types.js").CompanyAddress;
    params: import("./types.js").QueryActivityParams;
    result: import("./types.js").ActivitySnapshot;
  };
  "activity.subscribe": {
    target: import("./types.js").CompanyAddress;
    params: import("./types.js").SubscribeActivityParams;
    result: import("./types.js").ActivityEvent;
  };
  "runtime.status": {
    target: import("./types.js").InstanceAddress;
    params: Record<string, never>;
    result: import("./types.js").RuntimeStatus;
  };
}
