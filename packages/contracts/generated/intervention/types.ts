// Generated from packages/contracts/schema/intervention.json by scripts/gen-contracts.mjs. Do not edit.

export type DeliveryStatus = {
    /**
     * Read from the correction original and its corrects relation, independently of the
     * letter's delivery rows.
     */
    corrections: Correction[];
    /**
     * The target role's in-flight deliveries within rounds.
     */
    messages: MessageDelivery[];
    /**
     * Visible cross-world deliveries at this snapshot, in flight or whole-letter complete.
     * Omitted when no visible peer letter matches.
     */
    peerDeliveries?: PeerDeliveryEvidence[];
    position:        SnapshotPosition;
    /**
     * Each processed, visible local letter once.
     */
    processed: ProcessedMessage[];
}

/**
 * The message references the committed delivery to the original action’s role. Owner-only
 * mail creates no role delivery. The correction text stays in the message.
 */
export type Correction = {
    commandId:      string;
    message:        MailboxRef;
    originalAction: OriginalSource;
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

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

/**
 * The immutable original or its durable content reference, the holder and the settings
 * actually in force.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type OriginalSource = {
    causeId:         string;
    commandId:       string;
    holder:          InstanceAddress;
    originalRef:     string;
    round:           RoundRef;
    scope:           ScopeKind;
    scopeId?:        string;
    settingsVersion: string;
    sourceId:        string;
    worldId:         string;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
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

export type ScopeKind = "world" | "node";

/**
 * Each recipient and message keeps its own evidence, including when several messages enter
 * one round together.
 */
export type MessageDelivery = {
    commandId:    string;
    evidenceRef?: string;
    message:      MailboxRef;
    reason?:      string;
    reasonCode?:  RoleNotReadyReason;
    retryAtMs?:   number;
    round?:       RoundRef;
    state:        MessageDeliveryState;
}

export type RoleNotReadyReason = "notConnected" | "agentUnavailable" | "loginRequired" | "quotaExhausted" | "rateLimited" | "workspaceUnavailable" | "startFailed";

export type MessageDeliveryState = "queued" | "dispatching" | "vendorAccepted" | "consumed" | "nextRound" | "needsReconciliation";

/**
 * The sender commit, target commit, contiguous acknowledgement, attachment availability and
 * role consumption are independent facts. An omitted report has not been observed. A
 * processed letter carries the receiver world's completion position and no role receipts.
 */
export type PeerDeliveryEvidence = {
    attachments?:       PeerAttachmentEvidence[];
    completedPosition?: FactPosition;
    confirmedThrough?:  number;
    gaps?:              PeerSequenceGap[];
    mail:               PeerMailRecord;
    roles?:             RecipientReceipt[];
    sendStatus?:        PeerSendStatus;
    state:              ConversationMailState;
    waitingForPeer?:    boolean;
    waitingReason?:     PeerWaitingReason;
}

export type PeerAttachmentEvidence = {
    asset:         ScopedArtifactRef;
    progress?:     ChunkProgress;
    readyReceipt?: ReceiptRef;
    state:         PeerAttachmentEvidenceState;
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

/**
 * One immutable version. digest is SHA-256 of the artifact bytes.
 */
export type ArtifactVersionRef = {
    artifactId: string;
    digest:     string;
    holder:     InstanceAddress;
    version:    number;
}

/**
 * Offsets and digests refer to the bound manifest. Only verified durable chunks count.
 * ready requires a verified, readable version on the receiver.
 */
export type ChunkProgress = {
    asset:       ScopedArtifactRef;
    missing:     ChunkRef[];
    readableAs?: ScopedArtifactRef;
    ready:       boolean;
    received:    ChunkRef[];
    uploadId:    string;
}

export type ChunkRef = {
    digest: string;
    length: number;
    offset: number;
}

/**
 * The original command receipt on this world writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

export type PeerAttachmentEvidenceState = "pending" | "ready";

export type FactPosition = {
    commitSequence: number;
    ordinal:        number;
}

/**
 * Inclusive missing source sequence interval above the contiguous acknowledgement.
 */
export type PeerSequenceGap = {
    first: number;
    last:  number;
}

/**
 * Stable occurrence, reused across connections. A sequence starts at 1 for each directed
 * source generation and target. Sender and receiver commits belong to separate databases.
 * Absence of the target commit means unconfirmed.
 */
export type PeerMailRecord = {
    commandId:             string;
    paramsDigest:          string;
    source:                WorldAddress;
    sourceCommitSequence:  number;
    sourceGeneration:      number;
    sourceSequence:        number;
    target:                WorldAddress;
    targetCommitSequence?: number;
}

export type WorldAddress = {
    deviceId:   string;
    instanceId: string;
    worldId:    string;
}

export type RecipientReceipt = {
    commitSequence: number;
    memberVersion:  number;
    messageId:      string;
    readMode?:      ReadMode;
    readRound?:     RoundRef;
    recipient:      RoleAddress;
    status:         Status;
}

export type ReadMode = "start" | "insert";

export type Status = "pending" | "received" | "consumed";

export type PeerSendStatus = "queued" | "possiblySent" | "needsReconciliation" | "cancelled" | "confirmed";

export type ConversationMailState = "inFlight" | "processed";

/**
 * Latest evidence explaining the wait. A missing current connection observation does not
 * prove the peer offline.
 */
export type PeerWaitingReason = "peerOffline" | "trustRevoked" | "protocolUnsupported" | "connectionNotObserved" | "receiptPending";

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
 * A local letter whose whole-letter processing is complete. It carries no body, recipients
 * or per-role receipts.
 */
export type ProcessedMessage = {
    completedPosition: FactPosition;
    conversationId:    string;
    messageId:         string;
}

export type PeerDeliveryLookup = {
    commandId:        string;
    source:           WorldAddress;
    sourceGeneration: number;
}

export type DeliveryLookup = {
    commandId?:      string;
    conversationId?: string;
}

export type CommandLookup = {
    commandId: string;
}

export type InterruptParams = {
    round: RoundRef;
}

/**
 * The last control is kept with the addressed round. Live readings are present while the
 * supervisor can sample that same tree and round.
 */
export type ControlReadings = {
    lastControl?: InterruptReceipt;
    live?:        LiveControlReadings;
    round:        RoundRef;
}

/**
 * A cancel reply and the terminal report for the selected original round are independent
 * and can arrive in either order.
 */
export type InterruptReceipt = {
    cancelState:  CancelState;
    commandId:    string;
    replyRef?:    string;
    round:        RoundRef;
    terminal?:    RoundEnd;
    treeControl?: TreeControlEvidence;
}

export type CancelState = "withdrawnBeforeSend" | "awaitingReady" | "sent" | "vendorAcknowledged" | "unconfirmed";

/**
 * Terminal evidence from the selected driver.terminal report. Preserve the classified
 * vendor error on failure.
 */
export type RoundEnd = {
    error?:    TerminalFailure;
    sourceRef: string;
    state:     RoundEndState;
}

/**
 * Classified error on an observed failed round. Preserve the original vendor reason and its
 * request ID when supplied. RoundTerminal.sourceRef identifies the evidence.
 */
export type TerminalFailure = {
    code:          Code;
    evidenceLevel: EvidenceLevel;
    /**
     * Whether a billing failure includes an explicit subscription limit rejection.
     */
    quotaConfirmed?:  boolean;
    rateLimited?:     boolean;
    retryAtMs?:       number;
    vendorReason:     string;
    vendorRequestId?: string;
}

export type Code = "ACCOUNT_LOGIN_REQUIRED" | "ACCOUNT_QUOTA_EXHAUSTED" | "VENDOR_ERROR";

export type EvidenceLevel = "direct" | "indirect";

export type RoundEndState = "completed" | "interrupted" | "failed";

/**
 * controlMs runs from opening the independent control connection to the matching OS
 * response. commitMs is measured through the world writer's commit acknowledgement.
 */
export type TreeControlEvidence = {
    /**
     * Raw-output consumer positions sampled immediately after the OS response, before
     * confirming vendor termination.
     */
    awaitingVendor: AwaitingVendor;
    commitMs?:      number;
    controlMs:      number;
    receipt:        TreeControlReceipt;
}

/**
 * Raw-output consumer positions sampled immediately after the OS response, before
 * confirming vendor termination.
 */
export type AwaitingVendor = {
    positions: StreamPosition[] | null;
    reason?:   string;
    round:     RoundRef;
}

/**
 * Only a durable contiguous prefix may be acknowledged. The enclosing frame fixes the tree
 * and connection generations.
 */
export type StreamPosition = {
    consumer:          Consumer;
    contiguousThrough: number;
    gaps:              SequenceGap[];
    stream:            Stream;
}

export type Consumer = "engine" | "driverHost" | "archive";

/**
 * Inclusive missing sequence interval beyond the durable contiguous position.
 */
export type SequenceGap = {
    first: number;
    last:  number;
}

export type Stream = "rawOutput" | "mcpRequest";

/**
 * The OS control response and durable round termination are independent facts.
 */
export type TreeControlReceipt = {
    header:    FrameHeader;
    kind:      Kind;
    outcome:   Outcome;
    persisted: boolean;
    round:     RoundRef;
    tree:      TreeRef;
}

/**
 * Every frame is bound to both authenticated endpoints and the engine launch registered by
 * the supervisor. A reply reverses the endpoints and echoes the request ID. A new handshake
 * changes the link, never the vendor request.
 */
export type FrameHeader = {
    connectionGeneration: number;
    engineLaunchId:       string;
    protocolMajor:        number;
    receiver:             InstanceAddress;
    requestId:            string;
    sender:               InstanceAddress;
}

export type Kind = "tree.controlReceipt";

export type Outcome = "osAcknowledged" | "unconfirmed";

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
}

export type LiveControlReadings = {
    positions:        StreamPosition[];
    processes:        ProcessMemory[];
    tree:             TreeRef;
    unconfirmedBytes: number;
}

export type ProcessMemory = {
    pid:     number;
    process: Process;
    /**
     * Resident bytes at sampling time. Null when the OS could not supply a reading.
     */
    rssBytes: number | null;
}

export type Process = "supervisor" | "engine" | "driverHost" | "proxy" | "cli";

export type AttemptLookup = {
    attemptId: string;
}

export type InterruptStatusLookup = {
    commandId?: string;
    attemptId?: string;
}
