// Generated from packages/contracts/schema/intervention.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/intervention.json";
export const operations = {
  "conversation.deliveryStatus": {
    "description": "Read the target role's delivery and correction evidence by send command or conversation.",
    "kind": "query",
    "owner": "conversations",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/DeliveryLookup",
    "result": "#/definitions/DeliveryStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "conversation",
      "delivery-status"
    ],
    "mcp": "conversation_delivery_status"
  },
  "occupancy.interrupt": {
    "description": "Record a cancel intent for this exact occupancy generation, session and attempt.",
    "kind": "command",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/InterruptParams",
    "result": "#/definitions/InterruptReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "interrupt"
    ],
    "mcp": "occupancy_interrupt"
  },
  "occupancy.interruptStatus": {
    "description": "Read the cancel acknowledgement and original terminal evidence by command.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/CommandLookup",
    "result": "#/definitions/InterruptReceipt",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "interrupt-status"
    ],
    "mcp": "occupancy_interrupt_status"
  },
  "occupancy.controlReadings": {
    "description": "Read the original round's live tree watermarks, memory and latest interrupt evidence.",
    "kind": "query",
    "owner": "occupancy",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/InterruptParams",
    "result": "#/definitions/ControlReadings",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "occupancy",
      "control-readings"
    ],
    "mcp": "occupancy_control_readings"
  }
} as const;

export interface OperationTypes<View extends "legacy" | "wire" = "legacy"> {
  "conversation.deliveryStatus": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").DeliveryLookup;
    result: import("./types.js").DeliveryStatus<View>;
  };
  "occupancy.interrupt": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").InterruptParams;
    result: import("./types.js").InterruptReceipt;
  };
  "occupancy.interruptStatus": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").CommandLookup;
    result: import("./types.js").InterruptReceipt;
  };
  "occupancy.controlReadings": {
    target: import("../base/types.js").RoleAddress;
    params: import("./types.js").InterruptParams;
    result: import("./types.js").ControlReadings;
  };
}
