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
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/PublishPricesParams",
    "result": "#/definitions/PriceVersionRef",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "pricing",
      "publish"
    ],
    "mcp": "pricing_publish"
  }
} as const;

export interface OperationTypes {
  "pricing.publish": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").PublishPricesParams;
    result: import("./types.js").PriceVersionRef;
  };
}
