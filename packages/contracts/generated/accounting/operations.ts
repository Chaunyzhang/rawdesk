// Generated from packages/contracts/schema/accounting.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/accounting.json";
export const operations = {
  "pricing.publish": {
    "description": "Publish an immutable price version for a source the authenticated caller may maintain.",
    "kind": "command",
    "owner": "budget",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/PublishPricesParams",
    "result": "#/definitions/PriceVersionRef",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "pricing",
      "publish"
    ],
    "mcp": "pricing_publish"
  },
  "budget.usageHistory": {
    "description": "Read each round's reconciled usage in a time range for usage statistics: tokens per model, the charged amount, when it ran, and which role and scope it belongs to. Tokens follow settlement: a model's definitive subtotal replaces its request reports.",
    "kind": "query",
    "owner": "budget",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReadUsageHistoryParams",
    "result": "#/definitions/UsageHistory",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  }
} as const;

export interface OperationTypes {
  "pricing.publish": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").PublishPricesParams;
    result: import("./types.js").PriceVersionRef;
  };
  "budget.usageHistory": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadUsageHistoryParams;
    result: import("./types.js").UsageHistory;
  };
}
