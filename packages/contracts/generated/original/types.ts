// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.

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
}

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
 * Classification and correlations from this fact. Files name observed changes; vendorResult
 * preserves the optional structured tool result as JSON.
 */
export type ActivityDetail = {
    files?:            string[];
    isError?:          boolean;
    kind:              ActivityKind;
    parentToolCallId?: string;
    /**
     * In the round view, message identifies an explicit outgoing letter. A reply is the final
     * text of the round, shown in the reporting role’s owner conversation without mail delivery
     * or wakeup.
     */
    speechSource?: SpeechSource;
    taskId?:       string;
    toolCallId?:   string;
    toolName?:     string;
    vendorResult?: string;
}

export type ActivityKind = "speech" | "toolCall" | "command" | "toolResult" | "fileChange" | "subagent" | "backgroundTask" | "approval" | "intervention" | "interrupt" | "message" | "terminal" | "vendorEvent";

/**
 * In the round view, message identifies an explicit outgoing letter. A reply is the final
 * text of the round, shown in the reporting role’s owner conversation without mail delivery
 * or wakeup.
 */
export type SpeechSource = "action" | "reply" | "message";

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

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

export type State = "starting" | "inRound" | "waitingOwner" | "waitingCondition" | "idle" | "released" | "paused" | "terminated" | "needsReconciliation";

export type Unavailable = {
    field:       string;
    reason:      Reason;
    toolCallId?: string;
}

export type Reason = "厂商未提供";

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
 * Durable contiguous sequence for final-source collection. A failed source can be located
 * without rolling back its original transaction.
 */
export type CollectionPosition = {
    gapSequence?:    number;
    gapSourceId?:    string;
    throughSequence: number;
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

export type GraphResult<View extends "legacy" | "wire" = "legacy"> = {
    edges:         OriginalRelation[];
    error?:        CommandError;
    items:         OriginalRecord<View>[];
    position:      SnapshotPosition;
    retrievalType: RetrievalType;
    status:        Status;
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

export type ErrorCode = "HOST_OFFLINE" | "ACCOUNT_LOGIN_REQUIRED" | "PROTOCOL_UNSUPPORTED" | "WRITE_CONFLICT" | "EFFECT_UNKNOWN" | "INSTANCE_MISMATCH" | "INVALID_ARGUMENT" | "ACCESS_DENIED" | "EXTERNAL_UNAVAILABLE" | "NOT_FOUND" | "PEER_IDENTITY_MISMATCH";

export type Retry = "sameCommand" | "reconcileFirst" | "loginAgain" | "correctInput" | "none";

/**
 * A holder assigns one record ID per source object, independent of text. Preserve the
 * verbatim final body and the context known at commit, including messages written before a
 * round.
 *
 * Existing business records may omit scope and worldId together. An explicit scope always
 * identifies its world.
 */
export type OriginalRecord<View extends "legacy" | "wire" = "legacy"> = {
    author:           MessageAuthor;
    body:             string;
    businessId?:      string;
    causeId?:         string;
    commandId:        string;
    conversationId?:  string;
    holder:           InstanceAddress;
    kind:             OriginalRecordKind;
    occurredAtMs:     number;
    originalRef?:     string;
    recordId:         string;
    role:             RoleAddress;
    round?:           RoundRef;
    scope?:           ScopeKind;
    settingsVersion?: string;
    sourceId:         string;
    worldId?:         string;
} & (View extends "legacy" ? { businessId: string; scope?: "business" } : {})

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

export type OriginalRecordKind = "message" | "reply" | "assignment" | "delivery" | "action" | "result" | "correction" | "approval" | "rejection";

export type ScopeKind = "world" | "business";

export type RetrievalType = "graph";

export type Status = "ok" | "empty" | "error";

/**
 * execution.mailContext is keyed by messageId. Capture the first authoritative commit time,
 * source role and ownership. Include the original round, effective settings and replied-to
 * source only when evidenced. Existing business-only rows use businessId.
 *
 * Existing business records may omit scope and worldId together. An explicit scope always
 * identifies its world.
 */
export type MailContext<View extends "legacy" | "wire" = "legacy"> = {
    businessId?:      string;
    occurredAtMs:     number;
    replyTo?:         RecordSourceRef;
    role:             RoleAddress;
    round?:           RoundRef;
    scope?:           ScopeKind;
    settingsVersion?: string;
    workspace?:       WorkspaceRef;
    worldId?:         string;
} & (View extends "legacy" ? { scope?: "business" } : {})

/**
 * Use holder and sourceId before the original collector has assigned a recordId.
 */
export type RecordSourceRef = {
    holder:    InstanceAddress;
    recordId?: string;
    sourceId:  string;
}

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
}
