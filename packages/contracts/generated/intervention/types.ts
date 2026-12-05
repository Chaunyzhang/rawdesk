// Generated from packages/contracts/schema/intervention.json by scripts/gen-contracts.mjs. Do not edit.

export type DeliveryStatus<View extends "legacy" | "wire" = "legacy"> = {
    corrections: Correction<View>[];
    messages:    MessageDelivery[];
    /**
     * Visible cross-company deliveries at this snapshot; older readers and local-only snapshots
     * can omit this projection.
     */
    peerDeliveries?: PeerDeliveryEvidence[];
    position:        SnapshotPosition;
}

/**
 * The message references the committed delivery to the original action’s role. Owner-only
 * mail creates no role delivery. The correction text stays in the message.
 */
export type Correction<View extends "legacy" | "wire" = "legacy"> = {
    commandId:      string;
    message:        MailboxRef;
    originalAction: OriginalSource<View>;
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
    companyId:  string;
    deviceId:   string;
    instanceId: string;
    roleId:     string;
}

/**
 * The immutable original or its durable content reference, the holder and the settings
 * actually in force.
 *
 * Some Stage-1 messages and original source references had no ownership fields at all.
 */
export type OriginalSource<View extends "legacy" | "wire" = "legacy"> = {
    businessId?:     string;
    causeId:         string;
    commandId:       string;
    companyId?:      string;
    holder:          InstanceAddress;
    originalRef:     string;
    round:           RoundRef;
    scope?:          ScopeKind;
    settingsVersion: string;
    sourceId:        string;
} & (View extends "legacy" ? { scope?: "business" } : {})

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

/**
 * Original RawDesk round attempt. The role address names the holding company. The execution
 * endpoint is bound independently.
 */
export type RoundRef = {
    attemptId:           string;
    occupancyGeneration: number;
    role:                RoleAddress;
    roundId:             string;
    sessionId:           string;
}

export type ScopeKind = "company" | "business";

/**
 * Each recipient and message keeps its own evidence, including when several messages enter
 * one round together.
 */
export type MessageDelivery = {
    commandId:    string;
    evidenceRef?: string;
    message:      MailboxRef;
    round?:       RoundRef;
    state:        MessageDeliveryState;
}

export type MessageDeliveryState = "queued" | "dispatching" | "vendorAccepted" | "consumed" | "nextRound" | "needsReconciliation";

/**
 * The sender commit, target commit, contiguous acknowledgement, attachment availability and
 * role consumption are independent facts. An omitted report has not been observed.
 */
export type PeerDeliveryEvidence = {
    attachments?:      PeerAttachmentEvidence[];
    confirmedThrough?: number;
    gaps?:             PeerSequenceGap[];
    mail:              PeerMailRecord;
    roles?:            RecipientReceipt[];
    sendStatus?:       PeerSendStatus;
    waitingForPeer?:   boolean;
    waitingReason?:    PeerWaitingReason;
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
 * A workspace is selected separately. Company work omits businessId, business work
 * identifies both owners.
 *
 * Existing business records may omit scope and companyId together. An explicit scope always
 * identifies its company.
 */
export type ExecutionScope = {
    businessId?: string;
    companyId:   string;
    scope:       ScopeKind;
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
 * The original command receipt on this company writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

export type PeerAttachmentEvidenceState = "pending" | "ready";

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
    source:                CompanyAddress;
    sourceCommitSequence:  number;
    sourceGeneration:      number;
    sourceSequence:        number;
    target:                CompanyAddress;
    targetCommitSequence?: number;
}

export type CompanyAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
}

export type RecipientReceipt = {
    commitSequence: number;
    memberVersion:  number;
    messageId:      string;
    recipient:      RoleAddress;
    status:         Status;
}

export type Status = "pending" | "received" | "consumed";

export type PeerSendStatus = "queued" | "possiblySent" | "needsReconciliation" | "cancelled" | "confirmed";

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
    companyId?: string;
    deviceId:   string;
    instanceId: string;
    roleId?:    string;
}

export type PeerDeliveryLookup = {
    commandId:        string;
    source:           CompanyAddress;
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
    code:             Code;
    evidenceLevel:    EvidenceLevel;
    vendorReason:     string;
    vendorRequestId?: string;
}

export type Code = "ACCOUNT_LOGIN_REQUIRED" | "ACCOUNT_QUOTA_EXHAUSTED" | "VENDOR_ERROR";

export type EvidenceLevel = "direct" | "indirect";

export type RoundEndState = "completed" | "interrupted" | "failed";

/**
 * controlMs runs from opening the independent control connection to the matching OS
 * response. commitMs is measured through the company writer's commit acknowledgement.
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
