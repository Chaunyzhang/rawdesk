/** Local key or existing object ID referenced within an apply request. */
export type Ref = { key: string } | { id: string };

/** Atomic organization structure creation step accepted by organization.apply. */
export type ApplyStep =
  | { op: 'org'; key: string; displayName: string }
  | {
      op: 'node';
      key: string;
      org: Ref;
      parent?: Ref;
      displayName: string;
      kind: string;
      carriesBudget: boolean;
      carriesCredentials: boolean;
      responsibility?: string;
      rules?: string;
      executionScope?: Ref | 'world';
    }
  | {
      op: 'role';
      key: string;
      org: Ref;
      node?: Ref;
      kind?: string;
      displayName: string;
      executionScope: Ref | 'world';
      responsibility: string;
      prompt: string;
      soul?: string;
      permissionTags?: string[];
      terminal?: boolean;
      defaultHelperRole?: Ref;
      upfrontTools?: string[];
    }
  | {
      op: 'link';
      org: Ref;
      kind: string;
      from: Ref;
      to: Ref;
      responsibility?: string;
    }
  | {
      op: 'helper';
      role: Ref;
      helper: Ref;
    };

export type ApplyReceipt = {
  keys: Record<string, string>;
  revision: number;
};

export type PluginKind = 'template' | 'module';

export type PluginManifest = {
  id: string;
  version: string;
  name: string;
  description: string;
  kind: PluginKind;
  entry?: string;
  provides?: string[];
  requires?: string[];
};

export type InstalledPlugin = {
  manifest: PluginManifest;
  dir: string;
};

export type ToolDef = {
  /** Preinstalled modules only. Local collaboration, without external actions or privilege changes. */
  localCollaboration?: true;
  name: string;
  description: string;
  inputSchema: object;
};

export type ConstraintOp =
  | 'delegate'
  | 'spawnWorker'
  | 'send'
  | 'createMember'
  | 'link'
  | 'unlink'
  | 'archive';

export type ConstraintQuery = {
  op: ConstraintOp;
  callerRoleId: string;
  targetIds: string[];
  orgId: string;
};

export type ConstraintAnswer =
  | { allow: true }
  | { allow: false; reason: string };

export type OrgExecutionScope =
  | { scope: 'world'; worldId: string; scopeId?: never }
  | { scope: 'node'; worldId: string; scopeId: string };

export type OrgSubject = {
  kind: 'world' | 'node' | 'role';
  id: string;
};

export type OrgPluginRef = {
  id: string;
  version: string;
};

export type OrgInfo = {
  id: string;
  displayName: string;
  plugin?: OrgPluginRef;
  version?: number;
  archived?: boolean;
};

export type OrgNodeSnapshot = {
  id: string;
  displayName: string;
  orgId?: string;
  parentId?: string;
  kind: string;
  carriesBudget: boolean;
  carriesCredentials: boolean;
  responsibility?: string;
  rules?: string;
  executionScope?: OrgExecutionScope;
  archived?: boolean;
};

export type OrgRoleSnapshot = {
  id: string;
  displayName: string;
  orgId?: string;
  nodeId?: string;
  kind?: string;
  executionScope?: OrgExecutionScope;
  responsibility?: string;
  permissionTags?: string[];
  terminal?: boolean;
  defaultHelperRoleId?: string;
  archived?: boolean;
};

export type OrgRelationSnapshot = {
  relationId: string;
  kind: string;
  from: OrgSubject;
  to: OrgSubject;
  responsibility?: string;
  orgId?: string;
};

/** Read-only snapshot of one organization passed to plugins and constraint checks. */
export type OrgSnapshot = {
  org: OrgInfo;
  nodes: OrgNodeSnapshot[];
  roles: OrgRoleSnapshot[];
  relations: OrgRelationSnapshot[];
};

/** Restricted host port provided to loaded module plugins. */
export type PluginHost = {
  /** Only the local key of a newly created role can be nominated. No account or permission inputs. */
  apply(asPlugin: string, steps: ApplyStep[], options?: { inheritCreatorAgentFor: string }): Promise<ApplyReceipt>;
  readOrg(orgId: string): Promise<OrgSnapshot>;
};

/** Entry module contract exported as default by a kind="module" plugin. */
export type PluginModule = {
  setDependents(plugins: InstalledPlugin[]): void;
  tools(): ToolDef[];
  callTool(name: string, input: unknown, host: PluginHost): Promise<unknown>;
  check?(orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot): ConstraintAnswer;
};
