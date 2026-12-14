// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.

export type TimelineParams = {
    cursor?: string;
    /**
     * Previously retained tag for the same page cursor. Opts into unchanged or entryOrder
     * responses. First-page drafts are always read live.
     */
    ifTag?: string;
}

export type TimelineSnapshot = {
    entries: TimelineEntry[];
    /**
     * Only with ifTag. Rebuild this page in this order. A nonnegative index references that
     * exact prior page, -1 consumes the next returned entry. All other prior entries are
     * discarded.
     */
    entryOrder?:  number[];
    historyTag?:  string;
    position:     SnapshotPosition;
    speechDraft?: SpeechDraft;
    /**
     * Reuse prior history and pagination. Empty entries carry no replacement. Apply the speech
     * draft independently.
     */
    unchanged?: boolean;
}

/**
 * An inserted letter is placed at its confirmed input commit. value.commitSequence remains
 * the original send commit.
 */
export type TimelineEntry = {
    commitSequence:    number;
    kind:              TimelineEntryKind;
    latestProgress?:   ToolProgressReading[];
    round?:            RoundRef;
    state?:            State;
    terminalSourceId?: string;
    value?:            ValueClass;
    deliveryState?:    DeliveryState;
    readMode?:         ReadMode;
    readRound?:        RoundRef;
    reason?:           string;
    reasonCode?:       RoleNotReadyReason;
    retryAtMs?:        number;
    status?:           TimelineEntryStatus;
    action?:           Action;
}

export type Action = "send" | "ask" | "dispatch" | "deliver" | "rework";

export type DeliveryState = "queued" | "dispatching" | "vendorAccepted" | "consumed" | "nextRound" | "needsReconciliation";

export type TimelineEntryKind = "round" | "speech" | "activity" | "message" | "action" | "card" | "blindReply";

/**
 * Latest transient progress for this tool or task. sourceSequence is the CLI output
 * sequence.
 */
export type ToolProgressReading = {
    body:           string;
    sourceSequence: number;
    taskId?:        string;
    toolCallId?:    string;
}

export type ReadMode = "start" | "insert";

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

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

export type RoleNotReadyReason = "notConnected" | "agentUnavailable" | "loginRequired" | "quotaExhausted" | "rateLimited" | "workspaceUnavailable" | "startFailed";

export type State = "starting" | "inRound" | "waitingOwner" | "waitingCondition" | "idle" | "released" | "paused" | "terminated" | "needsReconciliation";

export type TimelineEntryStatus = "pending" | "received" | "consumed";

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
    activity?:       ActivityDetail;
    body:            string;
    commitSequence?: number;
    conversationId?: string;
    holder?:         InstanceAddress;
    messageId?:      string;
    /**
     * An empty list records a message for the world owner with no per-role delivery.
     */
    recipients?: RoleAddress[];
    /**
     * This letter’s original record once collected.
     */
    recordId?:         string;
    relatedSourceIds?: string[];
    round?:            RoundRef;
    sourceId?:         string;
    askStatus?:        AskStatus;
    attachments?:      MessageAttachment[];
    causeId?:          string;
    causeKind?:        MessageCauseKind;
    commandId?:        string;
    groupId?:          string;
    memberVersion?:    number;
    mentions?:         RoleAddress[];
    relationId?:       string;
    replyToMessageId?: string;
    scope?:            ScopeKind;
    scopeId?:          string;
    sender?:           MessageAuthor;
    threadId?:         string;
    workspace?:        WorkspaceRef;
    worldId?:          string;
    createdAtMs?:      number;
    itemId?:           string;
    kind?:             string;
    materials?:        ConversationMaterialRequest[];
    options?:          string[];
    origin?:           ConversationMailboxRef;
    questionState?:    QuestionState;
    receipt?:          ReceiptRef;
    recipient?:        MessageAuthor;
    releasedSequence?: number;
    resolution?:       Resolution;
    responses?:        ConversationItemResponse[];
    sourceRole?:       RoleAddress;
    status?:           ValueStatus;
    updatedAtMs?:      number;
    version?:          number;
    visibility?:       Visibility;
    withdrawalReason?: string;
    author?:           MessageAuthor;
    collector?:        MessageAuthor;
    replyId?:          string;
    sourceRefs?:       RecordSourceRef[];
}

/**
 * Classification and correlations from this fact. Files name observed changes; vendorResult
 * preserves the optional structured tool result as JSON. A thinking fact carries the
 * reasoning text the vendor showed as its body, empty when the vendor withheld it.
 */
export type ActivityDetail = {
    /**
     * For thinking: how long the vendor spent on this block, measured by the driver from the
     * block's first and last streamed events. Absent when the driver did not see the block
     * stream.
     */
    durationMs?:       number;
    files?:            string[];
    isError?:          boolean;
    kind:              ActivityKind;
    parentToolCallId?: string;
    /**
     * action identifies a speech segment; reply is a whole-turn fallback or historical summary;
     * message identifies an outgoing letter.
     */
    speechSource?: SpeechSource;
    taskId?:       string;
    toolCallId?:   string;
    toolName?:     string;
    vendorResult?: string;
}

export type ActivityKind = "speech" | "thinking" | "toolCall" | "command" | "toolResult" | "fileChange" | "subagent" | "backgroundTask" | "approval" | "intervention" | "interrupt" | "message" | "terminal" | "vendorEvent";

/**
 * action identifies a speech segment; reply is a whole-turn fallback or historical summary;
 * message identifies an outgoing letter.
 */
export type SpeechSource = "action" | "reply" | "message";

export type AskStatus = "pending" | "answered" | "closed";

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

export type ScopeKind = "world" | "node";

/**
 * The same shape as work.json ArtifactVersionRef. digest is SHA-256 of the whole file.
 */
export type AttachmentVersion = {
    artifactId: string;
    digest:     string;
    holder:     InstanceAddress;
    version:    number;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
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

/**
 * Meaning of causeId: a replied-to message, a related assignment, the original source being
 * corrected, or an action referenced by approval mail.
 */
export type MessageCauseKind = "message" | "assignment" | "correction" | "action";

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

/**
 * The original command receipt on this world writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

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

/**
 * Use holder and sourceId before the original collector has assigned a recordId.
 */
export type RecordSourceRef = {
    holder:    InstanceAddress;
    recordId?: string;
    sourceId:  string;
}

export type ValueStatus = "open" | "resolved";

export type Visibility = "node" | "world" | "owner";

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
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

export type SpeechDraft = {
    attemptId?: string;
    roundId:    string;
    segmentId?: string;
    sequence:   number;
    text:       string;
}

export type TimelineRound = {
    commitSequence:    number;
    kind:              TimelineRoundKind;
    latestProgress?:   ToolProgressReading[];
    round:             RoundRef;
    state:             State;
    terminalSourceId?: string;
}

export type TimelineRoundKind = "round";

export type TimelineActivity = {
    commitSequence: number;
    kind:           TimelineActivityKind;
    value:          RoundActivityItem;
}

export type TimelineActivityKind = "speech" | "activity";

export type RoundActivityItem = {
    activity:          ActivityDetail;
    body:              string;
    commitSequence:    number;
    conversationId?:   string;
    holder:            InstanceAddress;
    messageId?:        string;
    recipients?:       RoleAddress[];
    recordId:          string;
    relatedSourceIds?: string[];
    round:             RoundRef;
    sourceId:          string;
}

/**
 * An inserted letter is placed at its confirmed input commit. value.commitSequence remains
 * the original send commit.
 */
export type TimelineMessage = {
    commitSequence: number;
    deliveryState?: DeliveryState;
    kind:           TimelineMessageKind;
    readMode?:      ReadMode;
    readRound?:     RoundRef;
    reason?:        string;
    reasonCode?:    RoleNotReadyReason;
    retryAtMs?:     number;
    status?:        TimelineEntryStatus;
    value:          Message;
}

export type TimelineMessageKind = "message";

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

export type TimelineAction = {
    action:         Action;
    commitSequence: number;
    kind:           TimelineActionKind;
    reason?:        string;
    reasonCode?:    RoleNotReadyReason;
    retryAtMs?:     number;
    value:          Message;
}

export type TimelineActionKind = "action";

export type TimelineCard = {
    commitSequence: number;
    kind:           TimelineCardKind;
    value:          ConversationOwnerItem;
}

export type TimelineCardKind = "card";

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
    status:            ValueStatus;
    updatedAtMs?:      number;
    version?:          number;
    visibility:        Visibility;
    withdrawalReason?: string;
    worldId:           string;
}

export type TimelineBlindReply = {
    commitSequence: number;
    kind:           TimelineBlindReplyKind;
    value:          BlindReplyView;
}

export type TimelineBlindReplyKind = "blindReply";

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

export type ReadRoundsParams = {
    afterSequence?: number;
    /**
     * This progress reading’s sourceSequence, returned in position.filter.atSourceSequence.
     */
    atSourceSequence?: number;
    attemptId?:        string;
    atWatermark?:      number;
    /**
     * Previous page position.nextCursor. History pages contain up to 20 rounds.
     */
    cursor?:   string;
    maxBytes?: number;
    part?:     number;
    sourceId?: string;
}

export type RoundActivitySnapshot = {
    nextPart?: number;
    position:  SnapshotPosition;
    rounds:    RoundActivityView[];
    /**
     * UTF-8 slice of the serialized item or progress reading for the requested source.
     * offsetBytes and totalBytes refer to that JSON. bodyBytes and vendorResultBytes refer to
     * the original unescaped fields.
     */
    sourceChunk?: SourceChunk;
}

export type RoundActivityView = {
    items: RoundActivityItem[];
    /**
     * Latest progress for tools whose final result has not arrived (a background launch's
     * placeholder result does not count) and tasks without a completion notification. Omitted
     * when no such progress is available.
     */
    latestProgress?:   ToolProgressReading[];
    round:             RoundRef;
    state:             State;
    terminalSourceId?: string;
    unavailable:       Unavailable[];
    vendorTurn?:       VendorTurnCause;
}

export type Unavailable = {
    field:       string;
    reason:      Reason;
    toolCallId?: string;
}

export type Reason = "厂商未提供";

/**
 * This round carries a turn the vendor started on its own after parentRound ended. adopted:
 * the round was opened for that turn. joined: the turn ran on this round before its own
 * input.
 */
export type VendorTurnCause = {
    disposition:  Disposition;
    parentRound:  RoundRef;
    taskIds:      string[];
    vendorTurnId: string;
}

export type Disposition = "adopted" | "joined";

/**
 * UTF-8 slice of the serialized item or progress reading for the requested source.
 * offsetBytes and totalBytes refer to that JSON. bodyBytes and vendorResultBytes refer to
 * the original unescaped fields.
 */
export type SourceChunk = {
    bodyBytes:          number;
    offsetBytes:        number;
    sourceId:           string;
    text:               string;
    totalBytes:         number;
    vendorResultBytes?: number;
}

/**
 * Identify the start by record ID or by its source on the holder. The receiver authorizes
 * the start, each explicit edge and each returned endpoint.
 */
export type GraphParams = {
    cursor?:    string;
    direction?: Direction;
    recordId?:  string;
    relations?: RelationKind[];
    source?:    Source;
}

export type Direction = "incoming" | "outgoing" | "both";

export type RelationKind = "reply" | "dispatchDelivery" | "approvalAction" | "corrects" | "supplements";

export type Source = {
    holder:   InstanceAddress;
    sourceId: string;
}

export type GraphResult = {
    edges:         OriginalRelation[];
    error?:        CommandError;
    items:         OriginalRecord[];
    position:      SnapshotPosition;
    retrievalType: RetrievalType;
    status:        GraphResultStatus;
}

/**
 * Directed from the reply, delivery, approval or correction to the original record. Both
 * IDs name records in this world.
 */
export type OriginalRelation = {
    edgeId:       string;
    fromRecordId: string;
    kind:         RelationKind;
    toRecordId:   string;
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

/**
 * A holder assigns one record ID per source object, independent of text. Preserve the
 * verbatim final body and the context known at commit, including messages written before a
 * round.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type OriginalRecord = {
    author:           MessageAuthor;
    body:             string;
    causeId?:         string;
    commandId:        string;
    conversationId?:  string;
    holder:           InstanceAddress;
    kind:             OriginalRecordKind;
    occurredAtMs:     number;
    originalRef?:     string;
    recordId:         string;
    role?:            RoleAddress;
    round?:           RoundRef;
    scope:            ScopeKind;
    scopeId?:         string;
    settingsVersion?: string;
    sourceId:         string;
    worldId:          string;
}

export type OriginalRecordKind = "message" | "reply" | "assignment" | "delivery" | "action" | "result" | "correction" | "approval" | "rejection";

export type RetrievalType = "graph";

export type GraphResultStatus = "ok" | "empty" | "error";
