// Generated from packages/contracts/schema/approval.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/approval.json";
export const operations = {
  "approvals.request": {
    "description": "Report before a tool call by omitting actionId and providing operation, target and report. The report also updates a matching pending card in your current round. With an actionId you can request a decision on the original live action. Put your own account of the work, reasons, tests and risks in report. For git.push the objectId is JSON.stringify([repository, targetBranches]) where repository is the lowercase owner/repo for GitHub (the exact absolute path for a local remote) and targetBranches is the sorted list of destination branches, including a one-element list for a single branch. A reportId means registered for a future intercept; approvalId identifies a card. Supply optional reply choices in options. A choice or free-text reply sends a correction to your role and does not approve the action.",
    "kind": "command",
    "owner": "approvals",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/ApprovalRequestInput",
    "result": "#/definitions/ApprovalRequestResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "approvals",
      "request"
    ],
    "mcp": "approvals_request"
  },
  "approvals.read": {
    "description": "Read a visible decision by its original action, approval or shared inbox item.",
    "kind": "query",
    "owner": "approvals",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/ReadApprovalParams",
    "result": "#/definitions/ApprovalCard",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "approvals",
      "read"
    ],
    "mcp": "approvals_read"
  },
  "approvals.readRules": {
    "description": "Read the irreversible rule list for the trusted owner control.",
    "kind": "query",
    "owner": "approvals",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/RuleListParams",
    "result": "#/definitions/RuleSet",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "approvals.setRules": {
    "description": "Replace the observed irreversible rule list with a fresh owner proof.",
    "kind": "command",
    "owner": "approvals",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/SetRulesParams",
    "result": "#/definitions/RuleSet",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "approvals.approve": {
    "description": "Approve this action and its frozen target with a fresh owner proof.",
    "kind": "command",
    "owner": "approvals",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/ApproveParams",
    "result": "#/definitions/ApprovalDecision",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "approvals.reject": {
    "description": "Reject this action with a reason and a fresh owner proof.",
    "kind": "command",
    "owner": "approvals",
    "callers": [
      "trustedOwner"
    ],
    "target": "base.json#/definitions/CompanyAddress",
    "params": "#/definitions/RejectParams",
    "result": "#/definitions/ApprovalDecision",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  }
} as const;

export interface OperationTypes<View extends "legacy" | "wire" = "legacy"> {
  "approvals.request": {
    target: import("../base/types.js").CompanyAddress;
    params: View extends "legacy" ? import("./types.js").RequestApprovalParams : import("./types.js").ApprovalRequestInput;
    result: View extends "legacy" ? import("./types.js").Approval : import("./types.js").ApprovalRequestResult;
  };
  "approvals.read": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").ReadApprovalParams;
    result: import("./types.js").ApprovalCard<View>;
  };
  "approvals.readRules": {
    target: import("../base/types.js").CompanyAddress;
    params: Record<string, never>;
    result: import("./types.js").RuleSet;
  };
  "approvals.setRules": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").SetRulesParams;
    result: import("./types.js").RuleSet;
  };
  "approvals.approve": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").ApproveParams;
    result: import("./types.js").ApprovalDecision;
  };
  "approvals.reject": {
    target: import("../base/types.js").CompanyAddress;
    params: import("./types.js").RejectParams;
    result: import("./types.js").ApprovalDecision;
  };
}
