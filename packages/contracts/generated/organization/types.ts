// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.

/**
 * Create at version zero. The receiver checks the scope against the addressed world.
 */
export type CreateMemberParams = {
    defaultRoot?:    WorkspaceRef;
    displayName:     string;
    executionScope:  ExecutionScope;
    id:              string;
    kind:            CreateMemberParamsKind;
    nodeKind?:       string;
    permissionTags?: string[];
    presetId?:       string;
    presetRoleKey?:  string;
    responsibility?: string;
    roots?:          WorkspaceRoots;
    selection?:      HarnessSelection;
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
    configurations?:        NamedConfiguration[];
    prompt?:                string;
    selectedConfiguration?: string;
    skills?:                SkillRef[];
    soul?:                  string;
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
 * Business rules on a node.
 */
export type NodeSettings = {
    businessRules: string;
}

/**
 * The current objects of the world next to the Stage-1 role list and preferred workspace.
 */
export type OrganizationStructure = {
    installedPresets?:    InstalledPreset[];
    objects:              OrganizationObject[];
    relationProvenances?: RelationProvenance[];
}

export type InstalledPreset = {
    manifest?: { [key: string]: unknown };
    presetId:  string;
    version:   number;
}

/**
 * Each object has one revision sequence. A relationship or settings change increments
 * version by one. settingsVersion is the object revision at which its settings last changed.
 */
export type OrganizationObject = {
    archived:         boolean;
    avatar?:          RoleAvatarRef;
    provenance?:      ObjectProvenance;
    settings?:        ObjectSettings;
    settingsVersion?: number;
    subject:          OrganizationSubject;
    values:           OrganizationChanges;
    version:          number;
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
 * Origin provenance recorded on the world, built-in RAW, preset, or custom member.
 */
export type ObjectProvenance = {
    builtinRawRoleId?: string;
    installedPresets?: InstalledPresetSummary[];
    kind:              OrganizationSubjectKind;
    nodeId?:           string;
    nodeKey?:          string;
    nodeKind?:         string;
    origin?:           ObjectProvenanceOrigin;
    owner?:            Owner;
    presetId?:         string;
    presetVersion?:    number;
    rawOverlay?:       RawOverlayProvenance;
    roleId?:           string;
    roleKey?:          string;
    worldId?:          string;
}

export type InstalledPresetSummary = {
    presetId: string;
    version:  number;
}

export type OrganizationSubjectKind = "world" | "node" | "role";

export type ObjectProvenanceOrigin = "builtin" | "preset" | "custom";

export type Owner = "world";

export type RawOverlayProvenance = {
    origin:        RawOverlayProvenanceOrigin;
    presetId:      string;
    presetVersion: number;
    prompt:        string;
}

export type RawOverlayProvenanceOrigin = "preset";

/**
 * Stored or revised object settings, narrowed by subject.kind to RoleSettings or
 * NodeSettings.
 */
export type ObjectSettings = {
    businessRules?:         string;
    configurations?:        NamedConfiguration[];
    prompt?:                string;
    selectedConfiguration?: string;
    skills?:                SkillRef[];
    soul?:                  string;
}

/**
 * Stable object inside the addressed world.
 */
export type OrganizationSubject = {
    id:   string;
    kind: OrganizationSubjectKind;
}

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
    relationId:      string;
    responsibility?: string;
    to:              OrganizationSubject;
}

/**
 * Origin provenance recorded on a world relation.
 */
export type RelationProvenance = {
    origin:         RelationProvenanceOrigin;
    presetId?:      string;
    presetVersion?: number;
    relation:       OrganizationRelation;
    relationKey?:   string;
}

export type RelationProvenanceOrigin = "preset" | "custom";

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
