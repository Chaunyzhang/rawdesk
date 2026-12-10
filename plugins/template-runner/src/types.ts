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
  parents: string[];
};

export type TemplateHierarchyRule = {
  from: string;
  to: string;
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
  placedIn: string[];
  terminal: boolean;
  permissionTags?: string[];
  soul?: string;
  upfrontTools?: string[];
  prompt: string;
};

export type TemplateDefinition = {
  displayName: string;
  nodeKinds: Record<string, TemplateNodeKindDef>;
  roleKinds: TemplateRoleDef[];
  hierarchy: TemplateHierarchyRule[];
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
  kind?: string;
  nodeId?: string;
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
  relations: OrgRelationSnapshot[];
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
