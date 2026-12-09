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
    "target": "base.json#/definitions/WorldAddress",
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

export interface OperationTypes {
  "budget.read": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadBudgetParams;
    result: import("./types.js").BudgetSnapshot;
  };
  "occupancy.status": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").OccupancyStatusParams;
    result: import("./types.js").OccupancyStatus;
  };
}
