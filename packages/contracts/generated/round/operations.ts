// Generated from packages/contracts/schema/round.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/round.json";
export const operations = {
  "budget.read": {
    "description": "Read the applicable money ledgers and subscription windows.",
    "kind": "query",
    "owner": "budget",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/ReadBudgetParams",
    "result": "#/definitions/BudgetSnapshot",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "budget",
      "read"
    ],
    "mcp": "budget_read"
  },
  "occupancy.status": {
    "description": "Read the committed execution state of the addressed role.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/OccupancyStatusParams",
    "result": "#/definitions/OccupancyStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "status"
    ],
    "mcp": "occupancy_status"
  }
} as const;

export interface OperationTypes<View extends "legacy" | "wire" = "legacy"> {
  "budget.read": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").ReadBudgetParams<View>;
    result: import("./types.js").BudgetSnapshot<View>;
  };
  "occupancy.status": {
    target: import("../base/types.js").RoleAddress;
    params: Record<string, never>;
    result: import("./types.js").OccupancyStatus<View>;
  };
}
