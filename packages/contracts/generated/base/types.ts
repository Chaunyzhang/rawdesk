// Generated from packages/contracts/schema/base.json by scripts/gen-contracts.mjs. Do not edit.

/**
 * An omitted model preserves the previous selection, null selects the official default, and
 * a string explicitly selects a model.
 */
export type HarnessSelection = {
    accountRef: string;
    driverId?:  string;
    model?:     null | string;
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

/**
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type ScopeOwnership = {
    scope:    ScopeKind;
    worldId:  string;
    scopeId?: string;
    [property: string]: unknown;
}

export type DeviceAddress = {
    deviceId: string;
}

/**
 * Explicit startup selection. Existing installations without a mode are world hosts. An
 * executor has an instance root and no world database. Test instances use their own
 * identity and opt in to loopback pairing.
 */
export type InstanceConfiguration = {
    address: InstanceAddress;
    kind:    InstanceKind;
    mode:    InstanceMode;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

export type InstanceKind = "production" | "test";

export type InstanceMode = "world" | "executor";

/**
 * The receiving connection supplies the authenticated caller independently of this request.
 */
export type CommandEnvelope = {
    commandId:        string;
    expectedVersion?: number;
    method:           string;
    params:           { [key: string]: unknown };
    protocolMajor:    number;
    target:           TargetAddress;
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
 * The sequence identifies the durable world commit. Result is the registered operation’s
 * response data.
 */
export type CommittedReceipt = {
    actionId?:      string;
    commandId:      string;
    commitSequence: number;
    result:         { [key: string]: unknown };
    status:         CommittedReceiptStatus;
}

export type CommittedReceiptStatus = "received" | "applied";

export type FailedReceipt = {
    actionId?: string;
    commandId: string;
    error:     CommandError;
    status:    FailedReceiptStatus;
}

export type CommandError = {
    code:          ErrorCode;
    correlationId: string;
    location:      string;
    retry:         Retry;
}

export type ErrorCode = "HOST_OFFLINE" | "ACCOUNT_LOGIN_REQUIRED" | "PROTOCOL_UNSUPPORTED" | "WRITE_CONFLICT" | "EFFECT_UNKNOWN" | "INSTANCE_MISMATCH" | "INVALID_ARGUMENT" | "ACCESS_DENIED" | "EXTERNAL_UNAVAILABLE" | "NOT_FOUND" | "PEER_IDENTITY_MISMATCH";

export type Retry = "sameCommand" | "reconcileFirst" | "loginAgain" | "correctInput" | "none";

export type FailedReceiptStatus = "failed" | "needsReconciliation";

/**
 * The sequence identifies the durable world commit. Result is the registered operation’s
 * response data.
 */
export type Receipt = {
    actionId?:       string;
    commandId:       string;
    commitSequence?: number;
    result?:         { [key: string]: unknown };
    status:          ReceiptStatus;
    error?:          CommandError;
}

export type ReceiptStatus = "received" | "applied" | "failed" | "needsReconciliation";

export type CreateOrganizationParams = {
    presetId:  string;
    workspace: WorkspaceRef;
}

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
}

export type ReadOrganizationParams = {
}

export type OrganizationSnapshot = {
    worlds: CreatedOrganization[];
}

export type CreatedOrganization = {
    roles:      RoleSummary[];
    structure?: OrganizationStructure;
    version:    number;
    workspace:  WorkspaceRef;
    world:      WorldAddress;
}

export type RoleSummary = {
    address:     RoleAddress;
    displayName: string;
}

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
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
    settings?:        RoleSettings;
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
    kind:              ProvenanceKind;
    nodeId?:           string;
    nodeKey?:          string;
    nodeKind?:         string;
    origin?:           ProvenanceOrigin;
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

export type ProvenanceKind = "world" | "node" | "role";

export type ProvenanceOrigin = "builtin" | "preset" | "custom";

export type Owner = "world";

export type RawOverlayProvenance = {
    origin:        RawOverlayOrigin;
    presetId:      string;
    presetVersion: number;
    prompt:        string;
}

export type RawOverlayOrigin = "preset";

/**
 * Desired settings. The occupancy records their observed application independently.
 */
export type RoleSettings = {
    businessRules?:         string;
    configurations?:        NamedConfiguration[];
    prompt?:                string;
    selectedConfiguration?: string;
    skills?:                SkillRef[];
    soul?:                  string;
}

export type NamedConfiguration = {
    harness:          string;
    model:            string;
    name:             string;
    reasoningEffort?: string;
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
 * Stable object inside the addressed world.
 */
export type OrganizationSubject = {
    id:   string;
    kind: ProvenanceKind;
}

/**
 * Editable fields. A supplied roots or relations collection replaces the collection for
 * this object.
 */
export type OrganizationChanges = {
    defaultRoot?:    DefaultRootClass;
    displayName?:    string;
    executionScope?: ExecutionScopeClass;
    office?:         DefaultRootClass;
    permissionTags?: string[];
    relations?:      OrganizationRelation[];
    responsibility?: string;
    roots?:          WorkspaceRoots;
}

export type DefaultRootClass = {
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
export type ExecutionScopeClass = {
    scope:    ScopeKind;
    scopeId?: string;
    worldId:  string;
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
 * The organization transaction keeps the node workspace equal to preferredRoot.
 */
export type WorkspaceRoots = {
    preferredRoot: DefaultRootClass;
    roots:         [WorkspaceRoot, ...WorkspaceRoot[]];
}

export type WorkspaceRoot = {
    kind:      RootKind;
    workspace: DefaultRootClass;
}

export type RootKind = "folder" | "repository";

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

export type WorldAddress = {
    deviceId:   string;
    instanceId: string;
    worldId:    string;
}

export type SendMessageParams = {
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    conversationId: string;
    groupId?:       string;
    mentions?:      RoleAddress[];
    messageId:      string;
    /**
     * Recipient roles. An empty list sends only to the world owner in this conversation.
     */
    recipients:  RoleAddress[];
    relationId?: string;
    scope?:      ScopeKind;
    scopeId?:    string;
    workspace?:  WorkspaceRef;
    worldId?:    string;
}

/**
 * Meaning of causeId: a replied-to message, a related assignment, the original source being
 * corrected, or an action referenced by approval mail.
 */
export type MessageCauseKind = "message" | "assignment" | "correction" | "action";

export type SentMessage = {
    conversationId?: string;
    deliveries:      RecipientReceipt[];
    messageId:       string;
}

export type RecipientReceipt = {
    commitSequence: number;
    memberVersion:  number;
    messageId:      string;
    recipient:      RoleAddress;
    status:         RecipientReceiptStatus;
}

export type RecipientReceiptStatus = "pending" | "received" | "consumed";

export type ReadConversationParams = {
    conversationId?: string;
    cursor?:         string;
    /**
     * Include the current speech draft in the role's owner conversation.
     */
    includeRoundActivity?: boolean;
}

export type SubscribeConversationParams = {
    afterSequence:   number;
    conversationId?: string;
    /**
     * Follow changes to the role's rounds as well as mail. A draft is a replaceable snapshot
     * independent of the commit watermark.
     */
    includeRoundActivity?: boolean;
    /**
     * Include observed Unix millisecond timestamps for live latency measurements.
     */
    includeTiming?: boolean;
}

export type ConversationSnapshot = {
    blindReplies?: BlindReplyView[];
    deliveries:    RecipientReceipt[];
    itemIds?:      string[];
    messages:      Message[];
    position:      SnapshotPosition;
    replies?:      RoundReply[];
    speechDraft?:  SpeechDraft;
}

/**
 * Before reveal, the private reply is readable by its author, the designated collector, and
 * the owner authenticated over a trusted connection. Never an ordinary Message or activity
 * event.
 */
export type BlindReplyView = {
    author:         MessageAuthor;
    body:           string;
    collector:      MessageAuthor;
    conversationId: string;
    memberVersion:  number;
    receipt:        ReceiptRef;
    replyId:        string;
    sourceRefs:     RecordSourceRef[];
}

/**
 * The owner, role or system that sent the message. For a role, subjectId is its stable
 * roleId.
 */
export type MessageAuthor = {
    deviceId:   string;
    instanceId: string;
    kind:       Kind;
    subjectId:  string;
    worldId:    string;
}

export type Kind = "owner" | "role" | "system";

/**
 * The original command receipt on this world writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

/**
 * Use holder and sourceId before the original collector has assigned a recordId.
 */
export type RecordSourceRef = {
    holder:    InstanceAddress;
    recordId?: string;
    sourceId:  string;
}

/**
 * Sender comes from the authenticated connection. Recipients and membership version are
 * fixed on commit.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type Message = {
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    commandId:      string;
    commitSequence: number;
    conversationId: string;
    groupId?:       string;
    memberVersion:  number;
    mentions?:      RoleAddress[];
    messageId:      string;
    /**
     * An empty list records a message for the world owner with no per-role delivery.
     */
    recipients: RoleAddress[];
    /**
     * This letter’s original record once collected.
     */
    recordId?:   string;
    relationId?: string;
    scope:       ScopeKind;
    scopeId?:    string;
    sender:      MessageAuthor;
    workspace?:  WorkspaceRef;
    worldId:     string;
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

export type RoundReply = {
    body:           string;
    commitSequence: number;
    conversationId: string;
    round:          RoundRef;
    sourceId:       string;
}

/**
 * Original RawDesk round attempt. The role address names the holding world. The execution
 * endpoint is bound independently.
 */
export type RoundRef = {
    attemptId:           string;
    occupancyGeneration: number;
    role:                RoleClass;
    roundId:             string;
    sessionId:           string;
}

export type RoleClass = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

export type SpeechDraft = {
    roundId:  string;
    sequence: number;
    text:     string;
}

export type ConversationUpdate = {
    blindReplies?:  BlindReplyView[];
    commitSequence: number;
    deliveries:     RecipientReceipt[];
    /**
     * Remove the previously displayed draft, including when resuming a subscription.
     */
    draftCleared?: boolean;
    itemIds?:      string[];
    messages:      Message[];
    replies?:      RoundReply[];
    roundChanges?: RoundChange[];
    speechDraft?:  SpeechDraft;
    timing?:       Timing;
}

export type RoundChange = {
    attemptId:      string;
    commitSequence: number;
    roundId:        string;
    state:          State;
}

export type State = "starting" | "inRound" | "waitingOwner" | "waitingCondition" | "idle" | "released" | "paused" | "terminated" | "needsReconciliation";

export type Timing = {
    commitSequence?: number;
    committedAtMs?:  number;
    firstDeltaAtMs?: number;
}

export type FactPosition = {
    commitSequence: number;
    ordinal:        number;
}

export type CommitEndPosition = {
    atCommitEnd:    boolean;
    commitSequence: number;
}

export type QueryActivityParams = {
    cursor?: string;
    roleId?: string;
}

export type SubscribeActivityParams = {
    after:   ExclusivePosition;
    roleId?: string;
}

export type ExclusivePosition = {
    commitSequence: number;
    ordinal?:       number;
    atCommitEnd?:   boolean;
}

export type ActivitySnapshot = {
    committedThrough?: number;
    events:            ActivityEvent[];
    originalsThrough?: number;
    position:          SnapshotPosition;
    resumeAfter?:      ExclusivePosition;
}

export type ActivityEvent = {
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    commandId:      string;
    commitSequence: number;
    data:           { [key: string]: unknown };
    eventId:        string;
    kind:           string;
    ordinal?:       number;
    recordId?:      string;
    target:         TargetAddress;
}

export type ActivityUpdate = {
    caughtUp: boolean;
    events:   ActivityEvent[];
    from:     ExclusivePosition;
    through:  ExclusivePosition;
}

export type RuntimeStatusParams = {
}

export type RuntimeStatus = {
    buildId:        string;
    engineLaunchId: string;
    instance:       InstanceAddress;
    worlds:         WorldRuntimeStatus[];
}

export type WorldRuntimeStatus = {
    commitSequence: number;
    world:          WorldAddress;
}

export type OrganizationCreateTarget = WorldAddress | InstanceAddress;

export type OrganizationCreateParams = CreateOrganizationParams | import("../organization/types.js").CreateMemberParams;

export type OrganizationCreateResult = CreatedOrganization | import("../organization/types.js").CreatedMember;
