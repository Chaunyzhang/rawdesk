// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.

/**
 * Letters, digits, - and _, starting with a letter or digit. rawdesk is RawDesk's own
 * server and cannot be registered.
 */
type ToolServerName = string;

/**
 * servers sorted by name.
 */
export type ToolServerRegistry = {
    servers: ToolServerEntry[];
}

export type ToolServerEntry = {
    /**
     * true when the server is a local command or names a credential, and the owner has not
     * saved it as it now stands: no role gets it until the owner saves it with mcp.setServer.
     */
    awaitingOwner: boolean;
    server:        ToolServer;
    version:       number;
}

/**
 * stdio starts command with args on the computer that runs the role; http connects to url.
 * Each env or header name appears once.
 */
export type ToolServer = {
    args?:     string[];
    command?:  string;
    env?:      ToolServerEnv[];
    name:      string;
    transport: Transport;
    headers?:  ToolServerHeader[];
    /**
     * No user name, password or secret-looking query parameter (key, token, secret, password,
     * auth, signature); send secrets as headers by credentialRef.
     */
    url?: string;
}

/**
 * An environment variable of a local server: plain text for settings that are not secret,
 * or a credential by name.
 */
export type ToolServerEnv = {
    credentialRef?: string;
    name:           string;
    text?:          string;
}

/**
 * An HTTP header of a remote server: plain text for values that are not secret, or a
 * credential by name.
 */
export type ToolServerHeader = {
    credentialRef?: string;
    name:           string;
    text?:          string;
}

export type Transport = "stdio" | "http";

export type ListToolServersParams = {
}

export type SetToolServerParams = {
    server: ToolServer;
}

export type RemoveToolServerParams = {
    name: string;
}

/**
 * roles are the roles whose settings dropped the server, sorted.
 */
export type RemovedToolServer = {
    name:  string;
    roles: string[];
}

export type ApplyOrgStep = {
    displayName: string;
    key:         string;
    op:          ApplyOrgStepOp;
}

export type ApplyOrgStepOp = "org";

export type ApplyNodeStep = {
    carriesBudget:      boolean;
    carriesCredentials: boolean;
    displayName:        string;
    executionScope?:    ApplyScopeRef;
    key:                string;
    kind:               string;
    op:                 ApplyNodeStepOp;
    org:                ApplyRef;
    parent?:            ApplyRef;
    responsibility?:    string;
    rules?:             string;
}

export type ApplyScopeRef = ApplyScopeRefClass | ApplyScopeRefEnum;

export type ApplyScopeRefClass = {
    key?: string;
    id?:  string;
}

export type ApplyScopeRefEnum = "world";

export type ApplyNodeStepOp = "node";

/**
 * Reference to a request-local key or an existing object ID.
 */
export type ApplyRef = {
    key?: string;
    id?:  string;
}

export type ApplyRoleStep = {
    defaultHelperRole?: ApplyRef;
    displayName:        string;
    executionScope:     ApplyScopeRef;
    key:                string;
    kind?:              string;
    node?:              ApplyRef;
    op:                 ApplyRoleStepOp;
    org:                ApplyRef;
    permissionTags?:    string[];
    prompt:             string;
    responsibility:     string;
    soul?:              string;
    terminal?:          boolean;
    upfrontTools?:      string[];
}

export type ApplyRoleStepOp = "role";

export type ApplyLinkStep = {
    from:            ApplyRef;
    kind:            string;
    op:              ApplyLinkStepOp;
    org:             ApplyRef;
    responsibility?: string;
    to:              ApplyRef;
}

export type ApplyLinkStepOp = "link";

export type ApplyHelperStep = {
    helper: ApplyRef;
    op:     ApplyHelperStepOp;
    role:   ApplyRef;
}

export type ApplyHelperStepOp = "helper";

export type OrganizationApplyParams = {
    requestId: string;
    steps:     [ApplyStep, ...ApplyStep[]];
}

export type ApplyStep = {
    displayName?:        string;
    key?:                string;
    op:                  ApplyStepOp;
    carriesBudget?:      boolean;
    carriesCredentials?: boolean;
    executionScope?:     ApplyScopeRef;
    kind?:               string;
    org?:                ApplyRef;
    parent?:             ApplyRef;
    responsibility?:     string;
    rules?:              string;
    defaultHelperRole?:  ApplyRef;
    node?:               ApplyRef;
    permissionTags?:     string[];
    prompt?:             string;
    soul?:               string;
    terminal?:           boolean;
    upfrontTools?:       string[];
    from?:               ApplyRef;
    to?:                 ApplyRef;
    helper?:             ApplyRef;
    role?:               ApplyRef;
}

export type ApplyStepOp = "org" | "node" | "role" | "link" | "helper";

export type OrganizationApplyResult = {
    keys:     { [key: string]: string };
    revision: number;
}

/**
 * Create at version zero. The receiver checks the scope against the addressed world.
 */
export type CreateMemberParams = {
    carriesBudget?:       boolean;
    carriesCredentials?:  boolean;
    defaultHelperRoleId?: string;
    defaultRoot?:         WorkspaceRef;
    displayName:          string;
    executionScope:       ExecutionScope;
    id:                   string;
    kind:                 CreateMemberParamsKind;
    nodeType?:            string;
    orgId?:               string;
    permissionTags?:      string[];
    responsibility?:      string;
    roots?:               WorkspaceRoots;
    rules?:               string;
    selection?:           HarnessSelection;
    upfrontTools?:        string[];
}

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
}

/**
 * A workspace is selected separately. World work omits scopeId; node work identifies the
 * world and node.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type ExecutionScope = {
    scope:    ScopeKind;
    scopeId?: string;
    worldId:  string;
}

export type ScopeKind = "world" | "node";

export type CreateMemberParamsKind = "node" | "role";

/**
 * The organization transaction keeps the node workspace equal to preferredRoot.
 */
export type WorkspaceRoots = {
    preferredRoot: WorkspaceRef;
    roots:         [WorkspaceRoot, ...WorkspaceRoot[]];
}

export type WorkspaceRoot = {
    kind:      WorkspaceRootKind;
    workspace: WorkspaceRef;
}

export type WorkspaceRootKind = "folder" | "repository";

/**
 * An omitted model preserves the previous selection, null selects the official default, and
 * a string explicitly selects a model.
 */
export type HarnessSelection = {
    accountRef: string;
    driverId?:  string;
    model?:     null | string;
    /**
     * The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
     * Agent starts in its usual setup and RawDesk answers its permission questions.
     */
    permissionMode?: null | string;
    /**
     * Reasoning effort for the selected model; null selects the vendor default.
     */
    reasoningEffort?: null | string;
}

/**
 * The stable ID and first committed version of the new node or role.
 */
export type CreatedMember = {
    id:      string;
    kind:    CreateMemberParamsKind;
    version: number;
}

/**
 * The immutable version directory on the holding instance, including the metadata used in a
 * work prompt.
 */
export type InstalledSkillVersion = {
    digest:        string;
    installedPath: string;
    name:          string;
    packageId:     string;
    purpose:       string;
    roleIds:       string[];
    source:        WorkspaceRef;
    version:       string;
}

/**
 * Desired settings. The occupancy records their observed application independently.
 */
export type RoleSettings = {
    configurations?:      NamedConfiguration[];
    defaultHelperRoleId?: string;
    /**
     * Names from the world's MCP list (mcp.list) selected for this role. Takes effect from the
     * role's next round: the driver hands each one to the Agent next to RawDesk's own rawdesk,
     * with the values of credentials granted to the role's execution scope on the computer that
     * runs it. A local command or a server with a credential that the owner has not saved as it
     * stands, a credential not granted or not readable, or a command not found on that
     * computer, is left out. occupancy.status shows what the session actually has. Left out or
     * empty selects none.
     */
    mcpServers?:            string[];
    prompt?:                string;
    selectedConfiguration?: string;
    skills?:                SkillRef[];
    soul?:                  string;
    terminal?:              boolean;
    upfrontTools?:          string[];
}

export type NamedConfiguration = {
    name:             string;
    roleDescription?: string;
}

/**
 * An exact installed content version, independent of the current package pointer.
 */
export type SkillRef = {
    packageId: string;
    version:   string;
}

/**
 * Rules attached to a node.
 */
export type NodeSettings = {
    rules: string;
}

/**
 * The current organizations and objects of the world next to the Stage-1 role list and
 * preferred workspace.
 */
export type OrganizationStructure = {
    objects: OrganizationObject[];
    orgs?:   Org[];
}

/**
 * Each object has one revision sequence. A relationship or settings change increments
 * version by one. settingsVersion is the object revision at which its settings last changed.
 */
export type OrganizationObject = {
    archived:            boolean;
    avatar?:             RoleAvatarRef;
    carriesBudget?:      boolean;
    carriesCredentials?: boolean;
    kind?:               string;
    nodeId?:             string;
    orgId?:              string;
    parentId?:           string;
    settings?:           ObjectSettings;
    settingsVersion?:    number;
    subject:             OrganizationSubject;
    values:              OrganizationChanges;
    version:             number;
}

/**
 * Immutable reference interpreted within the addressed world.
 */
export type RoleAvatarRef = {
    byteLength: number;
    digest:     string;
    mediaType:  MediaType;
}

export type MediaType = "image/png" | "image/jpeg" | "image/webp";

/**
 * Stored or revised object settings, narrowed by subject.kind to RoleSettings or
 * NodeSettings.
 */
export type ObjectSettings = {
    configurations?:      NamedConfiguration[];
    defaultHelperRoleId?: string;
    /**
     * Names from the world's MCP list (mcp.list) selected for this role. Takes effect from the
     * role's next round: the driver hands each one to the Agent next to RawDesk's own rawdesk,
     * with the values of credentials granted to the role's execution scope on the computer that
     * runs it. A local command or a server with a credential that the owner has not saved as it
     * stands, a credential not granted or not readable, or a command not found on that
     * computer, is left out. occupancy.status shows what the session actually has. Left out or
     * empty selects none.
     */
    mcpServers?:            string[];
    prompt?:                string;
    rules?:                 string;
    selectedConfiguration?: string;
    skills?:                SkillRef[];
    soul?:                  string;
    terminal?:              boolean;
    upfrontTools?:          string[];
}

/**
 * Stable object inside the addressed world.
 */
export type OrganizationSubject = {
    id:   string;
    kind: OrganizationSubjectKind;
}

export type OrganizationSubjectKind = "world" | "org" | "node" | "role";

/**
 * Stored object values. A supplied roots or relations collection replaces the collection
 * for this object.
 */
export type OrganizationChanges = {
    defaultRoot?:    WorkspaceRef;
    displayName?:    string;
    executionScope?: ExecutionScope;
    office?:         WorkspaceRef;
    permissionTags?: string[];
    relations?:      OrganizationRelation[];
    responsibility?: string;
    roots?:          WorkspaceRoots;
}

/**
 * A named, directed edge. Responsibility belongs to this relationship.
 */
export type OrganizationRelation = {
    from:            OrganizationSubject;
    kind:            string;
    orgId?:          string;
    relationId:      string;
    responsibility?: string;
    to:              OrganizationSubject;
}

/**
 * Generic organization grouping record and origin attribution.
 */
export type Org = {
    archived:    boolean;
    displayName: string;
    id:          string;
    plugin?:     PluginSource;
    revision:    number;
}

/**
 * Plugin identity and version that created an organization.
 */
export type PluginSource = {
    id:      string;
    version: string;
}

/**
 * Update fields, the role avatar, or both in one revision. Alternatively restore a
 * historical version as a new version.
 */
export type UpdateOrganizationParams = {
    avatar?:         RoleAvatarChange;
    changes?:        UpdateOrganizationChanges;
    restoreVersion?: number;
    subject:         OrganizationSubject;
}

/**
 * Set a role avatar from base64 image bytes or clear it to use the Agent icon.
 */
export type RoleAvatarChange = {
    bytesBase64?: string;
    clear?:       boolean;
}

/**
 * Editable fields for organization.update. Passing null for office, roots, or defaultRoot
 * removes the field to inherit from the parent layer.
 */
export type UpdateOrganizationChanges = {
    defaultRoot?:    WorkspaceRef | null;
    displayName?:    string;
    executionScope?: ExecutionScope;
    office?:         WorkspaceRef | null;
    permissionTags?: string[];
    relations?:      OrganizationRelation[];
    responsibility?: string;
    roots?:          WorkspaceRoots | null;
}

export type ReadRoleAvatarParams = {
    ref: RoleAvatarRef;
}

export type RoleAvatarImage = {
    bytesBase64: string;
    ref:         RoleAvatarRef;
}

/**
 * Apply settings or restore the settings recorded at restoreVersion. The envelope's
 * expectedVersion is the current object version. A restore creates the next object revision
 * and records it as settingsVersion.
 */
export type ReviseSettingsParams = {
    restoreVersion?: number;
    settings?:       ObjectSettings;
    subject:         OrganizationSubject;
}

export type SubjectParams = {
    subject: OrganizationSubject;
}

export type ReadRevisionParams = {
    subject: OrganizationSubject;
    version: number;
}

export type ListRevisionsParams = {
    cursor?: string;
    subject: OrganizationSubject;
}

export type RevisionList = {
    position:  SnapshotPosition;
    revisions: RevisionSummary[];
}

export type SnapshotPosition = {
    complete:             boolean;
    connectionGeneration: number;
    filter:               { [key: string]: unknown };
    nextCursor?:          string;
    snapshotId:           string;
    target:               TargetAddress;
    watermark:            number;
}

/**
 * Each operation specifies the address at which its owner accepts the request.
 */
export type TargetAddress = {
    deviceId:   string;
    instanceId: string;
    roleId?:    string;
    worldId?:   string;
}

/**
 * Relationship and settings changes share one revision sequence per object and each advance
 * it by one. For either restore operation, expectedVersion is the current object version
 * and restoreVersion selects a historical revision of that object. The previous revision
 * and originating owner item remain addressable.
 */
export type RevisionSummary = {
    author:           MessageAuthor;
    changedFields:    string[];
    itemId:           string;
    original?:        Original;
    previousVersion?: number;
    restoredFrom?:    number;
    subject:          OrganizationSubject;
    version:          number;
}

/**
 * The owner, role or system that sent the message. For a role, subjectId is its stable
 * roleId.
 */
export type MessageAuthor = {
    deviceId:   string;
    instanceId: string;
    kind:       AuthorKind;
    subjectId:  string;
    worldId:    string;
}

export type AuthorKind = "owner" | "role" | "system";

export type Original = {
    holder:   InstanceAddress;
    sourceId: string;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

/**
 * Full state at the requested revision.
 */
export type OrganizationRevision = {
    state:   OrganizationObject;
    summary: RevisionSummary;
}

/**
 * The prepared package manifest supplies its stable ID, version and digest.
 */
export type InstallSkillParams = {
    roleIds?: string[];
    source:   WorkspaceRef;
}

/**
 * Install a new version from source for this package; existing version references remain
 * readable.
 */
export type UpdateSkillParams = {
    packageId: string;
    roleIds?:  string[];
    source:    WorkspaceRef;
}

export type ShareSkillParams = {
    destination: WorkspaceRef;
    skill:       SkillRef;
}

/**
 * The exported package at the selected destination.
 */
export type SharedSkill = {
    destination: WorkspaceRef;
    digest:      string;
    skill:       SkillRef;
}

export type ListPluginsParams = {
    includeUninstalled?: boolean;
}

export type PluginListResult = {
    errors?: PluginScanError[];
    plugins: PluginInfo[];
}

export type PluginScanError = {
    location: string;
    reason:   string;
}

export type PluginInfo = {
    available:        boolean;
    description:      string;
    id:               string;
    kind:             PluginKind;
    location?:        string;
    missingRequires?: string[];
    name:             string;
    provides?:        string[];
    reason?:          string;
    requires?:        string[];
    source:           PluginSourceKind;
    version:          string;
}

export type PluginKind = "template" | "module";

export type PluginSourceKind = "preinstalled" | "user";

export type InstallPluginParams = {
    path: string;
}

export type PluginRefParams = {
    id: string;
}

export type PluginMutationResult = {
    plugin: PluginInfo;
}

export type UninstallPluginResult = {
    id:          string;
    uninstalled: boolean;
}

export type ListToolsParams = {
    pluginId?: string;
}

export type PluginToolList = {
    tools: PluginToolDef[];
}

export type PluginToolDef = {
    description: string;
    inputSchema: { [key: string]: unknown };
    mcpName:     string;
    name:        string;
    pluginId:    string;
    pluginName:  string;
}

export type CallPluginToolParams = {
    input?:    { [key: string]: unknown };
    name:      string;
    pluginId?: string;
}

export type CallPluginToolResult = {
    name:     string;
    output:   { [key: string]: unknown };
    pluginId: string;
}

export type PluginToolTarget = import("../base/types.js").WorldAddress | import("../base/types.js").InstanceAddress;
