import type {
  ConstraintOp,
  OrgExecutionScope,
  OrgInfo,
  OrgNodeSnapshot,
  OrgRelationSnapshot,
  PluginManifest,
} from '@rawdesk/extensions/plugin-api';

export type ConstraintDirection = 'down' | 'up' | 'adjacent' | 'sameLevel' | 'any' | 'none';

export type TemplateNodeKindDef = {
  displayName?: string;
  carriesBudget: boolean;
  carriesCredentials: boolean;
};

export type TemplateNodeDef = {
  key: string;
  kind: string;
  displayName: string;
  responsibility?: string;
  rules?: string;
  executionScope: string;
};

export type TemplateEndpoint = {
  kind: 'role' | 'node';
  key: string;
};

export type TemplateRelationDef = {
  kind: string;
  from: TemplateEndpoint;
  to: TemplateEndpoint;
  responsibility?: string;
};

export type TemplateConstraintRule = {
  ops: ConstraintOp[];
  direction: ConstraintDirection;
  allowRaw: boolean;
  reason?: string;
};

export type TemplateRoleDef = {
  key: string;
  displayName: string;
  responsibility: string;
  executionScope: string;
  terminal: boolean;
  permissionTags?: string[];
  soul?: string;
  defaultHelperRole?: string;
  prompt: string;
};

export type TemplateDefinition = {
  displayName: string;
  nodeKinds: Record<string, TemplateNodeKindDef>;
  nodes: TemplateNodeDef[];
  roles: TemplateRoleDef[];
  relations: TemplateRelationDef[];
  hierarchyLinkKinds: string[];
  defaultHelperRole?: string;
  constraints: TemplateConstraintRule[];
};

export type LoadedTemplate = {
  dir: string;
  manifest: PluginManifest;
  readme: string;
  template: TemplateDefinition;
};

export type OrgChartRoleNode = {
  roleId: string;
  displayName: string;
  responsibility?: string;
  executionScope?: OrgExecutionScope;
  terminal?: boolean;
  archived: boolean;
  children: OrgChartRoleNode[];
};

export type OrgChartResult = {
  org: OrgInfo;
  templateId: string;
  hierarchyLinkKinds: string[];
  trees: OrgChartRoleNode[];
  nodes: OrgNodeSnapshot[];
  otherLinks: OrgRelationSnapshot[];
};

/** Validation error carrying the exact failing file, field path, and reason. */
export class TemplateValidationError extends Error {
  readonly file: string;
  readonly location: string;
  readonly reason: string;

  constructor(file: string, location: string, reason: string) {
    super(`[${file}] ${location}: ${reason}`);
    this.name = 'TemplateValidationError';
    this.file = file;
    this.location = location;
    this.reason = reason;
  }
}
