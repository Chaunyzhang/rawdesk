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
  },
  "plugins.list": {
    "description": "【待产品定】列出预装目录和用户目录合并后的插件及可用状态（已卸载的不在此列表）。",
    "kind": "query",
    "owner": "extensions",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/ListPluginsParams",
    "result": "#/definitions/PluginListResult",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "plugins.install": {
    "description": "【待产品定】将本地插件文件夹校验证书/清单与内容后安装到当前实例的用户插件目录。",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/InstallPluginParams",
    "result": "#/definitions/PluginMutationResult",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "plugins.uninstall": {
    "description": "【待产品定】卸载指定插件；预装插件只在用户目录登记已卸状态，不删除已创建的组织与数据。",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/PluginRefParams",
    "result": "#/definitions/UninstallPluginResult",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "plugins.restore": {
    "description": "【待产品定】将已卸载的预装插件恢复为可用状态。",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/PluginRefParams",
    "result": "#/definitions/PluginMutationResult",
    "error": "base.json#/definitions/CommandError",
    "cli": null,
    "mcp": null
  },
  "tools.list": {
    "description": "【待产品定】列出当前已安装且可用插件所登记的全部插件工具。",
    "kind": "query",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/InstanceAddress",
    "params": "#/definitions/ListToolsParams",
    "result": "#/definitions/PluginToolList",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "tools",
      "list"
    ],
    "mcp": "tools_list"
  },
  "tools.call": {
    "description": "【待产品定】调用已安装可用插件登记的工具；以调用方身份执行并按权限交集校验。",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "#/definitions/PluginToolTarget",
    "params": "#/definitions/CallPluginToolParams",
    "result": "#/definitions/CallPluginToolResult",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "tools",
      "call"
    ],
    "mcp": "tools_call"
  },
  "mcp.list": {
    "description": "List the MCP servers registered in this world. Each role chooses from them in its settings (mcpServers, changed with organization.reviseSettings).",
    "kind": "query",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/ListToolServersParams",
    "result": "#/definitions/ToolServerRegistry",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "mcp",
      "list"
    ],
    "mcp": "mcp_list"
  },
  "mcp.roleStatus": {
    "description": "Which of the target role's chosen MCP servers its latest launch connected, and which it left out and why. Changes to the choice take effect from the role's next launch.",
    "kind": "query",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/RoleAddress",
    "params": "#/definitions/ListToolServersParams",
    "result": "#/definitions/RoleToolServerStatus",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "mcp",
      "role-status"
    ],
    "mcp": "mcp_role_status"
  },
  "mcp.setServer": {
    "description": "Register an MCP server in this world, or change one. expectedVersion is the server's current version, 0 for a new name. Secrets go in by credential name only, never in the URL; the owner grants the credential.",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/SetToolServerParams",
    "result": "#/definitions/ToolServerEntry",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "mcp",
      "set-server"
    ],
    "mcp": "mcp_set_server"
  },
  "mcp.removeServer": {
    "description": "Remove an MCP server from this world. expectedVersion is the server's current version. The name leaves the settings of every role that chose it, in the same change.",
    "kind": "command",
    "owner": "extensions",
    "callers": [
      "owner",
      "role"
    ],
    "target": "base.json#/definitions/WorldAddress",
    "params": "#/definitions/RemoveToolServerParams",
    "result": "#/definitions/RemovedToolServer",
    "error": "base.json#/definitions/CommandError",
    "cli": [
      "mcp",
      "remove-server"
    ],
    "mcp": "mcp_remove_server"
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
  "plugins.list": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").ListPluginsParams;
    result: import("./types.js").PluginListResult;
  };
  "plugins.install": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").InstallPluginParams;
    result: import("./types.js").PluginMutationResult;
  };
  "plugins.uninstall": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").PluginRefParams;
    result: import("./types.js").UninstallPluginResult;
  };
  "plugins.restore": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").PluginRefParams;
    result: import("./types.js").PluginMutationResult;
  };
  "tools.list": {
    target: import("../base/types.js").InstanceAddress;
    params: import("./types.js").ListToolsParams;
    result: import("./types.js").PluginToolList;
  };
  "tools.call": {
    target: import("./types.js").PluginToolTarget;
    params: import("./types.js").CallPluginToolParams;
    result: import("./types.js").CallPluginToolResult;
  };
  "mcp.list": {
    target: import("../base/types.js").WorldAddress;
    params: Record<string, never>;
    result: import("./types.js").ToolServerRegistry;
  };
  "mcp.roleStatus": {
    target: import("../base/types.js").RoleAddress;
    params: Record<string, never>;
    result: import("./types.js").RoleToolServerStatus;
  };
  "mcp.setServer": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").SetToolServerParams;
    result: import("./types.js").ToolServerEntry;
  };
  "mcp.removeServer": {
    target: import("../base/types.js").WorldAddress;
    params: import("./types.js").RemoveToolServerParams;
    result: import("./types.js").RemovedToolServer;
  };
}
