// Generated from packages/contracts/schema/driver.json by scripts/gen-contracts.mjs. Do not edit.

export type DriverHandshake = {
    challenge: string;
    header:    FrameHeader;
    kind:      DriverHandshakeKind;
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

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

export type DriverHandshakeKind = "driver.handshake";

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
}

/**
 * After re-handshake, report the persisted protocol position and any live callbacks under
 * their original IDs.
 */
export type DriverCheckpoint = {
    challenge:      string;
    driverLaunchId: string;
    header:         FrameHeader;
    kind:           DriverCheckpointKind;
    liveRound?:     LiveRound;
    positions:      StreamPosition[];
    tree:           TreeRef;
}

export type DriverCheckpointKind = "driver.checkpoint";

export type LiveRound = {
    consumptionId:   string;
    pendingRequests: PendingVendorRequest[];
    target:          VendorRoundRef;
}

export type PendingVendorRequest = {
    parameterDigest?: string;
    toolCallId?:      string;
    vendorRequestId:  string;
}

/**
 * The vendor connection has its own lifetime across engine re-handshakes. Keep the original
 * vendor round ID when observed.
 */
export type VendorRoundRef = {
    round:                      RoundRef;
    vendorConnectionGeneration: number;
    vendorRoundId?:             string;
    vendorSessionId:            string;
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

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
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
 * Send once on the authenticated execution connection. Only the workspace holder resolves a
 * local directory.
 */
export type OpenRound<View extends "legacy" | "wire" = "legacy"> = {
    header:    FrameHeader;
    inputs:    [RoundInput, ...RoundInput[]];
    kind:      OpenRoundKind;
    permit:    RoundPermit<View>;
    tree:      TreeRef;
    workspace: WorkspaceRef;
}

export type RoundInput = {
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    conversationId: string;
    messageId:      string;
    recipients:     RoleAddress[];
    sender:         MessageAuthor;
    workspace:      WorkspaceRef;
}

/**
 * Meaning of causeId: a replied-to message, a related assignment, the original source being
 * corrected, or an action referenced by approval mail.
 */
export type MessageCauseKind = "message" | "assignment" | "correction" | "action";

/**
 * The owner, role or system that sent the message. For a role, subjectId is its stable
 * roleId.
 */
export type MessageAuthor = {
    deviceId:   string;
    instanceId: string;
    kind:       SenderKind;
    subjectId:  string;
    worldId:    string;
}

export type SenderKind = "owner" | "role" | "system";

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
}

export type OpenRoundKind = "driver.openRound";

/**
 * Single-use credential issued with the reservation. Reattach reports the original attempt
 * and consumption without presenting a new permit.
 */
export type RoundPermit<View extends "legacy" | "wire" = "legacy"> = {
    binding:       RoundBinding<View>;
    consumptionId: string;
    intentId:      string;
    permitId:      string;
    reservationId: string;
}

/**
 * The writer fixes these facts for this attempt. An empty window list means the optional
 * account brake does not apply.
 *
 * Existing business records may omit scope and worldId together. An explicit scope always
 * identifies its world.
 */
export type RoundBinding<View extends "legacy" | "wire" = "legacy"> = {
    accountConfigVersion: string;
    accountRef:           string;
    accountWindowIds:     string[];
    businessId?:          string;
    driverVersion:        string;
    execution:            InstanceAddress;
    grantVersion:         number;
    model:                string;
    relationVersion:      number;
    round:                RoundRef;
    ruleVersion:          number;
    scope?:               ScopeKind;
    settingsVersion:      string;
    worldId?:             string;
} & (View extends "legacy" ? { businessId: string; scope?: "business" } : {})

export type ScopeKind = "world" | "business";

/**
 * The driver-host verified that the original open input was never sent to the vendor. Echo
 * the OpenRound header.requestId, permitId and attemptId so the engine can release that
 * reservation.
 */
export type OpenRoundRejected = {
    attemptId: string;
    dispatch:  Dispatch;
    error:     CommandError;
    header:    FrameHeader;
    kind:      OpenRoundRejectedKind;
    permitId:  string;
}

export type Dispatch = "notSent";

export type CommandError = {
    code:          ErrorCode;
    correlationId: string;
    location:      string;
    retry:         Retry;
}

export type ErrorCode = "HOST_OFFLINE" | "ACCOUNT_LOGIN_REQUIRED" | "PROTOCOL_UNSUPPORTED" | "WRITE_CONFLICT" | "EFFECT_UNKNOWN" | "INSTANCE_MISMATCH" | "INVALID_ARGUMENT" | "ACCESS_DENIED" | "EXTERNAL_UNAVAILABLE" | "NOT_FOUND" | "PEER_IDENTITY_MISMATCH";

export type Retry = "sameCommand" | "reconcileFirst" | "loginAgain" | "correctInput" | "none";

export type OpenRoundRejectedKind = "driver.openRejected";

export type RoundOpened = {
    actualAccountConfigVersion: string;
    actualAccountRef:           string;
    actualDriverVersion:        string;
    actualModel:                string;
    actualSettingsVersion:      string;
    header:                     FrameHeader;
    kind:                       RoundOpenedKind;
    target:                     VendorRoundRef;
    tree:                       TreeRef;
    workspaceIdentity:          ResolvedWorkspace;
}

export type RoundOpenedKind = "driver.roundOpened";

/**
 * The workspace holder returns volume and file identifiers as lossless strings after
 * resolving the reference locally.
 */
export type ResolvedWorkspace = {
    fileId:    string;
    volumeId:  string;
    workspace: WorkspaceRef;
}

/**
 * Acceptance acknowledges the input at the vendor.
 */
export type VendorAccepted = {
    evidenceRef:     string;
    header:          FrameHeader;
    kind:            VendorAcceptedKind;
    messageIds:      [string, ...string[]];
    target:          VendorRoundRef;
    vendorRequestId: string;
}

export type VendorAcceptedKind = "driver.accepted";

/**
 * Only original-round consumption evidence advances the mailbox consumption cursor.
 */
export type InputConsumed = {
    evidenceRef:     string;
    header:          FrameHeader;
    kind:            InputConsumedKind;
    messageIds:      [string, ...string[]];
    target:          VendorRoundRef;
    vendorRequestId: string;
}

export type InputConsumedKind = "driver.consumed";

export type ApprovalPending = {
    header:          FrameHeader;
    input?:          { [key: string]: unknown };
    kind:            ApprovalPendingKind;
    parameterDigest: string;
    sourceRef:       string;
    target:          VendorRoundRef;
    toolCallId:      string;
    toolName?:       string;
    vendorRequestId: string;
}

export type ApprovalPendingKind = "driver.approvalPending";

export type ApprovalAnswer = {
    decision:        Decision;
    decisionId:      string;
    header:          FrameHeader;
    kind:            ApprovalAnswerKind;
    parameterDigest: string;
    reason?:         string;
    target:          VendorRoundRef;
    vendorRequestId: string;
}

export type Decision = "allow" | "deny";

export type ApprovalAnswerKind = "driver.approvalAnswer";

/**
 * The driver-host reports evidence that the vendor has registered this round's input and
 * the original round can now be interrupted. Its outcome is reported separately by
 * RoundTerminal.
 */
export type CancelReady = {
    evidenceRef: string;
    header:      FrameHeader;
    kind:        CancelReadyKind;
    target:      VendorRoundRef;
}

export type CancelReadyKind = "driver.cancelReady";

/**
 * After CancelReady, the engine claims the interrupt for this vendor attempt and sends its
 * original ID through the tree control connection.
 */
export type InterruptRound = {
    header: FrameHeader;
    kind:   InterruptRoundKind;
    target: VendorRoundRef;
}

export type InterruptRoundKind = "driver.interrupt";

/**
 * A CLI stdout control response has a request ID but no round ID. The world writer resolves
 * the original send on the authenticated tree.
 */
export type ControlResponse = {
    header:                     FrameHeader;
    kind:                       ControlResponseKind;
    sourceSequence:             number;
    subtype:                    Subtype;
    vendorConnectionGeneration: number;
    vendorRequestId:            string;
    vendorSessionId:            string;
}

export type ControlResponseKind = "driver.controlResponse";

export type Subtype = "success" | "error";

/**
 * Vendor answer to the original pending request. It does not establish the terminal state
 * of the round.
 */
export type VendorReply = {
    header:          FrameHeader;
    kind:            VendorReplyKind;
    outcome:         Outcome;
    sourceRef:       string;
    target:          VendorRoundRef;
    vendorRequestId: string;
}

export type VendorReplyKind = "driver.vendorReply";

export type Outcome = "acknowledged" | "rejected" | "cancelled" | "timedOut" | "disconnected";

/**
 * The registered engine advertises the report kinds and field versions it accepts in the
 * reply to the authenticated checkpoint.
 */
export type DriverHandshakeACK = {
    kind:           DriverHandshakeACKKind;
    reportVersions: { [key: string]: number };
}

export type DriverHandshakeACKKind = "driver.handshakeAck";

export type ToolProgress = {
    header:  FrameHeader;
    kind:    ToolProgressKind;
    reading: ToolProgressReading;
    target:  VendorRoundRef;
}

export type ToolProgressKind = "driver.toolProgress";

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

export type RoundActivity = {
    activity:  ActivityDetail;
    body:      string;
    header:    FrameHeader;
    kind:      RoundActivityKind;
    sourceRef: string;
    target:    VendorRoundRef;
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

export type RoundActivityKind = "driver.activity";

export type ToolResult = {
    activity?:  ActivityDetail;
    body:       string;
    header:     FrameHeader;
    kind:       ToolResultKind;
    sourceRef:  string;
    target:     VendorRoundRef;
    toolCallId: string;
}

export type ToolResultKind = "driver.toolResult";

export type DriverUsage = {
    header:  FrameHeader;
    kind:    DriverUsageKind;
    reading: UsageReading;
    target:  VendorRoundRef;
}

export type DriverUsageKind = "driver.usage";

/**
 * The source ID survives replay. Missing token components remain absent. Pricing and
 * corrections refer back to this evidence.
 */
export type UsageReading = {
    accountWindows?: WindowReading[];
    basis:           UsageBasis;
    consumptionId:   string;
    model:           string;
    pricedModel?:    string;
    pricingVersion?: string;
    sourceId:        string;
    sourceSequence?: number;
    tokens:          TokenUsage;
}

export type WindowReading = {
    accountRef: string;
    basis:      UsageBasis;
    usedBps:    number;
    windowId:   string;
}

/**
 * sourceRef identifies the original report or the estimation basis. Times are Unix
 * milliseconds.
 */
export type UsageBasis = {
    confidence?:  Confidence;
    kind:         BasisKind;
    observedAtMs: number;
    reason?:      string;
    sourceRef:    string;
}

export type Confidence = "low" | "medium" | "high";

export type BasisKind = "reported" | "estimated";

export type TokenUsage = {
    cacheCreation?: number;
    cacheRead?:     number;
    input?:         number;
    output?:        number;
}

/**
 * Observed terminal on the original vendor round; final output and measured usage are
 * independently optional.
 */
export type RoundTerminal = {
    activityVersion?: number;
    error?:           TerminalFailure;
    finalText?:       string;
    header:           FrameHeader;
    kind:             RoundTerminalKind;
    reading?:         UsageReading;
    sourceRef:        string;
    state:            State;
    target:           VendorRoundRef;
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

export type RoundTerminalKind = "driver.terminal";

/**
 * Preserve the public TS and Rust name State for RoundTerminal.state during generation.
 */
export type State = "completed" | "interrupted" | "failed";

/**
 * The engine sends this after durably committing the driver report. Echo the report's
 * header.requestId on the return connection and give the world commit sequence for that
 * report.
 */
export type ReportACK = {
    commitSequence: number;
    header:         FrameHeader;
    kind:           ReportACKKind;
}

export type ReportACKKind = "driver.reportAck";

/**
 * The original occurrence in its execution scope. At least one of prompt and reason
 * supplies this turn’s input.
 */
export type OccurrenceInput = {
    kind:         OccurrenceInputKind;
    occurrenceId: string;
    prompt?:      string;
    reason?:      string;
    scope:        ExecutionScope;
}

export type OccurrenceInputKind = "occurrence";

/**
 * A workspace is selected separately. World work omits businessId, business work identifies
 * both owners.
 *
 * Existing business records may omit scope and worldId together. An explicit scope always
 * identifies its world.
 */
export type ExecutionScope = {
    businessId?: string;
    scope:       ScopeKind;
    worldId:     string;
}

/**
 * Negotiated open for a batch that can include an occurrence. A peer with no occurrence
 * input support retains the occurrence for a later dispatch.
 */
export type OpenRoundV2<View extends "legacy" | "wire" = "legacy"> = {
    header: FrameHeader;
    inputs: [HarnessInput, ...HarnessInput[]];
    kind:   OpenRoundV2Kind;
    /**
     * Lowercase hexadecimal SHA-256 of the UTF-8 canonicalJson of {permit, tree, workspace,
     * inputs}. Input order is significant. Both endpoints use openRoundDigest.
     */
    parameterDigest: string;
    permit:          RoundPermit<View>;
    tree:            TreeRef;
    workspace:       WorkspaceRef;
}

/**
 * The original occurrence in its execution scope. At least one of prompt and reason
 * supplies this turn’s input.
 */
export type HarnessInput = {
    body?:           string;
    causeId?:        string;
    causeKind?:      MessageCauseKind;
    conversationId?: string;
    messageId?:      string;
    recipients?:     RoleAddress[];
    sender?:         MessageAuthor;
    workspace?:      WorkspaceRef;
    kind?:           OccurrenceInputKind;
    occurrenceId?:   string;
    prompt?:         string;
    reason?:         string;
    scope?:          ExecutionScope;
}

export type OpenRoundV2Kind = "driver.openRoundV2";

/**
 * The original request, observed runtime and directory are independently addressable.
 * Absence of a vendor round ID preserves the original RawDesk attempt.
 */
export type RoundOpenedV2 = {
    actualModel?:  string;
    header:        FrameHeader;
    kind:          RoundOpenedV2Kind;
    openRequestId: string;
    /**
     * Sent only for driver.roundOpenedV2 report version 2 or later. runtime.configurationDigest
     * always retains its original byte contract.
     */
    resumeEvidence?:   ResumeEvidence;
    runtime:           RuntimeIdentity;
    session:           HostSession;
    settings?:         SettingsEvidence;
    sourceRef:         string;
    target:            VendorRoundRef;
    workspaceIdentity: ResolvedWorkspace;
}

export type RoundOpenedV2Kind = "driver.roundOpenedV2";

/**
 * Version 1 binds observed execution settings and effective tool/approval policy. The
 * driver records the original evidence under sourceRef. Display and transport flags are
 * outside both digests.
 *
 * Sent only for driver.roundOpenedV2 report version 2 or later. runtime.configurationDigest
 * always retains its original byte contract.
 */
export type ResumeEvidence = {
    authorizationDigest: string;
    executionDigest:     string;
    sourceRef:           string;
    version:             number;
}

/**
 * The registered driver and effective configuration select an evidence combination. Only
 * observed running versions are populated. actualDriverVersion identifies the SDK or
 * adapter, actualExecutableVersion the vendor program.
 */
export type RuntimeIdentity = {
    accountConfigVersion:     string;
    accountRef:               string;
    actualDriverVersion?:     string;
    actualExecutableVersion?: string;
    actualHostBuild?:         string;
    authMode:                 AuthMode;
    configurationDigest:      string;
    driverId:                 string;
    execution:                InstanceAddress;
    platform:                 string;
}

export type AuthMode = "subscription" | "apiKey";

/**
 * The hosting process launch and original vendor process instance are independent of the
 * engine connection.
 */
export type HostSession = {
    driverLaunchId:   string;
    tree:             TreeRef;
    vendorInstanceId: string;
}

export type SettingsEvidence = {
    firstEffectiveRound?: RoundRef;
    settingsVersion:      string;
    sourceRef:            string;
    state:                SettingsEvidenceState;
}

export type SettingsEvidenceState = "submitted" | "effective";

/**
 * A missing feature has no measurement. Each native child capability is reported
 * separately, including unknowns.
 */
export type HarnessCapabilities = {
    features:         Features;
    runtime:          RuntimeIdentity;
    runtimeSourceRef: string;
    subagents:        SubagentCapabilities;
}

export type Features = {
    fork?:                 CapabilityEvidence;
    interrupt?:            CapabilityEvidence;
    intervene?:            CapabilityEvidence;
    occurrenceInput?:      CapabilityEvidence;
    open?:                 CapabilityEvidence;
    preExecutionApproval?: CapabilityEvidence;
    probe?:                CapabilityEvidence;
    reconcile?:            CapabilityEvidence;
    replay?:               CapabilityEvidence;
    reply?:                CapabilityEvidence;
    resume?:               CapabilityEvidence;
    settings?:             CapabilityEvidence;
}

/**
 * A conclusive claim must resolve to a matching measurement for this runtime and capability.
 */
export type CapabilityEvidence = {
    sourceRef?: string;
    state:      CapabilityEvidenceState;
}

export type CapabilityEvidenceState = "supported" | "observedOnly" | "unsupported" | "unknown";

export type SubagentCapabilities = {
    independentStop:      CapabilityEvidence;
    output:               CapabilityEvidence;
    preExecutionApproval: CapabilityEvidence;
    start:                CapabilityEvidence;
    terminal:             CapabilityEvidence;
}

export type SubagentReport = {
    child:        SubagentRef;
    event:        Event;
    header:       FrameHeader;
    kind:         SubagentReportKind;
    output?:      string;
    requestId?:   string;
    session:      HostSession;
    sourceRef:    string;
    stopOutcome?: StopOutcome;
    target:       VendorRoundRef;
    terminal?:    Terminal;
    usage?:       MeterReading;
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

export type Event = "start" | "output" | "terminal" | "approvalPending" | "stopReply" | "usage";

export type SubagentReportKind = "driver.subagent";

export type StopOutcome = "acknowledged" | "rejected" | "unconfirmed";

export type Terminal = "completed" | "failed" | "stopped";

/**
 * rawSourceId identifies the original measurement before normalization, meterSequence
 * orders it on that meter. The normalized reading retains its consumption and source IDs.
 */
export type MeterReading = {
    meterSequence:   number;
    parentInclusion: ParentInclusion;
    parentSourceId?: string;
    rawSourceId:     string;
    reading:         UsageReading;
}

export type ParentInclusion = "included" | "independent" | "unknown";

export type AccountReport = {
    account: AccountState;
    header:  FrameHeader;
    kind:    AccountReportKind;
    session: HostSession;
    target:  VendorRoundRef;
}

/**
 * Missing or stale readings keep their evidence and timestamp. A missing window is not a
 * zero reading.
 */
export type AccountState = {
    accountRef:    string;
    observedAtMs?: number;
    retryAtMs?:    number;
    sourceRef?:    string;
    state:         AccountStateState;
    windows?:      WindowReading[];
}

export type AccountStateState = "available" | "cooldown" | "exhausted" | "loginRequired" | "unknown";

export type AccountReportKind = "driver.accountState";

export type UsageReport = {
    header:  FrameHeader;
    kind:    UsageReportKind;
    session: HostSession;
    target:  VendorRoundRef;
    usage:   MeterReading;
}

export type UsageReportKind = "driver.meterReading";

export type HandoffStatus = {
    blockers:  LiveResource[];
    positions: StreamPosition[];
    session:   HostSession;
    state:     HandoffStatusState;
    target:    VendorRoundRef;
}

export type LiveResource = {
    child?:    SubagentRef;
    kind:      LiveResourceKind;
    requestId: string;
    sourceRef: string;
    state:     LiveResourceState;
    /**
     * Engine-assigned ID for this generation of the native child, used with its parent target
     * by occupancy.stopSubagent. Omitted until assigned.
     */
    subagentId?: string;
    target:      VendorRoundRef;
}

export type LiveResourceKind = "tool" | "subagent" | "approval" | "queuedInput" | "unknownWrite";

export type LiveResourceState = "live" | "unconfirmed";

export type HandoffStatusState = "active" | "released" | "pendingRecovery" | "blocked";

/**
 * Sent on the authenticated link after the engine advertises this report kind in its
 * handshake ACK. An older peer receives its original checkpoint and mail protocol.
 */
export type CommandCapabilities = {
    commandVersions: { [key: string]: number };
    driverLaunchId:  string;
    header:          FrameHeader;
    kind:            CommandCapabilitiesKind;
    tree:            TreeRef;
}

export type CommandCapabilitiesKind = "driver.commandCapabilities";

/**
 * An ordinary request for answers from the live vendor session. Secret fields expose their
 * field IDs and accept only an authorized credential reference.
 */
export type FormPending = {
    fields:          RequestedField[];
    header:          FrameHeader;
    kind:            FormPendingKind;
    parameterDigest: string;
    session:         HostSession;
    sourceRef:       string;
    target:          VendorRoundRef;
    vendorRequestId: string;
}

export type RequestedField = {
    fieldId:  string;
    kind:     RequestedFieldKind;
    label:    string;
    options?: [Option, ...Option[]];
}

export type RequestedFieldKind = "text" | "choice" | "secret";

export type Option = {
    label:    string;
    optionId: string;
}

export type FormPendingKind = "driver.formPending";
