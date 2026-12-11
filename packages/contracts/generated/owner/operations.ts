// Generated from packages/contracts/schema/owner.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/owner.json";
export const operations = {
  "owner.challenge": {
    "description": "Issue a single challenge to the authenticated trusted desktop control.",
    "kind": "command",
    "owner": "owner-control",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ChallengeRequest",
    "result": "#/definitions/OwnerChallenge",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "owner.applySettings": {
    "description": "Save one world's settings atomically from its local owner connection. Budget changes require an enrolled desktop identity or presence. Grant and rule changes require presence. Each change carries its own version and previous value.",
    "kind": "command",
    "owner": "owner-control",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ApplySettingsParams",
    "result": "#/definitions/SettingsReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "budget.setLimit": {
    "description": "Change one budget limit from a trusted control with a fresh owner proof.",
    "kind": "command",
    "owner": "budget",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SetLimitParams",
    "result": "#/definitions/OwnerChangeReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "privacy.setGrant": {
    "description": "Change a scoped credential grant with a fresh trusted owner proof.",
    "kind": "command",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SetGrantParams",
    "result": "#/definitions/OwnerChangeReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "privacy.listGrants": {
    "description": "Read credential grant states and their individual versions for one scope from a trusted owner control.",
    "kind": "query",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListGrantsParams",
    "result": "#/definitions/GrantSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "privacy.listCredentials": {
    "description": "List the credentials registered in this world, with their grants that are on, from a trusted owner control. Values are never returned.",
    "kind": "query",
    "owner": "privacy",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListCredentialsParams",
    "result": "#/definitions/CredentialSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "inbox.list": {
    "description": "List visible Agent cards. Only a trusted owner connection may also see owner-private items.",
    "kind": "query",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListInboxParams",
    "result": "#/definitions/InboxSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "list"
    ],
    "mcp": "inbox_list"
  },
  "inbox.read": {
    "description": "Read the same item as its source chat within the authenticated scope or trusted owner scope.",
    "kind": "query",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReadInboxParams",
    "result": "#/definitions/InboxItem",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "read"
    ],
    "mcp": "inbox_read"
  },
  "system.messages": {
    "description": "Page through visible system messages by cursor.",
    "kind": "query",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListInboxParams",
    "result": "#/definitions/SystemMessagePage",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "system",
      "messages"
    ],
    "mcp": "system_messages"
  },
  "system.subscribe": {
    "description": "Follow committed changes after the snapshot watermark.",
    "kind": "subscription",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SubscribeSystemParams",
    "result": "#/definitions/SystemMessageUpdate",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "system",
      "subscribe"
    ],
    "mcp": "system_subscribe"
  },
  "inbox.subscribe": {
    "description": "Follow committed changes after the snapshot watermark.",
    "kind": "subscription",
    "owner": "owner-inbox",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SubscribeSystemParams",
    "result": "#/definitions/InboxUpdate",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "inbox",
      "subscribe"
    ],
    "mcp": "inbox_subscribe"
  }
} as const;

export interface OperationTypes {
  "owner.challenge": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ChallengeRequest;
    result: import("./types.js").OwnerChallenge;
  };
  "owner.applySettings": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ApplySettingsParams;
    result: import("./types.js").SettingsReceipt;
  };
  "budget.setLimit": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SetLimitParams;
    result: import("./types.js").OwnerChangeReceipt;
  };
  "privacy.setGrant": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SetGrantParams;
    result: import("./types.js").OwnerChangeReceipt;
  };
  "privacy.listGrants": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ListGrantsParams;
    result: import("./types.js").GrantSnapshot;
  };
  "privacy.listCredentials": {
    target: import("../base/types.js").WorldAddress;
    params: Record<string, never>;
    result: import("./types.js").CredentialSnapshot;
  };
  "inbox.list": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ListInboxParams;
    result: import("./types.js").InboxSnapshot;
  };
  "inbox.read": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadInboxParams;
    result: import("./types.js").InboxItem;
  };
  "system.messages": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ListInboxParams;
    result: import("./types.js").SystemMessagePage;
  };
  "system.subscribe": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SubscribeSystemParams;
    result: import("./types.js").SystemMessageUpdate;
  };
  "inbox.subscribe": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SubscribeSystemParams;
    result: import("./types.js").InboxUpdate;
  };
}
