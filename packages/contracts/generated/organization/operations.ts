// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.

export const schemaFile = "@rawdesk/contracts/schema/organization.json";
export const operations = {
  "organization.update": {
    "description": "Update organization fields or restore an earlier version.",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/UpdateOrganizationParams",
    "result": "#/definitions/RevisionSummary",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "update"
    ],
    "mcp": "organization_update"
  },
  "organization.archive": {
    "description": "Archive an organization object and retain its history.",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SubjectParams",
    "result": "#/definitions/RevisionSummary",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "archive"
    ],
    "mcp": "organization_archive"
  },
  "organization.apply": {
    "description": "Apply an atomic batch of organization, node, role, and relation creation steps.",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/OrganizationApplyParams",
    "result": "#/definitions/OrganizationApplyResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "apply"
    ],
    "mcp": "organization_apply"
  },
  "organization.reviseSettings": {
    "description": "Revise desired settings or restore their earlier version.",
    "kind": "command",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReviseSettingsParams",
    "result": "#/definitions/RevisionSummary",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "revise-settings"
    ],
    "mcp": "organization_revise_settings"
  },
  "extensions.installSkill": {
    "description": "Install a local Skill package.",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/InstallSkillParams",
    "result": "#/definitions/InstalledSkillVersion",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "extensions",
      "install-skill"
    ],
    "mcp": "extensions_install_skill"
  },
  "extensions.updateSkill": {
    "description": "Install a new exact version of a Skill package.",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/UpdateSkillParams",
    "result": "#/definitions/InstalledSkillVersion",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "extensions",
      "update-skill"
    ],
    "mcp": "extensions_update_skill"
  },
  "extensions.shareSkill": {
    "description": "Export the selected version to a local destination.",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ShareSkillParams",
    "result": "#/definitions/SharedSkill",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "extensions",
      "share-skill"
    ],
    "mcp": "extensions_share_skill"
  },
  "revisions.list": {
    "description": "List the revisions of an organization object.",
    "kind": "query",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListRevisionsParams",
    "result": "#/definitions/RevisionList",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "revisions",
      "list"
    ],
    "mcp": "revisions_list"
  },
  "revisions.read": {
    "description": "Read an organization object at the requested revision.",
    "kind": "query",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReadRevisionParams",
    "result": "#/definitions/OrganizationRevision",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "revisions",
      "read"
    ],
    "mcp": "revisions_read"
  },
  "organization.readAvatar": {
    "description": "Read the copied image bytes for a registered world role avatar.",
    "kind": "query",
    "owner": "organization",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ReadRoleAvatarParams",
    "result": "#/definitions/RoleAvatarImage",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "organization",
      "read-avatar"
    ],
    "mcp": "organization_read_avatar"
  }
} as const;

export interface OperationTypes {
  "organization.update": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").UpdateOrganizationParams;
    result: import("./types.js").RevisionSummary;
  };
  "organization.archive": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SubjectParams;
    result: import("./types.js").RevisionSummary;
  };
  "organization.apply": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").OrganizationApplyParams;
    result: import("./types.js").OrganizationApplyResult;
  };
  "organization.reviseSettings": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReviseSettingsParams;
    result: import("./types.js").RevisionSummary;
  };
  "extensions.installSkill": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").InstallSkillParams;
    result: import("./types.js").InstalledSkillVersion;
  };
  "extensions.updateSkill": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").UpdateSkillParams;
    result: import("./types.js").InstalledSkillVersion;
  };
  "extensions.shareSkill": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ShareSkillParams;
    result: import("./types.js").SharedSkill;
  };
  "revisions.list": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ListRevisionsParams;
    result: import("./types.js").RevisionList;
  };
  "revisions.read": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadRevisionParams;
    result: import("./types.js").OrganizationRevision;
  };
  "organization.readAvatar": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").ReadRoleAvatarParams;
    result: import("./types.js").RoleAvatarImage;
  };
}
