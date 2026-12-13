// Generated from packages/contracts/schema/collaboration.json by scripts/gen-contracts.mjs. Do not edit.

type SourceCursor = unknown;

/**
 * Submit on the sender's world. destination is the holder of the addressed conversation,
 * including when there are no named recipients. The scoped immutable references travel
 * independently of the letter.
 */
export type PeerSendParams = {
    attachments?: ScopedArtifactRef[];
    destination:  WorldAddress;
    message:      SendMessageParams;
}

/**
 * Open this immutable version on its holding device under the current authorization for
 * scope.
 */
export type ScopedArtifactRef = {
    scope:   ExecutionScope;
    version: ArtifactVersionRef;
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
 * One immutable version. digest is SHA-256 of the artifact bytes.
 */
export type ArtifactVersionRef = {
    artifactId: string;
    digest:     string;
    holder:     InstanceAddress;
    version:    number;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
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

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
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
 * Providing a collector opens a blind discussion. Membership changes preserve the original
 * collector of each earlier reply.
 */
export type OpenConversationParams = {
    collector?:     MessageAuthor;
    conversationId: string;
    members:        MessageAuthor[];
}

/**
 * The owner, role or system that sent the message. For a role, subjectId is its stable
 * roleId.
 */
export type MessageAuthor = {
    deviceId:   string;
    instanceId: string;
    kind:       CollectorKind;
    subjectId:  string;
    worldId:    string;
}

export type CollectorKind = "owner" | "role" | "system";

/**
 * Replace the named membership at expectedVersion. Existing letters retain their original
 * version.
 */
export type SetMembersParams = {
    conversationId: string;
    members:        MessageAuthor[];
}

/**
 * Absence of kind denotes legacy expanding membership. Blind groups name the collector;
 * only positive historical evidence yields a snapshot.
 */
export type MembershipSnapshot = {
    collector?:     MessageAuthor;
    conversationId: string;
    kind?:          MembershipSnapshotKind;
    members:        MessageAuthor[];
    memberVersion:  number;
}

export type MembershipSnapshotKind = "group" | "blind";

export type ListConversationsParams = {
    cursor?: string;
}

export type ConversationMembersParams = {
    conversationId: string;
}

export type ConversationList = {
    items:    ConversationSummary[];
    position: SnapshotPosition;
}

export type ConversationSummary = {
    collector?:     MessageAuthor;
    conversationId: string;
    /**
     * Absent if the creation time was not recorded.
     */
    createdAtMs?: number;
    kind:         MembershipSnapshotKind;
    /**
     * Null if there are no visible messages. Absent if the latest visible message has no
     * recorded time.
     */
    lastMessageAtMs?: number | null;
    members:          MessageAuthor[];
    memberVersion:    number;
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
 * Post to the frozen group membership. Only mentions request a wake.
 */
export type GroupPostParams = {
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    conversationId: string;
    groupId?:       string;
    kind:           GroupPostParamsKind;
    mentions?:      RoleAddress[];
    messageId:      string;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?:   string;
    relationId?: string;
}

export type GroupPostParamsKind = "post";

/**
 * File the private blind reply into isolated memory storage with restricted source
 * visibility. Resolve author and collector on the writer.
 */
export type BlindReplyParams = {
    body:           string;
    conversationId: string;
    kind:           BlindReplyParamsKind;
    replyId:        string;
    sourceRefs?:    RecordSourceRef[];
}

export type BlindReplyParamsKind = "blindReply";

/**
 * Use holder and sourceId before the original collector has assigned a recordId.
 */
export type RecordSourceRef = {
    holder:    InstanceAddress;
    recordId?: string;
    sourceId:  string;
}

/**
 * The designated collector publishes to the selected recipients in this snapshot. Each
 * recipient gets one delivery even on overlapping reveals.
 */
export type RevealParams = {
    conversationId: string;
    kind:           RevealParamsKind;
    memberVersion:  number;
    messageId:      string;
    recipients:     [RoleAddress, ...RoleAddress[]];
    replyId:        string;
}

export type RevealParamsKind = "reveal";

/**
 * The public replay record contains only non-sensitive identifiers.
 */
export type BlindReplyReceipt = {
    conversationId: string;
    receipt:        ReceiptRef;
    replyId:        string;
}

/**
 * The original command receipt on this world writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

export type RevealReceipt = {
    conversationId: string;
    deliveries:     RevealDelivery[];
    replyId:        string;
}

export type RevealDelivery = {
    conversationId: string;
    mail:           MailboxRef;
    memberVersion:  number;
    receipt:        ReceiptRef;
    replyId:        string;
}

/**
 * A message in a particular role mailbox. The stable role stays the addressee after its
 * occupant or session changes.
 */
export type MailboxRef = {
    conversationId: string;
    messageId:      string;
    role:           RoleAddress;
}

export type TransferParams = {
    actionId:     string;
    assignmentId: string;
    reason:       string;
    /**
     * Expected assignments.state row version. Until that row exists, compare the original
     * assignments.assignment row version.
     */
    stateVersion: number;
    toRole:       RoleAddress;
}

export type WithdrawAssignmentParams = {
    actionId:     string;
    assignmentId: string;
    reason:       string;
    /**
     * Expected assignments.state row version. Until that row exists, compare the original
     * assignments.assignment row version.
     */
    stateVersion: number;
}

/**
 * Use VersionedDeliveryParams only when an assignments.state row exists. stateVersion
 * identifies that row's version. Use DeliverParams without stateVersion for an assignment
 * without a state row. When assignments.state exists, deliveries from another role or after
 * withdrawal fail with WRITE_CONFLICT at assignment.assignee. claimVersion, if supplied,
 * identifies the first claim.
 */
export type VersionedDeliveryParams = {
    artifacts:         ArtifactVersionRef[];
    assignmentId:      string;
    attachments?:      ScopedArtifactRef[];
    body:              string;
    claimVersion?:     number;
    messageId:         string;
    replyToMessageId?: string;
    reported?:         ReportedWork;
    stateVersion:      number;
}

/**
 * References supplied by the delivery author. Holder-verified artifact versions are
 * returned in artifacts.
 */
export type ReportedWork = {
    commit?:      string;
    pullRequest?: PullRequestRef;
    tests?:       TestResult[];
}

/**
 * Canonical remote repository identity and the PR number within it.
 */
export type PullRequestRef = {
    number:     number;
    repository: string;
}

export type TestResult = {
    command: string;
    result:  string;
}

/**
 * The role writes its report in body and may offer its own reply options. Address an owner
 * decision or an ordinary question to a selected role.
 */
export type AskParams = {
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    conversationId: string;
    itemId:         string;
    messageId:      string;
    options?:       string[];
    recipient:      MessageAuthor;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?:    string;
    requestKind?: RequestKind;
}

export type RequestKind = "question" | "decision";

/**
 * List each requested material with its reason.
 */
export type RequestMaterialParams = {
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    conversationId: string;
    itemId:         string;
    materials:      [MaterialRequest, ...MaterialRequest[]];
    messageId:      string;
    options?:       string[];
    recipient:      MessageAuthor;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?: string;
}

export type MaterialRequest = {
    content: string;
    reason:  string;
}

export type ForwardItemParams = {
    body?:     string;
    causeId:   string;
    causeKind: MessageCauseKind;
    invitee:   RoleAddress;
    itemId:    string;
    kind:      ForwardItemParamsKind;
    messageId: string;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?: string;
}

export type ForwardItemParamsKind = "forward";

export type OpinionParams = {
    body:      string;
    causeId:   string;
    causeKind: MessageCauseKind;
    itemId:    string;
    kind:      OpinionParamsKind;
    messageId: string;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?: string;
}

export type OpinionParamsKind = "opinion";

export type AnswerItemParams = {
    body?:     string;
    causeId:   string;
    causeKind: MessageCauseKind;
    itemId:    string;
    kind:      AnswerItemParamsKind;
    messageId: string;
    option?:   string;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?: string;
}

export type AnswerItemParamsKind = "answer";

export type DecideItemParams = {
    body?:     string;
    causeId:   string;
    causeKind: MessageCauseKind;
    itemId:    string;
    kind:      DecideItemParamsKind;
    messageId: string;
    option?:   string;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?: string;
}

export type DecideItemParamsKind = "decision";

export type SkipItemParams = {
    causeId:   string;
    causeKind: CauseKind;
    itemId:    string;
    kind:      SkipItemParamsKind;
}

export type CauseKind = "message";

export type SkipItemParamsKind = "skip";

export type WithdrawItemParams = {
    causeId:   string;
    causeKind: MessageCauseKind;
    itemId:    string;
    messageId: string;
    reason?:   string;
    /**
     * Original record referred to by causeId, when already collected.
     */
    recordId?: string;
}

export type WaitParams = {
    condition:       WaitCondition;
    conversationId?: string;
    scope:           ExecutionScope;
    waitId:          string;
}

/**
 * A deadline is an absolute UTC time in milliseconds. A quorum counts matching distinct
 * replies from the named sources. Delivery and acceptance refer to the latest current
 * delivery of one visible assignment.
 */
export type WaitCondition = {
    /**
     * Match only a delivery or acceptance committed strictly later. For rework use the return
     * receipt's commitSequence.
     */
    afterCommitSequence?: number;
    assignmentId?:        string;
    atMs?:                number;
    conditions?:          [WaitCondition, ...WaitCondition[]];
    count?:               number;
    dedupeKey?:           string;
    /**
     * For acceptance, require this exact delivery.
     */
    deliveryId?: string;
    kind:        WaitConditionKind;
    sources?:    [string, ...string[]];
}

export type WaitConditionKind = "allOf" | "anyOf" | "quorum" | "deadline" | "delivery" | "acceptance";

/**
 * One JSON object on stdout. Neighboring pages may overlap. The event ID is stable within
 * its source.
 */
export type SourcePage = {
    events:     SourceEvent[];
    nextCursor: unknown;
}

export type SourceEvent = {
    eventId: string;
    /**
     * UTC Unix milliseconds supplied by the source.
     */
    occurredAt: number;
    payload:    unknown;
}

export type UpdateScheduleParams = {
    active: boolean;
    kind:   UpdateScheduleParamsKind;
    rule:   ScheduleRule;
}

export type UpdateScheduleParamsKind = "schedule";

/**
 * localTime is the first local date/time in the named IANA timeZone. Omit recurrence for a
 * single occurrence or supply an RFC 5545 RRULE.
 */
export type ScheduleRule = {
    gap:         Gap;
    localTime:   string;
    missed:      Missed;
    overlap:     Overlap;
    prompt:      string;
    recurrence?: string;
    ruleId:      string;
    scope:       ExecutionScope;
    timeZone:    string;
}

export type Gap = "skip" | "nextValid";

export type Missed = "catchUp" | "coalesce" | "skip";

export type Overlap = "earlier" | "later" | "both";

export type UpdateSourceParams = {
    active: boolean;
    kind:   UpdateSourceParamsKind;
    source: SourceDefinition;
}

export type UpdateSourceParamsKind = "source";

/**
 * The target role owns this local command in the named scope and workspace. Only grants
 * valid for that scope can be requested. Credentials are references.
 */
export type SourceDefinition = {
    argv:           string[];
    credentialRefs: string[];
    executable:     string;
    scope:          ExecutionScope;
    sourceId:       string;
    workspace:      WorkspaceRef;
}

export type UpdateLoopParams = {
    kind: UpdateLoopParamsKind;
    loop: LoopRule;
}

export type UpdateLoopParamsKind = "loop";

export type LoopRule = {
    active:  boolean;
    loopId:  string;
    prompt?: string;
    scope:   ExecutionScope;
}

export type RemoveWakeParams = {
    loopId?:   string;
    ruleId?:   string;
    sourceId?: string;
}

/**
 * Omit the selector to read all wakeups for the addressed role.
 */
export type WakeStatusParams = {
    loopId?:       string;
    occurrenceId?: string;
    ruleId?:       string;
    sourceId?:     string;
    waitId?:       string;
}

export type WakeStatus = {
    loops:        LoopRegistration[];
    occurrences:  WakeOccurrence[];
    pauseReason?: string;
    schedules:    ScheduleRegistration[];
    sources:      SourceRegistration[];
    waits:        WaitRegistration[];
    watermark:    number;
}

export type LoopRegistration = {
    loop:    LoopRule;
    role:    RoleAddress;
    version: number;
}

/**
 * The original receipt and source identity stay with this occurrence across admission and
 * replay. scheduledAt includes its UTC offset.
 */
export type WakeOccurrence = {
    actionId:       string;
    dueAtMs:        number;
    eventId?:       string;
    inputPosition?: number;
    kind:           WakeOccurrenceKind;
    loopId?:        string;
    occurredAt:     number;
    occurrenceId:   string;
    payload?:       unknown;
    prompt?:        string;
    reason?:        string;
    receipt:        ReceiptRef;
    role:           RoleAddress;
    round?:         RoundRef;
    ruleId?:        string;
    ruleVersion?:   number;
    /**
     * Local scheduled time with an explicit UTC offset.
     */
    scheduledAt?:       string;
    scope:              ExecutionScope;
    sourceId?:          string;
    status:             WakeOccurrenceStatus;
    terminalAttemptId?: string;
    waitId?:            string;
    workspace?:         WorkspaceRef;
}

export type WakeOccurrenceKind = "wait" | "schedule" | "source" | "loop";

/**
 * Original RawDesk round attempt. The role address names the holding world. The execution
 * endpoint is bound independently.
 */
export type RoundRef = {
    attemptId:           string;
    occupancyGeneration: number;
    role:                RoleAddress;
    roundId:             string;
    sessionId:           string;
}

export type WakeOccurrenceStatus = "pending" | "dispatched";

export type ScheduleRegistration = {
    active:       boolean;
    nextDueAtMs?: number;
    role:         RoleAddress;
    rule:         ScheduleRule;
    version:      number;
}

export type SourceRegistration = {
    active:  boolean;
    cursor:  unknown;
    role:    RoleAddress;
    source:  SourceDefinition;
    version: number;
}

export type WaitRegistration = {
    condition:      WaitCondition;
    missingSources: string[];
    nextDueAtMs?:   number;
    occurrenceId?:  string;
    role:           RoleAddress;
    round:          RoundRef;
    scope:          ExecutionScope;
    seenSources:    string[];
    seenThrough:    number;
    status:         WaitRegistrationStatus;
    waitId:         string;
}

export type WaitRegistrationStatus = "pending" | "satisfied" | "expired";

/**
 * settings always carries events and mutedRoles. kinds lists the inbox item kinds that
 * belong to each event; kinds not listed never notify. The engine only records
 * NotificationIntent for question (including decision asks) and material request cards; the
 * desktop classifies all other categories using kinds. done has no inbox kinds: deliveries
 * and RAW replies are found in conversations.
 */
export type NotificationStatus = {
    /**
     * Inbox item kinds belonging to each event. The engine only records NotificationIntent for
     * question and material cards (inbox.ask and inbox.requestMaterial); the desktop classifies
     * all other categories using kinds.
     */
    kinds:    Kinds;
    settings: NotificationSettings;
    version:  number;
}

/**
 * Inbox item kinds belonging to each event. The engine only records NotificationIntent for
 * question and material cards (inbox.ask and inbox.requestMaterial); the desktop classifies
 * all other categories using kinds.
 */
export type Kinds = {
    ownerAction: string[];
    problems:    string[];
    system:      string[];
}

/**
 * enabled turns system notifications on, sound plays with them. events turns each kind of
 * event on or off; mutedRoles are role IDs of this world whose events never notify, while
 * their items still reach the inbox. A change that leaves events or mutedRoles out keeps
 * their current values. A world that has never set them notifies: enabled on, sound off,
 * ownerAction and problems on, done and system off, no muted roles.
 */
export type NotificationSettings = {
    enabled:     boolean;
    events?:     NotificationEvents;
    mutedRoles?: string[];
    sound:       boolean;
}

/**
 * ownerAction: the owner has to act (approval, material, question, decision, form,
 * permission). done: a delivery handed to the owner or a reply of RAW. problems: an Agent
 * error, a login or quota that ran out, a budget at its line, a role without an Agent.
 * system: RawDesk itself, such as a failed update.
 */
export type NotificationEvents = {
    done:        boolean;
    ownerAction: boolean;
    problems:    boolean;
    system:      boolean;
}

export type NotificationStatusParams = {
}

export type KeepAwakeStatusParams = {
}

/**
 * roles are working now: a round is starting or open, or an unpaused wake waits to start
 * one without backoff. nextWakeAtMs is the earliest pending wake, wait deadline, or backoff
 * retry due within the lead time. holding is true when keepAwake is on, the platform is
 * supported and roles or nextWakeAtMs are present.
 */
export type KeepAwakeStatus = {
    holding:       boolean;
    nextWakeAtMs?: number;
    roles:         RoleAddress[];
    settings:      KeepAwakeSettings;
    supported:     boolean;
    version:       number;
}

/**
 * keepAwake is off when the world has never set it.
 */
export type KeepAwakeSettings = {
    keepAwake: boolean;
}

/**
 * Emitted only for question (including decision asks) and material request cards
 * (inbox.ask, inbox.requestMaterial, and their replies); the desktop classifies other
 * categories using NotificationStatus.kinds. Deduplicate by itemId, itemVersion and target.
 * Resolve visible content only for its authenticated reader.
 */
export type NotificationIntent = {
    conversationId: string;
    itemId:         string;
    itemVersion:    number;
    sourceRole:     RoleAddress;
    target:         MessageAuthor;
}

/**
 * The role chat and the unified inbox display this same item ID. Owner-private items
 * require the trusted control connection.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type InboxItem = {
    body:           string;
    conversationId: string;
    /**
     * Unix time in milliseconds at the engine write.
     */
    createdAtMs?: number;
    itemId:       string;
    /**
     * Kinds produced by RawDesk are listed in examples. Readers preserve other nonempty values
     * for compatibility.
     */
    kind:       string;
    materials?: MaterialRequest[];
    options?:   string[];
    origin?:    MailboxRef;
    /**
     * Original tool call reference and full input for an execution.permissionPending card, so
     * the owner can inspect the complete request and jump straight to the round and tool call.
     */
    permissionRequest?: PermissionRequestRef;
    questionState?:     QuestionState;
    receipt?:           ReceiptRef;
    recipient?:         MessageAuthor;
    recordId?:          string;
    releasedSequence?:  number;
    resolution?:        Resolution;
    responses?:         ItemResponse[];
    round?:             RoundRef;
    scope:              ScopeKind;
    scopeId?:           string;
    /**
     * For organization.changed this is the activity event ID. Its data.revisions lists the
     * changed subjects, their new and previous versions and the author. Use revisions.read for
     * the full before and after states.
     */
    sourceId:   string;
    sourceRole: RoleAddress;
    status:     InboxItemStatus;
    /**
     * Unix time in milliseconds of the latest committed content or status change, when recorded.
     */
    updatedAtMs?:      number;
    version?:          number;
    visibility:        Visibility;
    withdrawalReason?: string;
    worldId:           string;
}

/**
 * Original tool call reference and full input for an execution.permissionPending card, so
 * the owner can inspect the complete request and jump straight to the round and tool call.
 *
 * Original tool call identity, full input, and vendor-offered approval options attached to
 * an execution.permissionPending card.
 */
export type PermissionRequestRef = {
    blockedPath?:     string;
    child?:           SubagentRef;
    description?:     string;
    input:            { [key: string]: unknown };
    options?:         [ApprovalOption, ...ApprovalOption[]];
    round:            RoundRef;
    supportsMessage?: boolean;
    title?:           string;
    toolCallId:       string;
    toolName:         string;
    vendorRequestId:  string;
}

/**
 * A native task ID is scoped to the vendor instance, session and its use generation. The
 * enclosing target names the original parent round. For a nested task, parentTaskId and
 * parentTaskGeneration identify its native parent in the same vendor instance and session.
 */
export type SubagentRef = {
    parentTaskGeneration?: number;
    parentTaskId?:         string;
    taskGeneration:        number;
    taskId:                string;
}

/**
 * Verbatim approval choice offered by a vendor for an approval request.
 */
export type ApprovalOption = {
    description?: string;
    kind:         OptionKind;
    label:        string;
    optionId:     string;
    payload?:     { [key: string]: unknown };
}

export type OptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always" | "cancel";

export type QuestionState = "held" | "pending" | "answered" | "withdrawn" | "skipped" | "stopped";

export type Resolution = "answered" | "withdrawn";

/**
 * Each response belongs to the original item. A forwarded opinion is distinct from the
 * authenticated owner’s final decision.
 */
export type ItemResponse = {
    author:    MessageAuthor;
    body?:     string;
    causeId:   string;
    causeKind: MessageCauseKind;
    invitee?:  RoleAddress;
    kind:      ItemResponseKind;
    mail:      MailboxRef;
    option?:   string;
    receipt:   ReceiptRef;
    recordId?: string;
}

export type ItemResponseKind = "forward" | "opinion" | "answer" | "decision" | "withdraw";

export type InboxItemStatus = "open" | "resolved";

export type Visibility = "node" | "world" | "owner";

export type TodoGraph = {
    assignmentId: string;
    edges:        TodoDependency[];
}

/**
 * An optional caller-selected status and dispatch describe the requested follow-up.
 */
export type TodoDependency = {
    dependentId:    string;
    dispatch?:      DispatchParams;
    onStatus?:      string;
    prerequisiteId: string;
}

export type DispatchParams = {
    body:           string;
    causeId?:       string;
    conversationId: string;
    groupId?:       string;
    messageId:      string;
    offeredTo?:     RoleAddress;
    relationId?:    string;
    scope?:         ScopeKind;
    scopeId?:       string;
    workspace:      WorkspaceRef;
    worldId?:       string;
}

/**
 * Committed with the verified delivery on the owning world. The original delivery carries
 * the mailbox and readable host artifacts.
 */
export type RemoteDeliveryLink = {
    assignmentId: string;
    deliveryId:   string;
    remoteSource: RemoteDeliverySource;
}

export type RemoteDeliverySource = {
    consumptionId:     string;
    origin:            RemoteRoundRef;
    originalRequestId: string;
}

/**
 * Stable across reconnects. The role identifies the owning world, execution identifies the
 * running instance, and tree and round identify this occurrence.
 */
export type RemoteRoundRef = {
    execution: InstanceAddress;
    round:     RoundRef;
    tree:      TreeRef;
}

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
}

export type ReplyItemParams = SkipItemParams | ForwardItemParams | OpinionParams | AnswerItemParams | DecideItemParams;

export type UpdateWakeParams = UpdateScheduleParams | UpdateSourceParams | UpdateLoopParams;

export type WakeRegistration = ScheduleRegistration | SourceRegistration | LoopRegistration;
