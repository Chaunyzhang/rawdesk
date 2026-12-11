// Generated from packages/contracts/schema/driver.json by scripts/gen-contracts.mjs. Do not edit.

/**
 * Prepared round inputs with local read-only attachment paths and inline images handed to a
 * driver.
 */
export type PreparedInputs = {
    images: PreparedImage[];
    inputs: unknown[];
}

/**
 * Host-prepared inline image for a driver turn. Base64 data is omitted when the driver
 * reads by path.
 */
export type PreparedImage = {
    data?:     string;
    mediaType: string;
    path:      string;
}

export type RoundInput = {
    attachments?:   MessageAttachment[];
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
    capabilities:   DriverCapabilities;
    challenge:      string;
    driverLaunchId: string;
    header:         FrameHeader;
    kind:           DriverCheckpointKind;
    liveRound?:     LiveRound;
    positions:      StreamPosition[];
    tree:           TreeRef;
}

/**
 * Single-version host capability declaration reported by the driver in driver.checkpoint.
 */
export type DriverCapabilities = {
    accountIdentityAnchor: boolean;
    accountProbe:          boolean;
    formReply:             boolean;
    interrupt:             boolean;
    intervene:             boolean;
    /**
     * Without permissionReply, the host still takes a permission reply for a request it
     * reported with ownerAsk.
     */
    ownerAskReply?:  boolean;
    permissionReply: boolean;
    stopSubagent:    boolean;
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
 * The driver-host verified that the original open input was never sent to the vendor. Echo
 * the OpenRoundV2 header.requestId, permitId and attemptId so the engine can release that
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

/**
 * Error codes returned in FailedReceipt. 【待产品定】CONSTRAINT_REJECTED：所属组织的约束插件拒绝了当前操作，携带插件 ID
 * 与原因；CONSTRAINT_UNAVAILABLE：所属组织的约束插件不可用或检查出错，操作未执行。
 */
export type ErrorCode = "HOST_OFFLINE" | "ACCOUNT_LOGIN_REQUIRED" | "PROTOCOL_UNSUPPORTED" | "WRITE_CONFLICT" | "EFFECT_UNKNOWN" | "INSTANCE_MISMATCH" | "INVALID_ARGUMENT" | "ACCESS_DENIED" | "EXTERNAL_UNAVAILABLE" | "NOT_FOUND" | "PEER_IDENTITY_MISMATCH" | "CONSTRAINT_REJECTED" | "CONSTRAINT_UNAVAILABLE" | "CONFIG_CORRUPT";

export type Retry = "sameCommand" | "reconcileFirst" | "loginAgain" | "correctInput" | "none";

export type OpenRoundRejectedKind = "driver.openRejected";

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
    blockedPath?: string;
    /**
     * An earlier callback of this same call already checked the owner's irreversible list
     * (Claude's can_use_tool after PreToolUse).
     */
    brakeChecked?: boolean;
    description?:  string;
    header:        FrameHeader;
    input?:        { [key: string]: unknown };
    kind:          ApprovalPendingKind;
    options?:      [ApprovalOption, ...ApprovalOption[]];
    /**
     * The Agent asks the user about this call under the permission mode the role chose. An
     * unlisted call then waits for the owner's answer instead of being allowed.
     */
    ownerAsk?:        boolean;
    parameterDigest:  string;
    sourceRef:        string;
    supportsMessage?: boolean;
    target:           VendorRoundRef;
    title?:           string;
    toolCallId:       string;
    toolName?:        string;
    vendorRequestId:  string;
}

export type ApprovalPendingKind = "driver.approvalPending";

/**
 * Verbatim approval choice offered by a vendor for an approval request.
 */
export type ApprovalOption = {
    description?: string;
    kind:         ApprovalOptionKind;
    label:        string;
    optionId:     string;
    payload?:     { [key: string]: unknown };
}

export type ApprovalOptionKind = "allow_once" | "allow_always" | "reject_once" | "reject_always" | "cancel";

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

export type ActivityKind = "speech" | "thinking" | "toolCall" | "command" | "toolResult" | "fileChange" | "subagent" | "backgroundTask" | "approval" | "intervention" | "interrupt" | "message" | "terminal" | "vendorEvent";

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
 * Negotiated open for a batch that can include an occurrence. A peer with no occurrence
 * input support retains the occurrence for a later dispatch.
 */
export type OpenRoundV2 = {
    header: FrameHeader;
    inputs: [HarnessInput, ...HarnessInput[]];
    kind:   OpenRoundV2Kind;
    /**
     * Lowercase hexadecimal SHA-256 of the UTF-8 canonicalJson of {permit, tree, workspace,
     * inputs}. Input order is significant. Both endpoints use openRoundDigest.
     */
    parameterDigest: string;
    permit:          RoundPermit;
    tree:            TreeRef;
    workspace:       WorkspaceRef;
}

/**
 * The original occurrence in its execution scope. At least one of prompt and reason
 * supplies this turn’s input.
 */
export type HarnessInput = {
    attachments?:    MessageAttachment[];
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
 * Single-use credential issued with the reservation. Reattach reports the original attempt
 * and consumption without presenting a new permit.
 */
export type RoundPermit = {
    binding:       RoundBinding;
    consumptionId: string;
    intentId:      string;
    permitId:      string;
    reservationId: string;
}

/**
 * The writer fixes these facts for this attempt. An empty window list means the optional
 * account brake does not apply.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type RoundBinding = {
    accountConfigVersion: string;
    accountRef:           string;
    accountWindowIds:     string[];
    driverVersion:        string;
    execution:            InstanceAddress;
    grantVersion:         number;
    model:                string;
    /**
     * The Agent's own permission mode for this round; absent when none was chosen.
     */
    permissionMode?: string;
    /**
     * Reasoning effort for this model; absent uses the vendor default.
     */
    reasoningEffort?: string;
    relationVersion:  number;
    round:            RoundRef;
    ruleVersion:      number;
    scope:            ScopeKind;
    scopeId?:         string;
    settingsVersion:  string;
    worldId:          string;
}

/**
 * A turn the vendor CLI started on its own after its round ended, for example on a
 * background task's notification. target is that ended round. The host keeps the turn's
 * output until the engine adopts it as a new round or declines it. joined: the turn ran on
 * joinedRound before that round's own input. ended: the vendor closed before any decision.
 */
export type VendorTurnReport = {
    /**
     * The notifications the turn answers, as the vendor named them.
     */
    cause:         Cause;
    event:         VendorTurnReportEvent;
    header:        FrameHeader;
    joinedRound?:  RoundRef;
    kind:          VendorTurnReportKind;
    session:       HostSession;
    sourceRef:     string;
    target:        VendorRoundRef;
    vendorClosed?: boolean;
    vendorTurnId:  string;
}

/**
 * The notifications the turn answers, as the vendor named them.
 */
export type Cause = {
    origin?: string;
    runIds:  string[];
    taskIds: string[];
}

export type VendorTurnReportEvent = "started" | "joined" | "ended";

export type VendorTurnReportKind = "driver.vendorTurn";

/**
 * The hosting process launch and original vendor process instance are independent of the
 * engine connection.
 */
export type HostSession = {
    driverLaunchId:   string;
    tree:             TreeRef;
    vendorInstanceId: string;
}

/**
 * Open a round on a vendor turn already running in this session. It carries no input: the
 * vendor started the turn itself.
 */
export type AdoptVendorTurn = {
    header: FrameHeader;
    kind:   AdoptVendorTurnKind;
    /**
     * Lowercase hexadecimal SHA-256 of the UTF-8 canonicalJson of {permit, tree, workspace,
     * vendorTurnId}. Both endpoints use adoptDigest.
     */
    parameterDigest: string;
    permit:          RoundPermit;
    tree:            TreeRef;
    vendorTurnId:    string;
    workspace:       WorkspaceRef;
}

export type AdoptVendorTurnKind = "driver.adoptVendorTurn";

/**
 * The engine does not open a round on this vendor turn. The host records its speech on the
 * ended round target. treeChanged and roleChanged also interrupt the turn.
 */
export type DeclineVendorTurn = {
    header:       FrameHeader;
    kind:         DeclineVendorTurnKind;
    reason:       DeclineVendorTurnReason;
    target:       VendorRoundRef;
    tree:         TreeRef;
    vendorTurnId: string;
}

export type DeclineVendorTurnKind = "driver.declineVendorTurn";

export type DeclineVendorTurnReason = "treeChanged" | "roleChanged" | "handoff" | "openFailed";

/**
 * The original request, observed runtime and directory are independently addressable.
 * Absence of a vendor round ID preserves the original RawDesk attempt.
 */
export type RoundOpenedV2 = {
    actualModel?:      string;
    header:            FrameHeader;
    kind:              RoundOpenedV2Kind;
    openRequestId:     string;
    runtime:           RuntimeIdentity;
    session:           HostSession;
    settings?:         SettingsEvidence;
    sourceRef:         string;
    target:            VendorRoundRef;
    workspaceIdentity: ResolvedWorkspace;
}

export type RoundOpenedV2Kind = "driver.roundOpenedV2";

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

export type SettingsEvidence = {
    firstEffectiveRound?: RoundRef;
    /**
     * The MCP servers of this session besides RawDesk's own rawdesk, as the driver knew them
     * when the round opened, sorted by name. Left out when the driver does not know them, for
     * example after another host took the session over.
     */
    mcpServers?:     MCPConnection[];
    settingsVersion: string;
    sourceRef:       string;
    state:           SettingsEvidenceState;
}

/**
 * One MCP server of a session. source role: chosen in the role's settings (mcpServers);
 * vendorGlobal: the vendor program starts it from its own configuration and RawDesk cannot
 * turn it off. state connected, pending or failed: what the vendor reported, its own words
 * in detail; submitted: handed to the vendor, which reports no connection state; unknown:
 * the vendor's report does not name it, or RawDesk cannot see a vendorGlobal server;
 * notConnected: RawDesk did not hand it to the vendor, for the reason given.
 */
export type MCPConnection = {
    /**
     * The credential, command or setting that is missing or refused, or the vendor's words for
     * the state. Never a credential value.
     */
    detail?: string;
    /**
     * The server name, or * for every server a vendor starts from its own global configuration
     * when RawDesk cannot see their names.
     */
    name: string;
    /**
     * noCredentials: the server names a credential, and the role's execution scope carries
     * none; notApproved: the server names a credential, and its command, arguments, URL or
     * settings changed since the owner last saved it with mcp.setServer, which approves it
     * again; notGranted: the role's execution scope has no grant for a credential of the server
     * on this computer; credentialUnavailable: granted, but its value could not be read;
     * grantChanged: the grant changed after the round was prepared; unsafeValue: a setting
     * holds ${, which an Agent program would replace with one of its own environment variables;
     * commandNotFound: the command is not found on the computer that runs the role;
     * cannotDisable: a vendor global server RawDesk cannot turn off.
     */
    reason?: MCPConnectionReason;
    source:  Source;
    state:   MCPConnectionState;
}

/**
 * noCredentials: the server names a credential, and the role's execution scope carries
 * none; notApproved: the server names a credential, and its command, arguments, URL or
 * settings changed since the owner last saved it with mcp.setServer, which approves it
 * again; notGranted: the role's execution scope has no grant for a credential of the server
 * on this computer; credentialUnavailable: granted, but its value could not be read;
 * grantChanged: the grant changed after the round was prepared; unsafeValue: a setting
 * holds ${, which an Agent program would replace with one of its own environment variables;
 * commandNotFound: the command is not found on the computer that runs the role;
 * cannotDisable: a vendor global server RawDesk cannot turn off.
 */
export type MCPConnectionReason = "noCredentials" | "notApproved" | "notGranted" | "credentialUnavailable" | "grantChanged" | "unsafeValue" | "commandNotFound" | "cannotDisable";

export type Source = "role" | "vendorGlobal";

export type MCPConnectionState = "connected" | "pending" | "failed" | "submitted" | "unknown" | "notConnected";

export type SettingsEvidenceState = "submitted" | "effective";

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
    event:        SubagentReportEvent;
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

export type SubagentReportEvent = "start" | "output" | "terminal" | "approvalPending" | "stopReply" | "usage";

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
