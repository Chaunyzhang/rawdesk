// Generated from packages/contracts/schema/base.json by scripts/gen-contracts.mjs. Do not edit.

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
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type ScopeOwnership = {
    scope:    ScopeKind;
    worldId:  string;
    scopeId?: string;
    [property: string]: unknown;
}

export type ScopeKind = "world" | "node";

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
    hint?:     string;
    status:    FailedReceiptStatus;
}

export type CommandError = {
    code:          ErrorCode;
    correlationId: string;
    location:      string;
    retry:         Retry;
}

/**
 * Error codes returned in FailedReceipt. 【待产品定】CONSTRAINT_REJECTED：所属组织的约束插件拒绝了当前操作，携带插件 ID
 * 与原因；CONSTRAINT_UNAVAILABLE：所属组织的约束插件不可用或检查出错，操作未执行。
 */
export type ErrorCode = "HOST_OFFLINE" | "ACCOUNT_LOGIN_REQUIRED" | "PROTOCOL_UNSUPPORTED" | "WRITE_CONFLICT" | "EFFECT_UNKNOWN" | "INSTANCE_MISMATCH" | "INVALID_ARGUMENT" | "ACCESS_DENIED" | "EXTERNAL_UNAVAILABLE" | "NOT_FOUND" | "PEER_IDENTITY_MISMATCH" | "CONSTRAINT_REJECTED" | "CONSTRAINT_UNAVAILABLE" | "CONFIG_CORRUPT";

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
    hint?:           string;
}

export type ReceiptStatus = "received" | "applied" | "failed" | "needsReconciliation";

export type CreateOrganizationParams = {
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
    worldId?: string;
}

export type OrganizationSnapshot = {
    worlds: CreatedOrganization[];
}

export type CreatedOrganization = {
    roles:      RoleSummary[];
    structure?: OrganizationStructure;
    version:    number;
    workspace?: WorkspaceRef;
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
     * runs it. A server with a credential that the owner has not saved as it stands, a
     * credential not granted or not readable, or a command not found on that computer, is left
     * out. occupancy.status shows what the session actually has. Left out or empty selects none.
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
 * Stable object inside the addressed world.
 */
export type OrganizationSubject = {
    id:   string;
    kind: SubjectKind;
}

export type SubjectKind = "world" | "org" | "node" | "role";

/**
 * Stored object values. A supplied roots or relations collection replaces the collection
 * for this object.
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
    orgId?:          string;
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

export type WorldAddress = {
    deviceId:   string;
    instanceId: string;
    worldId:    string;
}

export type SendMessageParams = {
    /**
     * Ask one local role for a reply.
     */
    ask?: boolean;
    /**
     * Owner uploads from artifacts.upload. Only the owner may attach; sending binds each one to
     * this message's scope.
     */
    attachments?:   MessageAttachment[];
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    conversationId: string;
    groupId?:       string;
    mentions?:      RoleAddress[];
    messageId:      string;
    /**
     * Recipient roles. In local mail, an empty list is rejected from roles and accepted only
     * from the owner, recording the owner's message in this conversation with no role delivery
     * or wakeup.
     */
    recipients:  RoleAddress[];
    relationId?: string;
    scope?:      ScopeKind;
    scopeId?:    string;
    workspace?:  WorkspaceRef;
    worldId?:    string;
}

/**
 * A file the owner attached to a message. Read it with artifacts.read under the message's
 * visibility; byteLength and asset.version.digest cover the whole file.
 */
export type MessageAttachment = {
    asset:      AttachmentAsset;
    byteLength: number;
    mediaType:  string;
    name:       string;
}

/**
 * The same shape as work.json ScopedArtifactRef: one immutable version on its holder,
 * opened under the current authorization for scope.
 */
export type AttachmentAsset = {
    scope:   ExecutionScope;
    version: AttachmentVersion;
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

/**
 * The same shape as work.json ArtifactVersionRef. digest is SHA-256 of the whole file.
 */
export type AttachmentVersion = {
    artifactId: string;
    digest:     string;
    holder:     InstanceAddress;
    version:    number;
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
    readMode?:      ReadMode;
    readRound?:     RoundRef;
    recipient:      RoleAddress;
    status:         RecipientReceiptStatus;
}

export type ReadMode = "start" | "insert";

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
    after:           ExclusivePosition;
    conversationId?: string;
    /**
     * With includeRoundActivity, accept speechAppend after an identified full draft. Reconnect
     * for a new full draft on any base mismatch. Omit for full snapshots only.
     */
    draftDeltas?: boolean;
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

export type ExclusivePosition = {
    commitSequence: number;
    ordinal?:       number;
    atCommitEnd?:   boolean;
}

export type ConversationMessageEntry = {
    createdPosition:   FactPosition;
    deliveries?:       ConversationDelivery[];
    key:               ConversationMessageKey;
    kind:              ConversationMessageEntryKind;
    mailState:         ConversationMailState;
    position:          FactPosition;
    publishedPosition: FactPosition;
    value:             Message;
}

export type FactPosition = {
    commitSequence: number;
    ordinal:        number;
}

export type ConversationDelivery = {
    commitSequence: number;
    memberVersion:  number;
    messageId:      string;
    position:       FactPosition;
    recipient:      RoleAddress;
    status:         RecipientReceiptStatus;
}

export type ConversationMessageKey = {
    messageId: string;
    world:     WorldAddress;
}

export type ConversationMessageEntryKind = "message";

export type ConversationMailState = "inFlight" | "processed";

/**
 * Sender comes from the authenticated connection. Recipients and membership version are
 * fixed on commit.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type Message = {
    askStatus?:     AskStatus;
    attachments?:   MessageAttachment[];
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
    recordId?:         string;
    relationId?:       string;
    replyToMessageId?: string;
    round?:            RoundRef;
    scope:             ScopeKind;
    scopeId?:          string;
    sender:            MessageAuthor;
    threadId?:         string;
    workspace?:        WorkspaceRef;
    worldId:           string;
}

export type AskStatus = "pending" | "answered" | "closed";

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

export type ConversationRoundReplyEntry = {
    createdPosition:   FactPosition;
    key:               ConversationRoundReplyKey;
    kind:              ConversationRoundReplyEntryKind;
    position:          FactPosition;
    publishedPosition: FactPosition;
    value:             RoundReply;
}

export type ConversationRoundReplyKey = {
    attemptId: string;
    sourceId:  string;
    world:     WorldAddress;
}

export type ConversationRoundReplyEntryKind = "roundReply";

export type RoundReply = {
    body:           string;
    commitSequence: number;
    conversationId: string;
    round:          RoundRef;
    sourceId:       string;
}

export type ConversationBlindReplyEntry = {
    createdPosition:   FactPosition;
    deliveries?:       ConversationDelivery[];
    key:               ConversationBlindReplyKey;
    kind:              ConversationBlindReplyEntryKind;
    mailState?:        ConversationMailState;
    position:          FactPosition;
    publishedPosition: FactPosition;
    value:             BlindReplyView;
}

export type ConversationBlindReplyKey = {
    conversationId: string;
    replyId:        string;
    world:          WorldAddress;
}

export type ConversationBlindReplyEntryKind = "blindReply";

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

export type ConversationOwnerItemEntry = {
    createdPosition:   FactPosition;
    key:               ConversationOwnerItemKey;
    kind:              ConversationOwnerItemEntryKind;
    position:          FactPosition;
    publishedPosition: FactPosition;
    value:             ConversationOwnerItem;
}

export type ConversationOwnerItemKey = {
    itemId: string;
    world:  WorldAddress;
}

export type ConversationOwnerItemEntryKind = "ownerItem";

/**
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type ConversationOwnerItem = {
    body:              string;
    conversationId:    string;
    createdAtMs?:      number;
    itemId:            string;
    kind:              string;
    materials?:        ConversationMaterialRequest[];
    options?:          string[];
    origin?:           ConversationMailboxRef;
    questionState?:    QuestionState;
    receipt?:          ReceiptRef;
    recipient?:        MessageAuthor;
    recordId?:         string;
    releasedSequence?: number;
    resolution?:       Resolution;
    responses?:        ConversationItemResponse[];
    round?:            RoundRef;
    scope:             ScopeKind;
    scopeId?:          string;
    sourceId:          string;
    sourceRole:        RoleAddress;
    status:            ConversationOwnerItemStatus;
    updatedAtMs?:      number;
    version?:          number;
    visibility:        Visibility;
    withdrawalReason?: string;
    worldId:           string;
}

export type ConversationMaterialRequest = {
    content: string;
    reason:  string;
}

export type ConversationMailboxRef = {
    conversationId: string;
    messageId:      string;
    role:           RoleAddress;
}

export type QuestionState = "held" | "pending" | "answered" | "withdrawn" | "skipped" | "stopped";

export type Resolution = "answered" | "withdrawn";

export type ConversationItemResponse = {
    author:    MessageAuthor;
    body?:     string;
    causeId:   string;
    causeKind: MessageCauseKind;
    invitee?:  RoleAddress;
    kind:      ConversationItemResponseKind;
    mail:      ConversationMailboxRef;
    option?:   string;
    receipt:   ReceiptRef;
    recordId?: string;
}

export type ConversationItemResponseKind = "forward" | "opinion" | "answer" | "decision" | "withdraw";

export type ConversationOwnerItemStatus = "open" | "resolved";

export type Visibility = "node" | "world" | "owner";

export type ConversationSnapshot = {
    collectionThrough?: number;
    entries:            ConversationEntry[];
    position:           SnapshotPosition;
    resumeAfter:        ExclusivePosition;
    roundChanges?:      RoundChange[];
    speechDraft?:       SpeechDraft;
}

export type ConversationEntry = {
    createdPosition:   FactPosition;
    deliveries?:       ConversationDelivery[];
    key:               ConversationKey;
    kind:              ConversationEntryKind;
    mailState?:        ConversationMailState;
    position:          FactPosition;
    publishedPosition: FactPosition;
    value:             ValueClass;
}

export type ConversationKey = {
    messageId?:      string;
    world:           WorldAddress;
    attemptId?:      string;
    sourceId?:       string;
    conversationId?: string;
    replyId?:        string;
    itemId?:         string;
}

export type ConversationEntryKind = "message" | "roundReply" | "blindReply" | "ownerItem";

/**
 * Sender comes from the authenticated connection. Recipients and membership version are
 * fixed on commit.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 *
 * Before reveal, the private reply is readable by its author, the designated collector, and
 * the owner authenticated over a trusted connection. Never an ordinary Message or activity
 * event.
 */
export type ValueClass = {
    askStatus?:      AskStatus;
    attachments?:    MessageAttachment[];
    body:            string;
    causeId?:        string;
    causeKind?:      MessageCauseKind;
    commandId?:      string;
    commitSequence?: number;
    conversationId:  string;
    groupId?:        string;
    memberVersion?:  number;
    mentions?:       RoleAddress[];
    messageId?:      string;
    /**
     * An empty list records a message for the world owner with no per-role delivery.
     */
    recipients?: RoleAddress[];
    /**
     * This letter’s original record once collected.
     */
    recordId?:         string;
    relationId?:       string;
    replyToMessageId?: string;
    round?:            RoundRef;
    scope?:            ScopeKind;
    scopeId?:          string;
    sender?:           MessageAuthor;
    threadId?:         string;
    workspace?:        WorkspaceRef;
    worldId?:          string;
    sourceId?:         string;
    author?:           MessageAuthor;
    collector?:        MessageAuthor;
    receipt?:          ReceiptRef;
    replyId?:          string;
    sourceRefs?:       RecordSourceRef[];
    createdAtMs?:      number;
    itemId?:           string;
    kind?:             string;
    materials?:        ConversationMaterialRequest[];
    options?:          string[];
    origin?:           ConversationMailboxRef;
    questionState?:    QuestionState;
    recipient?:        MessageAuthor;
    releasedSequence?: number;
    resolution?:       Resolution;
    responses?:        ConversationItemResponse[];
    sourceRole?:       RoleAddress;
    status?:           ConversationOwnerItemStatus;
    updatedAtMs?:      number;
    version?:          number;
    visibility?:       Visibility;
    withdrawalReason?: string;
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

export type RoundChange = {
    attemptId: string;
    position:  FactPosition;
    roundId:   string;
    state:     State;
}

export type State = "starting" | "inRound" | "waitingOwner" | "waitingCondition" | "idle" | "released" | "paused" | "terminated" | "needsReconciliation";

export type SpeechDraft = {
    attemptId?: string;
    roundId:    string;
    segmentId?: string;
    sequence:   number;
    text:       string;
}

export type ConversationUpdate = {
    caughtUp:           boolean;
    collectionThrough?: number;
    /**
     * Remove the previously displayed draft, including when resuming a subscription.
     */
    draftCleared?: boolean;
    entries:       ConversationEntry[];
    from:          ExclusivePosition;
    roundChanges?: RoundChange[];
    speechAppend?: SpeechAppend;
    speechDraft?:  SpeechDraft;
    through:       ExclusivePosition;
    timing?:       Timing;
}

export type SpeechAppend = {
    attemptId:    string;
    baseSequence: number;
    /**
     * Length in UTF-16 code units of the previously delivered draft.
     */
    offsetUtf16: number;
    roundId:     string;
    segmentId:   string;
    sequence:    number;
    /**
     * Only text appended after baseSequence for this round, attempt and segment.
     */
    text: string;
}

export type Timing = {
    commitSequence?: number;
    committedAtMs?:  number;
    firstDeltaAtMs?: number;
}

export type CommitEndPosition = {
    atCommitEnd:    boolean;
    commitSequence: number;
}

export type QueryActivityParams = {
    cursor?: string;
    /**
     * Exclude events matching these kinds (pass [] on MCP to include high-frequency budget and
     * delivery details).
     */
    excludeKinds?: string[];
    /**
     * Include activity.roleSnapshot entries on the first page (MCP defaults to false unless
     * kinds includes activity.roleSnapshot). When multiple role snapshots are truncated by
     * maxBytes or limit (complete=false without nextCursor), query a single role via roleId or
     * call occupancy.status.
     */
    includeRoleSnapshots?: boolean;
    /**
     * Include only events matching these kinds.
     */
    kinds?: [string, ...string[]];
    /**
     * Maximum timeline entries per page (MCP defaults to 20).
     */
    limit?: number;
    /**
     * Maximum response JSON size in bytes before entry-boundary truncation (MCP defaults to
     * 16000).
     */
    maxBytes?: number;
    roleId?:   string;
}

export type SubscribeActivityParams = {
    after:   ExclusivePosition;
    roleId?: string;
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
    /**
     * Shape version of data for this kind. Absent on rows written before versions and read as 1.
     */
    eventVersion?: number;
    kind:          string;
    ordinal?:      number;
    recordId?:     string;
    target:        TargetAddress;
    times?:        EventTimes;
}

/**
 * The three times an observed fact has. A time nobody measured is unknown and is never
 * filled from another clock.
 */
export type EventTimes = {
    committedAtMs:    KnownTime;
    hostReceivedAtMs: KnownTime;
    vendorAtMs:       KnownTime;
}

export type KnownTime = KnownTimeEnum | number;

export type KnownTimeEnum = "unknown";

export type ActivityUpdate = {
    caughtUp: boolean;
    events:   ActivityEvent[];
    from:     ExclusivePosition;
    through:  ExclusivePosition;
}

export type SubscribeWorldParams = {
}

export type WorldChange = {
    afterSequence:  number;
    areas:          string[];
    commitSequence: number;
    engineLaunchId: string;
    roleIds?:       string[];
    worldId:        string;
}

export type RuntimeStatusParams = {
    worldId?: string;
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
