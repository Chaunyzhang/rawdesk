// Generated from packages/contracts/schema/harness.json by scripts/gen-contracts.mjs. Do not edit.

export type ClosePlacementParams = {
    kind:                ClosePlacementParamsKind;
    occupancyGeneration: number;
}

export type ClosePlacementParamsKind = "placement";

/**
 * An omitted occupancyGeneration means the worker's current seat.
 */
export type CloseOccupancyParams = {
    occupancyGeneration?: number;
    kind?:                ClosePlacementParamsKind;
}

/**
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type CloseOccupancyResult = {
    archived?:            boolean;
    baseRoleId?:          string;
    commandId?:           string;
    initiatorRole?:       RoleAddress;
    role:                 RoleAddress;
    scope?:               ScopeKind;
    scopeId?:             string;
    version?:             number;
    worldId?:             string;
    handoffId?:           string;
    occupancyGeneration?: number;
    sessionId?:           string;
    state?:               CloseOccupancyResultState;
}

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

export type ScopeKind = "world" | "node";

export type CloseOccupancyResultState = "starting" | "active" | "closed" | "pendingHandoff";

export type StartOccupancyParams = {
    deviceId?:           string;
    occupancyGeneration: number;
    selection?:          HarnessSelection;
}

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

export type ReplaceOccupancyParams = {
    /**
     * When true, carry the previous original material into the successor's prompt; when false,
     * have the outgoing Agent write a handoff summary in its own session and hand over only
     * that summary.
     */
    carryContext:        boolean;
    deviceId?:           string;
    occupancyGeneration: number;
    selection:           HarnessSelection;
}

export type ResetOccupancyParams = {
    occupancyGeneration: number;
}

export type PlacementReceipt = {
    handoffId?:          string;
    occupancyGeneration: number;
    role:                RoleAddress;
    sessionId?:          string;
    state:               CloseOccupancyResultState;
}

export type AccountBinding = {
    handoffId?:          string;
    occupancyGeneration: number;
    role:                RoleAddress;
    scope:               ExecutionScope;
    selection:           HarnessSelection;
    version:             number;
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

export type StopSubagentParams = {
    parent: VendorRoundRef;
    /**
     * Engine-assigned child ID as exposed by the parent's live resource.
     */
    subagentId: string;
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

export type SubagentStopReceipt = {
    impact:     Impact;
    parent:     VendorRoundRef;
    sourceRef?: string;
    state:      SubagentStopReceiptState;
    /**
     * Engine-assigned child ID as exposed by the parent's live resource.
     */
    subagentId: string;
}

export type Impact = "childOnly" | "wholeRound" | "unknown";

export type SubagentStopReceiptState = "requested" | "stopped" | "unconfirmed" | "cannotStopIndependently";

/**
 * An authenticated owner or world role can recheck or explicitly abandon the original
 * attempt. Abandonment leaves any unknown external effect in the record.
 */
export type ReconcileParams = {
    actionId?:         string;
    disposition:       Disposition;
    originalRequestId: string;
    round:             RoundRef;
    sourceRef?:        string;
}

export type Disposition = "check" | "abandon";

export type Reconciliation = {
    actionId?:         string;
    originalRequestId: string;
    round:             RoundRef;
    sourceRef?:        string;
    state:             ReconciliationState;
}

export type ReconciliationState = "pending" | "confirmed" | "notApplied" | "unknown" | "abandoned";

export type AccountLookup = {
    accountRef?: string;
}

export type RecoveryStatus = {
    account:        AccountState;
    blockers:       LiveResource[];
    commitSequence: number;
    pendingWakeId?: string;
    role:           RoleAddress;
    session?:       VendorRoundRef;
    state:          RecoveryStatusState;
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
    state:         StateState;
    windows?:      WindowReading[];
}

export type StateState = "available" | "cooldown" | "exhausted" | "loginRequired" | "unknown";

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

export type LiveResource = {
    child?:    SubagentRef;
    kind:      BlockerKind;
    requestId: string;
    sourceRef: string;
    state:     BlockerState;
    /**
     * Engine-assigned ID for this generation of the native child, used with its parent target
     * by occupancy.stopSubagent. Omitted until assigned.
     */
    subagentId?: string;
    target:      VendorRoundRef;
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

export type BlockerKind = "tool" | "subagent" | "approval" | "queuedInput" | "unknownWrite";

export type BlockerState = "live" | "unconfirmed";

export type RecoveryStatusState = "available" | "waiting" | "rechecking" | "needsOfficialLogin" | "unknown";

export type CapacityParams = {
}

/**
 * Memory readings are in bytes when measured. Per-tree quota and unconfirmed bytes come
 * from the authenticated identity sample.
 */
export type CapacityStatus = {
    activeTrees:     TreeIdentityReport[];
    availableBytes?: number;
    execution:       InstanceAddress;
    queuedLaunchIds: string[];
    reservedBytes?:  number;
    sampledAtMs?:    number;
}

/**
 * The sender is the verifying execution device. agent is absent before the CLI starts.
 */
export type TreeIdentityReport = {
    activeRound?:        RoundRef;
    agent?:              ProcessIdentity;
    bootId:              string;
    challenge:           string;
    executableDigest:    string;
    fileDescriptorLimit: number;
    header:              FrameHeader;
    kind:                ActiveTreeKind;
    positions:           StreamPosition[];
    proxy:               ProcessIdentity;
    tree:                TreeRef;
    /**
     * Bytes currently charged to the tree's shared raw output and MCP quota, including
     * outstanding reservations.
     */
    unconfirmedBytes: number;
}

/**
 * Kernel process identity read on the running device. PID and start time together identify
 * this process.
 */
export type ProcessIdentity = {
    parentPid:           number;
    pid:                 number;
    processGroupId:      number;
    startedAtUnixMicros: number;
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

export type ActiveTreeKind = "tree.identity";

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

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
}

export type CapabilityQuery = {
    accountRef?: string;
}

export type SubmitInputIntent = {
    inputs: [Input, ...Input[]];
    kind:   SubmitInputIntentKind;
}

/**
 * The original occurrence in its execution scope. At least one of prompt and reason
 * supplies this turn’s input.
 */
export type Input = {
    attachments?:    MessageAttachment[];
    body?:           string;
    causeId?:        string;
    causeKind?:      MessageCauseKind;
    conversationId?: string;
    messageId?:      string;
    recipients?:     RoleAddress[];
    sender?:         MessageAuthor;
    workspace?:      WorkspaceRef;
    kind?:           InputKind;
    occurrenceId?:   string;
    prompt?:         string;
    reason?:         string;
    scope?:          ExecutionScope;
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

export type InputKind = "occurrence";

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

export type SubmitInputIntentKind = "submit";

export type InterveneIntent = {
    inputs: [RoundInput, ...RoundInput[]];
    kind:   InterveneIntentKind;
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

export type InterveneIntentKind = "intervene";

export type InterruptIntent = {
    kind: InterruptIntentKind;
}

export type InterruptIntentKind = "interrupt";

export type StopChildIntent = {
    child: SubagentRef;
    kind:  StopChildIntentKind;
}

export type StopChildIntentKind = "stopSubagent";

/**
 * Ordinary form fields and selected options retain their original IDs. A secret answer
 * travels only as an authorized credential reference.
 */
export type FormReplyIntent = {
    answers: FormField[];
    kind:    FormReplyIntentKind;
}

export type FormField = {
    credentialRef?: string;
    fieldId:        string;
    optionId?:      string;
    text?:          string;
}

export type FormReplyIntentKind = "formReply";

export type PermissionReplyIntent = {
    actionId: string;
    /**
     * ownerAnswer: the owner answered a question the Agent asked under its own permission mode.
     */
    basis:       Basis;
    child?:      SubagentRef;
    decision:    Decision;
    decisionId?: string;
    kind:        PermissionReplyIntentKind;
    message?:    string;
    optionId?:   string;
    toolCallId:  string;
}

/**
 * ownerAnswer: the owner answered a question the Agent asked under its own permission mode.
 */
export type Basis = "ownerDecision" | "notListed" | "ownerAnswer" | "expired" | "cancelled" | "invalid";

export type Decision = "allow" | "deny";

export type PermissionReplyIntentKind = "permissionReply";

export type CloseIntent = {
    kind: CloseIntentKind;
}

export type CloseIntentKind = "close";

/**
 * The original request digest and permit are matched against the receiver’s live binding. A
 * translator supplies intent only. Only the trusted host encodes and sends it.
 */
export type ExecutionFrame = {
    header:            FrameHeader;
    intent:            ExecutionIntent;
    kind:              ExecutionFrameKind;
    originalRequestId: string;
    /**
     * formReply and permissionReply echo the original vendor request digest. For submit,
     * intervene, interrupt, close and stopSubagent use executionDigest: lowercase hexadecimal
     * SHA-256 of the UTF-8 canonicalJson of {session, target, permit, originalRequestId,
     * intent}.
     */
    parameterDigest: string;
    permit:          RoundPermit;
    session:         HostSession;
    target:          VendorRoundRef;
}

/**
 * Ordinary form fields and selected options retain their original IDs. A secret answer
 * travels only as an authorized credential reference.
 */
export type ExecutionIntent = {
    inputs?:   [Input, ...Input[]];
    kind:      ExecutionIntentKind;
    child?:    SubagentRef;
    answers?:  FormField[];
    actionId?: string;
    /**
     * ownerAnswer: the owner answered a question the Agent asked under its own permission mode.
     */
    basis?:      Basis;
    decision?:   Decision;
    decisionId?: string;
    message?:    string;
    optionId?:   string;
    toolCallId?: string;
}

export type ExecutionIntentKind = "submit" | "intervene" | "interrupt" | "stopSubagent" | "formReply" | "permissionReply" | "close";

export type ExecutionFrameKind = "harness.execute";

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
 * The hosting process launch and original vendor process instance are independent of the
 * engine connection.
 */
export type HostSession = {
    driverLaunchId:   string;
    tree:             TreeRef;
    vendorInstanceId: string;
}

export type PlacedSpawnWorkerParams = {
    baseRoleId:  string;
    deviceId:    string;
    displayName: string;
    instanceId:  string;
    selection?:  HarnessSelection;
    workspace?:  WorkspaceRef;
}

export type PlacedStartOccupancyParams = {
    deviceId:            string;
    instanceId:          string;
    occupancyGeneration: number;
    selection?:          HarnessSelection;
    workspace?:          WorkspaceRef;
}

export type PlacedReplaceOccupancyParams = {
    carryContext:        boolean;
    deviceId:            string;
    instanceId:          string;
    occupancyGeneration: number;
    selection:           HarnessSelection;
    workspace?:          WorkspaceRef;
}

/**
 * Negotiate execution.openRound on the authenticated control channel. An unconfirmed open
 * is looked up by the original request and launch.
 */
export type RemoteOpenRound = {
    inputs: [Input, ...Input[]];
    kind:   RemoteOpenRoundKind;
    launch: RemoteLaunchPermit;
}

export type RemoteOpenRoundKind = "execution.openRound";

/**
 * Issued with the original budget reservation for one open. The stored header pins the host
 * launch, directed endpoints, connection generation and original request ID.
 * parameterDigest is the existing openRoundDigest of permit, tree, workspace and inputs.
 */
export type RemoteLaunchPermit = {
    header:          FrameHeader;
    parameterDigest: string;
    permit:          RoundPermit;
    tree:            TreeRef;
    workspace:       WorkspaceRef;
}

/**
 * Only a live remote tree may send. MCP preserves the proxy's launchId:sequence ID and
 * original HTTP bytes. CLI hashes canonicalJson(command) and presents the digest of the
 * local CLI credential over the paired channel. The host authenticates that digest for the
 * original session and checks revocation.
 */
export type RemoteSessionRPC = {
    bytesBase64?:      string;
    command?:          CommandEnvelope;
    header:            FrameHeader;
    kind:              RemoteSessionRPCKind;
    origin:            RemoteRoundRef;
    originalRequestId: string;
    parameterDigest:   string;
    sequence?:         number;
    tokenDigest?:      string;
    via:               Via;
}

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

export type RemoteSessionRPCKind = "execution.rpc";

/**
 * Stable across reconnects. The role identifies the owning world, execution identifies the
 * running instance, and tree and round identify this occurrence.
 */
export type RemoteRoundRef = {
    execution: InstanceAddress;
    round:     RoundRef;
    tree:      TreeRef;
}

export type Via = "mcp" | "cli";

/**
 * Receipt-only request by the paired executor on the current connection. Read by original
 * round, tree and request ID, then compare the stored digest. A lookup never dispatches a
 * command. The executor retains only the original receipt identity after losing a reply.
 */
export type RemoteSessionRPCLookup = {
    header:            FrameHeader;
    kind:              RemoteSessionRPCLookupKind;
    origin:            RemoteRoundRef;
    originalRequestId: string;
    parameterDigest:   string;
}

export type RemoteSessionRPCLookupKind = "execution.rpcLookup";

/**
 * Local evidence of one RPC. A new offline call finishes immediately. A possibly sent call
 * retains its original identity for a receipt lookup.
 */
export type RemoteRPCOutcome = {
    code?:             ErrorCode;
    origin:            RemoteRoundRef;
    originalRequestId: string;
    parameterDigest:   string;
    replyBase64?:      string;
    state:             RemoteRPCOutcomeState;
}

/**
 * Error codes returned in FailedReceipt. 【待产品定】CONSTRAINT_REJECTED：所属组织的约束插件拒绝了当前操作，携带插件 ID
 * 与原因；CONSTRAINT_UNAVAILABLE：所属组织的约束插件不可用或检查出错，操作未执行。
 */
export type ErrorCode = "HOST_OFFLINE" | "EFFECT_UNKNOWN" | "NOT_FOUND";

export type RemoteRPCOutcomeState = "notSent" | "needsReconciliation" | "replied" | "notReceived";

/**
 * Echo the live call or lookup header in reverse. Only a lookup can return notReceived,
 * after the host has established absence of the original request. An unfinished request or
 * an unavailable receipt store does not establish absence.
 */
export type RemoteSessionRPCReply = {
    header:  FrameHeader;
    kind:    RemoteSessionRPCReplyKind;
    outcome: OutcomeClass;
}

export type RemoteSessionRPCReplyKind = "execution.rpcReply";

/**
 * Local evidence of one RPC. A new offline call finishes immediately. A possibly sent call
 * retains its original identity for a receipt lookup.
 */
export type OutcomeClass = {
    code?:             ErrorCode;
    origin:            RemoteRoundRef;
    originalRequestId: string;
    parameterDigest:   string;
    replyBase64?:      string;
    state:             OutcomeState;
}

export type OutcomeState = "replied" | "notReceived";

export type SelectAgentParams = {
    agent:               AgentRef;
    carryContext?:       boolean;
    loginRef?:           string;
    model?:              null | string;
    occupancyGeneration: number;
    /**
     * The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
     * Agent starts in its usual setup and RawDesk answers its permission questions.
     */
    permissionMode?: null | string;
    /**
     * Reasoning effort for the selected model; null selects the vendor default.
     */
    reasoningEffort?: null | string;
    scope:            ExecutionScope;
}

export type AgentRef = {
    driverId:  string;
    execution: InstanceAddress;
}

export type AgentBinding = {
    agent:               AgentRef;
    handoffId?:          string;
    model?:              null | string;
    occupancyGeneration: number;
    /**
     * The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
     * Agent starts in its usual setup and RawDesk answers its permission questions.
     */
    permissionMode?: null | string;
    /**
     * Reasoning effort for the selected model; null selects the vendor default.
     */
    reasoningEffort?: null | string;
    role:             RoleAddress;
    scope:            ExecutionScope;
    version:          number;
}

export type AgentSelectionReceipt = {
    handoffId?:          string;
    occupancyGeneration: number;
    role:                RoleAddress;
    sessionId?:          string;
    state:               AgentSelectionReceiptState;
}

export type AgentSelectionReceiptState = "selected" | "active" | "pendingHandoff";

export type AgentLoginParams = {
    agent:       AgentRef;
    deviceCode?: boolean;
    flowId?:     string;
    loginRef?:   string;
}

export type AgentLoginFlow = {
    flowId:    string;
    status:    Status;
    url?:      string;
    userCode?: string;
}

export type Status = "pending" | "completed" | "failed";

/**
 * Run directly in the owner's interactive terminal on this execution instance. No login
 * output passes through the engine.
 */
export type AgentLoginLaunch = {
    args:       string[];
    cwd:        string;
    env:        { [key: string]: string };
    executable: string;
    execution:  InstanceAddress;
}

export type AgentScanTime = {
    scannedAtMs: number;
}

export type LocalAgentList = {
    agents:      LocalAgent[];
    catalog?:    AgentStatus[];
    registered:  RegisteredAccount[];
    scannedAtMs: number;
}

export type LocalAgent = {
    authenticated?: boolean;
    configDir:      string;
    driverVersion?: string;
    executable:     string;
    name:           string;
    observation?:   AccountState;
    reason?:        string;
    registration:   AccountRegistration;
    state:          LocalAgentState;
    version?:       string;
}

/**
 * Reference to the official configuration on its device. Identity evidence may link a
 * verified account, while aliases without evidence remain separate.
 */
export type AccountRegistration = {
    authMode:             AuthMode;
    configRef:            string;
    driverId:             string;
    execution:            InstanceAddress;
    identityEvidenceRef?: string;
}

export type AuthMode = "subscription" | "apiKey";

export type LocalAgentState = "available" | "loginRequired" | "exhausted" | "unknown" | "unavailable";

export type AgentStatus = {
    agent:            AgentRef;
    authenticated?:   boolean;
    defaultLoginRef?: string;
    installed:        boolean;
    logins:           AgentLoginStatus[];
    models?:          AgentModelTable;
    name:             string;
    reason?:          string;
    state:            AgentStatusState;
    version?:         string;
}

export type AgentLoginStatus = {
    authenticated?: boolean;
    authMode:       AuthMode;
    email?:         string;
    loginRef:       string;
    placements?:    Placement[];
    resetCredits?:  AgentResetCredits;
    resetsAt?:      { [key: string]: string };
    state:          AccountState;
}

export type Placement = {
    role:  RoleAddress;
    scope: ExecutionScope;
}

export type AgentResetCredits = {
    availableCount: number;
    nextCreditId?:  string;
    nextExpiresAt?: string;
    options?:       Option[];
}

export type Option = {
    availableCount: number;
    creditId:       string;
    expiresAt?:     string;
    kind:           OptionKind;
}

export type OptionKind = "session" | "weekly" | "fable" | "full";

/**
 * The Agent's model list for the default login on this device. unavailable carries no
 * models and says why. A listed table whose latest refresh failed for the same login and
 * version is kept with stale and the failure reason; observedAtMs stays the time of the
 * last successful listing.
 */
export type AgentModelTable = {
    executableVersion?: string;
    models:             AgentModel[];
    observedAtMs?:      number;
    /**
     * The permission modes this Agent offers, in its own order.
     */
    permissionModes?: AgentPermissionMode[];
    reason?:          AgentModelTableReason;
    sourceRef?:       string;
    stale?:           boolean;
    state:            AgentModelTableState;
}

/**
 * One model as this Agent reports it. model is the exact identifier a role stores; aliases
 * are other names the Agent accepts for it. Fields the Agent did not report are absent.
 */
export type AgentModel = {
    aliases?:       string[];
    contextWindow?: number;
    defaultEffort?: string;
    description?:   string;
    displayName?:   string;
    efforts:        string[];
    isDefault?:     boolean;
    model:          string;
}

/**
 * One permission mode as this Agent names it. mode is the identifier a role stores. asks:
 * in this mode the Agent asks before some actions, and RawDesk puts those questions to the
 * owner. isDefault marks the mode the Agent starts in when none is chosen.
 */
export type AgentPermissionMode = {
    asks:         boolean;
    description?: string;
    displayName?: string;
    isDefault?:   boolean;
    mode:         string;
}

export type AgentModelTableReason = "notInstalled" | "loginRequired" | "notObserved" | "probeFailed";

export type AgentModelTableState = "listed" | "unavailable";

export type AgentStatusState = "available" | "loginRequired" | "exhausted" | "cooldown" | "unknown" | "unavailable";

export type RegisteredAccount = {
    accountRef:   string;
    registration: AccountRegistration;
    version:      number;
}

export type AgentListParams = {
    view?: AgentListParamsView;
}

export type AgentListParamsView = "agents";

export type AgentBindingsParams = {
    scope?: ExecutionScope;
    view?:  AgentBindingsParamsView;
}

export type AgentBindingsParamsView = "agents" | "desktop";

export type AgentBindings = {
    roles: RoleAgentBinding[];
}

export type RoleAgentBinding = {
    agent?:         AgentRef;
    bindingVersion: number;
    displayName:    string;
    /**
     * Only in the local owner's desktop view, together with the displayed Agent and model.
     */
    loginRef?:           string;
    model?:              null | string;
    occupancyGeneration: number;
    /**
     * The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
     * Agent starts in its usual setup and RawDesk answers its permission questions.
     */
    permissionMode?: null | string;
    /**
     * Reasoning effort for the selected model; null selects the vendor default.
     */
    reasoningEffort?: null | string;
    role:             RoleAddress;
    scope:            ExecutionScope;
    selection?:       HarnessSelection;
    source:           Source;
}

export type Source = "missing" | "legacy" | "explicit" | "unavailable" | "suspectedIdentityChange";

export type AccountSettingsChange = {
    action:    Action;
    driverId?: DriverID;
    enabled?:  boolean;
    id?:       string;
    ids?:      string[];
    paused?:   boolean;
}

export type Action = "automatic" | "order" | "pause" | "saveAgy" | "selectAgy" | "deleteAgy";

export type DriverID = "codex" | "claude" | "agy";

export type AccountSettings = {
    accounts:                  SwitchAccount[];
    automaticAccountSwitching: boolean;
}

/**
 * For Claude and Codex id is agents.list loginRef. Saved agy ids select one shared login.
 * Usage carries its own observation time.
 */
export type SwitchAccount = {
    configRef?: string;
    current?:   boolean;
    driverId:   DriverID;
    email?:     string;
    id:         string;
    paused:     boolean;
    usage?:     AccountState;
}

export type AgentLoginResult = AgentLoginLaunch | AgentLoginFlow;
