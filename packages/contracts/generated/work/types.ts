// Generated from packages/contracts/schema/work.json by scripts/gen-contracts.mjs. Do not edit.

/**
 * Submit to the local role. dispatch.offeredTo is the full address of the other world's
 * role.
 */
export type PeerDispatchParams = {
    attachments?: ScopedArtifactRef[];
    dispatch:     DispatchClass;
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

export type DispatchClass = {
    body:           string;
    causeId?:       string;
    conversationId: string;
    groupId?:       string;
    messageId:      string;
    offeredTo:      RoleAddress;
    relationId?:    string;
    scope?:         ScopeKind;
    scopeId?:       string;
    workspace:      WorkspaceRef;
    worldId?:       string;
}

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
 * File locally against the referenced original. Compare delivery.assignmentId, the
 * authenticated assignee and the origin ownership version before queuing its return.
 */
export type PeerDeliverParams = {
    attachments?: ScopedArtifactRef[];
    delivery:     DeliverParams;
    original:     RemoteAssignmentRef;
}

/**
 * The receiver loads the original return mailbox and registered artifact versions. Use
 * reported for the author's commit, tests or PR. Older text-only deliveries are also
 * readable. Deliver as the current assignee or, before claim, the addressed role. Withdrawn
 * and misaddressed submissions fail at assignment.assignee.
 */
export type DeliverParams = {
    artifacts:         ArtifactVersionRef[];
    assignmentId:      string;
    attachments?:      ScopedArtifactRef[];
    body:              string;
    claimVersion?:     number;
    messageId:         string;
    replyToMessageId?: string;
    reported?:         ReportedWork;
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
 * The origin mailbox identifies the issuing world, role and group conversation. Keep this
 * ownership version and its participants when the origin is offline.
 */
export type RemoteAssignmentRef = {
    assignee:         RoleAddress;
    assignmentId:     string;
    origin:           MailboxRef;
    ownershipVersion: number;
    participants:     [RoleAddress, ...RoleAddress[]];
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

/**
 * Return bytes with the supplied digest from the original execution workspace. A saved
 * revision also pins its historical identity and version.
 */
export type RegisterExecutionFileParams = {
    assignmentId:  string;
    executionFile: ExecutionFileClass;
}

/**
 * A readable immutable revision on its holder. File and volume identifiers are lossless
 * strings.
 */
export type ExecutionFileClass = {
    digest:    string;
    identity?: FileIdentity;
    location:  WorkspaceLocation;
    version?:  number;
}

export type FileIdentity = {
    fileId:   string;
    volumeId: string;
}

/**
 * A path under a registered root on exactly this holding instance. The holder resolves and
 * authorizes the actual object.
 */
export type WorkspaceLocation = {
    holder:       InstanceAddress;
    relativePath: string;
    rootId:       string;
}

/**
 * Register only after the receiver verifies a locally durable copy or independently
 * readable reference for this exact version.
 */
export type RegisterReceivedArtifactParams = {
    transfer: ChunkManifest;
}

/**
 * One upload identifies this exact scope, immutable asset, total byte length and ordered
 * partition. Each block and the entire version have independent SHA-256 digests. A
 * zero-byte asset has no blocks.
 */
export type ChunkManifest = {
    asset:      ScopedArtifactRef;
    byteLength: number;
    chunks:     ChunkRef[];
    uploadId:   string;
}

export type ChunkRef = {
    digest: string;
    length: number;
    offset: number;
}

export type ReadPeerArtifactParams = {
    asset:   ScopedArtifactRef;
    length?: number;
    /**
     * Defaults to stream. A path request uses the authenticated vendor session on the running
     * machine.
     */
    mode?:   Mode;
    offset?: number;
}

/**
 * Defaults to stream. A path request uses the authenticated vendor session on the running
 * machine.
 */
export type Mode = "stream" | "path";

/**
 * byteLength is the total size of the immutable asset. digest is the SHA-256 of the actual
 * bytes in [offset, nextOffset). asset.version.digest covers the entire asset.
 */
export type PeerArtifactChunk = {
    asset:                  ScopedArtifactRef;
    byteLength:             number;
    bytesBase64:            string;
    complete:               boolean;
    digest:                 string;
    nextOffset:             number;
    offset:                 number;
    pathUnavailableReason?: string;
    readOnlyCopy?:          ReadOnlyArtifactCopy;
}

/**
 * Read-only path on the running machine for the authenticated session. leaseId identifies
 * its cleanup on expiry or revocation.
 */
export type ReadOnlyArtifactCopy = {
    expiresAtMs: number;
    leaseId:     string;
    path:        string;
}

export type OccupancyStatusesParams = {
    roleIds: [string, ...string[]];
}

export type OccupancyStatuses = {
    statuses: OccupancyStatus[];
}

export type OccupancyStatus = {
    attempt?:       RoundAttempt;
    commitSequence: number;
    handoff?:       HandoffStatus;
    /**
     * The MCP servers the role's session actually has besides RawDesk's own rawdesk, as its
     * driver reported them when the role's latest round opened. Left out before any driver
     * reported them.
     */
    mcpServers?:          MCPConnection[];
    occupancyGeneration?: number;
    paused:               boolean;
    role:                 RoleAddress;
    summaryHandoff?:      SummaryHandoffStatus;
}

export type RoundAttempt = {
    binding:           RoundBinding;
    inputState?:       InputState;
    state:             AttemptState;
    terminalSourceId?: string;
    tree?:             TreeRef;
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

export type InputState = "intentRecorded" | "possiblySent" | "vendorAccepted" | "consumed";

export type AttemptState = "starting" | "inRound" | "waitingOwner" | "waitingCondition" | "idle" | "released" | "paused" | "terminated" | "needsReconciliation";

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
}

export type HandoffStatus = {
    blockers:  LiveResource[];
    positions: StreamPosition[];
    session:   HostSession;
    state:     HandoffState;
    target:    VendorRoundRef;
}

export type LiveResource = {
    child?:    SubagentRef;
    kind:      KindEnum;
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

export type KindEnum = "tool" | "subagent" | "approval" | "queuedInput" | "unknownWrite";

export type BlockerState = "live" | "unconfirmed";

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
 * The hosting process launch and original vendor process instance are independent of the
 * engine connection.
 */
export type HostSession = {
    driverLaunchId:   string;
    tree:             TreeRef;
    vendorInstanceId: string;
}

export type HandoffState = "active" | "released" | "pendingRecovery" | "blocked";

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
     * none; notApproved: the server names a credential, and the owner has not saved it with
     * mcp.setServer as it now stands (a role added or changed it); notGranted: the role's
     * execution scope has no grant for a credential of the server on this computer;
     * credentialUnavailable: granted, but its value could not be read; grantChanged: the grant
     * changed after the round was prepared; unsafeValue: a setting holds ${, which an Agent
     * program would replace with one of its own environment variables; commandNotFound: the
     * command is not found on the computer that runs the role; cannotDisable: a vendor global
     * server RawDesk cannot turn off.
     */
    reason?: Reason;
    source:  Source;
    state:   MCPServerState;
}

/**
 * noCredentials: the server names a credential, and the role's execution scope carries
 * none; notApproved: the server names a credential, and the owner has not saved it with
 * mcp.setServer as it now stands (a role added or changed it); notGranted: the role's
 * execution scope has no grant for a credential of the server on this computer;
 * credentialUnavailable: granted, but its value could not be read; grantChanged: the grant
 * changed after the round was prepared; unsafeValue: a setting holds ${, which an Agent
 * program would replace with one of its own environment variables; commandNotFound: the
 * command is not found on the computer that runs the role; cannotDisable: a vendor global
 * server RawDesk cannot turn off.
 */
export type Reason = "noCredentials" | "notApproved" | "notGranted" | "credentialUnavailable" | "grantChanged" | "unsafeValue" | "commandNotFound" | "cannotDisable";

export type Source = "role" | "vendorGlobal";

export type MCPServerState = "connected" | "pending" | "failed" | "submitted" | "unknown" | "notConnected";

/**
 * waiting: the original round has not ended. opening: the summary round is being prepared.
 * writing: the outgoing Agent is writing. ready: the summary is stored and fits the
 * successor. applied and failed are read by handoffId after the handoff closed.
 */
export type SummaryHandoffStatus = {
    handoffId:            string;
    occupancyGeneration?: number;
    phase:                Phase;
    reason?:              SummaryHandoffFailure;
}

export type Phase = "waiting" | "opening" | "writing" | "ready" | "applied" | "failed";

/**
 * sessionNotEstablished: the original session was never established. sessionUnavailable:
 * the original session cannot be continued. accountOffline: the account went offline.
 * waitTimeout: the original round did not end in time. writingTimeout: the summary was not
 * written in time. interrupted: the summary round was interrupted. emptyReply: the reply
 * was empty. capacityUnknown: no evidence of the successor's capacity. inputTooLarge: the
 * summary exceeds the successor's capacity. roundFailed: another open or vendor failure;
 * read the original round for details.
 */
export type SummaryHandoffFailure = "sessionNotEstablished" | "sessionUnavailable" | "accountOffline" | "waitTimeout" | "writingTimeout" | "interrupted" | "emptyReply" | "capacityUnknown" | "inputTooLarge" | "roundFailed";

export type WorkerListParams = {
    activeOnly?:     boolean;
    cursor?:         string;
    includeRoleIds?: string[];
}

export type WorkerList = {
    position: SnapshotPosition;
    workers:  WorkerView[];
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
 * An active worker exposes its current placement even before its first round.
 * occupancyGeneration comes from occupancy.current, independently of any attempt. Older
 * snapshots may omit it on the nested occupancy status.
 */
export type WorkerView = {
    conversationId:       string;
    displayName:          string;
    occupancy:            OccupancyStatus;
    occupancyGeneration?: number;
    worker:               Worker;
}

/**
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type Worker = {
    archived:      boolean;
    baseRoleId:    string;
    commandId:     string;
    initiatorRole: RoleAddress;
    role:          RoleAddress;
    scope:         ScopeKind;
    scopeId?:      string;
    version:       number;
    worldId:       string;
}

export type SpawnWorkerParams = {
    baseRoleId:  string;
    deviceId?:   string;
    displayName: string;
}

export type DelegateParams = {
    /**
     * Optional base role ID for a created temporary role. Defaults to the initiator's
     * defaultHelperRoleId.
     */
    baseRoleId?: string;
    /**
     * Your local source assignment. Reuse its authorized directory unless workspace is explicit.
     */
    parentAssignmentId?: string;
    /**
     * Optional observed version of parentAssignmentId.
     */
    parentVersion?: number;
    /**
     * The task the recipient role receives.
     */
    prompt: string;
    /**
     * Require this child's current acceptance before handing in the parent, including text-only
     * hand-ins. Requires parentAssignmentId.
     */
    requireReview?: boolean;
    /**
     * Short title. Names a temporary role created for it and heads the dispatch.
     */
    task: string;
    /**
     * An existing role ID in this world. Omit to create a temporary role.
     */
    to?: string;
    /**
     * Optional current organization object version of the recipient specified by to.
     */
    toVersion?: number;
    workspace?: WorkspaceRef;
}

export type DelegateResult = {
    assignmentId:        string;
    claimed:             boolean;
    conversationId:      string;
    created:             boolean;
    displayName:         string;
    parentAssignmentId?: string;
    reason?:             string;
    reasonCode?:         RoleNotReadyReason;
    requireReview?:      boolean;
    retryAtMs?:          number;
    worker:              RoleAddress;
    workspace?:          WorkspaceRef;
    workspaceSource?:    WorkspaceSource;
}

export type RoleNotReadyReason = "notConnected" | "agentUnavailable" | "loginRequired" | "quotaExhausted" | "rateLimited" | "workspaceUnavailable" | "startFailed";

export type WorkspaceSource = "explicit" | "parent" | "default";

/**
 * An omitted occupancyGeneration means the worker's current seat.
 */
export type CloseWorkerParams = {
    occupancyGeneration?: number;
}

/**
 * Version zero means new rounds have never been paused for this role. Mail, running work
 * and child roles keep their own state.
 */
export type DispatchStatus = {
    paused:  boolean;
    role:    RoleAddress;
    version: number;
}

export type RoleControlParams = {
}

export type AssignmentListParams = {
    /**
     * Local owner only. Return just the latest matching id and an empty assignments array.
     */
    latestOnly?: boolean;
}

export type AssignmentList = {
    assignments:         Assignment[];
    latestAssignmentId?: string;
    position:            SnapshotPosition;
}

/**
 * The original role and message fix the return mailbox. The writer row version controls
 * conditional changes. Memory identifies this dispatch by the origin role’s holding
 * instance and assignmentId.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type Assignment = {
    assignmentId:      string;
    dispatchCommandId: string;
    groupId?:          string;
    offeredTo?:        RoleAddress;
    origin:            MailboxRef;
    relationId?:       string;
    scope:             ScopeKind;
    scopeId?:          string;
    workspace:         WorkspaceRef;
    worldId:           string;
}

export type AssignmentRevisionParams = {
    assignmentIds: [string, ...string[]];
}

export type AssignmentRevisions = {
    revisions: AssignmentRevision[];
}

export type AssignmentRevision = {
    acceptedDeliveryId?: string;
    assignmentId:        string;
    progressVersion?:    number;
    queueVersion?:       number;
    stateVersion:        number;
    version:             number;
}

export type AssignmentView = {
    actions?:            AssignmentAction[];
    assignment:          Assignment;
    attachments?:        ScopedArtifactRef[];
    claim?:              AssignmentClaim;
    deliveries:          DeliveryView[];
    dependencyReview?:   DependencyReview;
    graph?:              TodoGraph;
    lastDelivery?:       LastDelivery;
    lastRework?:         LastRework;
    parentAssignmentId?: string;
    progressVersion?:    number;
    queueVersion?:       number;
    reason?:             string;
    reasonCode?:         RoleNotReadyReason;
    recordId?:           string;
    remoteOriginal?:     RemoteAssignmentRef;
    requireReview?:      boolean;
    retryAtMs?:          number;
    state?:              AssignmentState;
    todos?:              Todo[];
    version:             number;
    worktrees:           Worktree[];
}

export type AssignmentAction = {
    actionId:     string;
    actor:        MessageAuthor;
    assignmentId: string;
    fromRole?:    RoleAddress;
    kind:         AssignmentActionKind;
    reason:       string;
    receipt:      ReceiptRef;
    stateVersion: number;
    toRole?:      RoleAddress;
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

/**
 * Preserve the public TS and Rust name Kind for MessageAuthor.kind during generation.
 */
export type Kind = "owner" | "role" | "system";

export type AssignmentActionKind = "transfer" | "withdraw";

/**
 * The original command receipt on this world writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

/**
 * One claim per assignment. claimVersion is the assignment version committed by the winning
 * conditional write.
 */
export type AssignmentClaim = {
    assignmentId: string;
    claimant:     AssignmentParticipant;
    claimVersion: number;
    commandId:    string;
}

/**
 * The target role and its current occupancy generation. Include the original round only
 * when the role itself invokes the operation in that round.
 */
export type AssignmentParticipant = {
    occupancyGeneration: number;
    role:                RoleAddress;
    round?:              RoundRef;
}

/**
 * recordId is the memory.graph starting record once its committed source has been collected.
 */
export type DeliveryView = {
    artifacts:     ArtifactVersion[];
    delivery:      Delivery;
    message?:      Message;
    recordId?:     string;
    remoteSource?: RemoteDeliverySource;
}

/**
 * Content and provenance as registered by the holder, independently of the lifetime of the
 * worker and checkout.
 */
export type ArtifactVersion = {
    assignmentId: string;
    byteLength:   number;
    commit:       string;
    contentRef:   string;
    pullRequest?: PullRequestRef;
    ref:          ArtifactVersionRef;
    tests:        TestResult[];
    worktreeId:   string;
}

/**
 * sender identifies the addressed role. initiator is the authenticated author of the
 * delivery message in the dispatching role’s original mailbox. The delivery and the mail
 * carry the assignment as their cause. An optional claimVersion refers to the recorded
 * claim. Resolve the original record by the mailbox’s holding instance and deliveryId.
 */
export type Delivery = {
    artifacts:     ArtifactVersionRef[];
    assignmentId:  string;
    claimVersion?: number;
    commandId:     string;
    deliveryId:    string;
    initiator:     MessageAuthor;
    mail:          MailboxRef;
    reported?:     ReportedWork;
    sender:        AssignmentParticipant;
    stateVersion?: number;
}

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

/**
 * Only explicitly required dependencies. Ready before hand-in. Verified when the same
 * accepted revisions still back this hand-in. Independent of the review of this hand-in.
 */
export type DependencyReview = {
    accepted:  number;
    receipts?: DependencyReceipt[];
    required:  number;
    status:    DependencyReviewStatus;
}

export type DependencyReceipt = {
    acceptanceId: string;
    assignmentId: string;
    deliveryId:   string;
    stateVersion: number;
    version:      number;
}

export type DependencyReviewStatus = "pending" | "ready" | "verified" | "changed";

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

export type LastDelivery = {
    /**
     * A visible hand-in at the current revision came from a different role. Historical review
     * is unchanged.
     */
    assigneeMismatch?: boolean;
    assignmentVersion: number;
    /**
     * Zero-based positions in the assignment's readable attachments for this delivery only.
     * Omitted when unavailable.
     */
    attachmentIndexes?: number[];
    deliveryId:         string;
    /**
     * Review of this exact delivery at the current assignment and ownership versions.
     * Independent of claim status.
     */
    review?: Review;
    /**
     * Engine-verified source acceptances at hand-in. All indexes refer to readable parent
     * attachments. Registered after a return does not imply file creation time.
     */
    sourceReviews?: SourceReview[];
    stateVersion:   number;
}

/**
 * Review of this exact delivery at the current assignment and ownership versions.
 * Independent of claim status.
 */
export type Review = "pending" | "accepted" | "returned" | "superseded";

export type SourceReview = {
    acceptanceId:              string;
    acceptedAttachmentIndexes: number[];
    assignmentId:              string;
    attachmentIndexes:         number[];
    claimed:                   boolean;
    deliveryId:                string;
    rework?:                   SourceRework;
}

export type SourceRework = {
    assignmentVersion: number;
    /**
     * Delivery returned for rework.
     */
    deliveryId:                string;
    previousAttachmentIndexes: number[];
    registeredAfterIndexes:    number[];
}

export type LastRework = {
    assignmentVersion: number;
    deliveryId:        string;
    messageId:         string;
}

/**
 * Current ownership. The first winning claim and the original return mailbox remain
 * separate immutable evidence.
 */
export type AssignmentState = {
    assignee?:    RoleAddress;
    assignmentId: string;
    status:       AssignmentStateStatus;
    version:      number;
}

export type AssignmentStateStatus = "offered" | "claimed" | "withdrawn";

/**
 * The caller supplies the display status and any acceptance criteria.
 */
export type Todo = {
    acceptance?:  string;
    artifacts?:   ArtifactVersionRef[];
    assignmentId: string;
    blocker?:     string;
    nextStep?:    string;
    priority?:    string;
    source?:      MailboxRef;
    status:       string;
    title:        string;
    todoId:       string;
}

/**
 * The holder resolves both references and records the checked-out base and file identities.
 * A released checkout remains referencable.
 */
export type Worktree = {
    assignmentId?: string;
    baseCommit:    string;
    checkout:      ResolvedWorkspace;
    holder:        InstanceAddress;
    repository:    ResolvedWorkspace;
    state:         WorktreeState;
    version:       number;
    worker:        RoleAddress;
    worktreeId:    string;
}

/**
 * The workspace holder returns volume and file identifiers as lossless strings after
 * resolving the reference locally.
 */
export type ResolvedWorkspace = {
    fileId:    string;
    volumeId:  string;
    workspace: WorkspaceRef;
}

export type WorktreeState = "active" | "released";

export type AssignmentKey = {
    assignmentId: string;
}

export type ReworkParams = {
    assignmentId: string;
    body:         string;
    messageId:    string;
}

export type CreateWorktreeParams = {
    assignmentId?: string;
    baseRevision:  string;
    branch?:       string;
    checkout:      WorkspaceRef;
    repository:    WorkspaceRef;
}

export type WorktreeKey = {
    worktreeId: string;
}

export type RegisterArtifactParams = {
    artifactId?:  string;
    assignmentId: string;
    commit:       string;
    file:         WorkspaceRef;
    pullRequest?: PullRequestRef;
    tests:        TestResult[];
    worktreeId:   string;
}

export type ReadArtifactParams = {
    length?: number;
    offset?: number;
    ref:     ArtifactVersionRef;
}

export type ArtifactChunk = {
    artifact:    ArtifactVersion;
    bytesBase64: string;
    complete:    boolean;
    nextOffset?: number;
    offset:      number;
}

/**
 * Receiver-side binding of a role credential to its session, executing device and proxy.
 * Only the digest is stored.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type SessionToken = {
    execution:           InstanceAddress;
    occupancyGeneration: number;
    revoked:             boolean;
    role:                RoleAddress;
    scope:               ScopeKind;
    scopeId?:            string;
    sessionId:           string;
    tokenDigest:         string;
    tree:                TreeRef;
    worldId:             string;
}

/**
 * directory identifies the opened list target or find root, including an empty directory.
 * When present, revision pins that directory's location and identity on its holder and
 * includes the verified commit for a Git checkout.
 */
export type WorkspaceListing = {
    directory: FileIdentity;
    entries:   WorkspaceEntry[];
    position:  SnapshotPosition;
    revision?: WorkspaceRevision;
}

export type WorkspaceEntry = {
    entryKind:    EntryKind;
    identity:     FileIdentity;
    location:     WorkspaceLocation;
    matchedText?: string;
}

export type EntryKind = "file" | "directory";

/**
 * The holder pins the location and directory identity, records the exact verified commit
 * for a Git checkout, and assigns a holder-local, monotonically increasing version of at
 * least 1. The holder persists issued revisions and their pinned identities across
 * restarts. A revision records what the holder pinned at issuance. The directory contents
 * can change afterward.
 */
export type WorkspaceRevision = {
    commit?:  string;
    location: WorkspaceLocation;
    version:  number;
}

export type ListWorkspaceParams = {
    cursor?:      string;
    holder:       InstanceAddress;
    relativePath: string;
    rootId:       string;
}

export type FindWorkspaceParams = {
    cursor?: string;
    match:   Match;
    query:   string;
    under:   WorkspaceLocation;
}

export type Match = "name" | "content";

/**
 * Read the current file at location, or the exact revision returned by a read, write or
 * conflict.
 */
export type ReadWorkspaceParams = {
    location?: WorkspaceLocation;
    revision?: WorkspaceFileVersion;
}

/**
 * A readable immutable revision on its holder. File and volume identifiers are lossless
 * strings.
 */
export type WorkspaceFileVersion = {
    digest:   string;
    identity: FileIdentity;
    location: WorkspaceLocation;
    version:  number;
}

/**
 * parent is the opened parent directory of revision.location, as observed with the file
 * revision.
 */
export type WorkspaceFileContents = {
    bytesBase64: string;
    parent:      FileIdentity;
    revision:    WorkspaceFileVersion;
}

/**
 * The command ID identifies the write. The holder verifies the opened parent and final name
 * before creating or replacing. Replacement also checks the observed file identity and
 * revision.
 */
export type WriteWorkspaceParams = {
    base?:        WorkspaceFileVersion;
    bytesBase64?: string;
    location:     WorkspaceLocation;
    parent:       FileIdentity;
    upload?:      ChunkManifest;
    writeMode:    WriteMode;
}

export type WriteMode = "create" | "replace";

/**
 * A conflict returns both durable readable versions. Unknown retains the original action
 * for reconciliation.
 */
export type WorkspaceWriteReceipt = {
    commandId: string;
    current?:  WorkspaceFileVersion;
    proposed?: WorkspaceFileVersion;
    reason?:   string;
    state:     WorkspaceWriteReceiptState;
}

export type WorkspaceWriteReceiptState = "written" | "conflict" | "unknown";

export type WorkspaceDiff = {
    commits?: CommitComparison;
    files?:   FileComparison;
    patch:    string;
}

export type CommitComparison = {
    baseCommit: string;
    headCommit: string;
    repository: WorkspaceLocation;
}

export type FileComparison = {
    after:  WorkspaceFileVersion;
    before: WorkspaceFileVersion;
}

/**
 * Explicit copy from the pinned source to destination. The source holder validates source
 * against its persisted issuance record. Replaying the same commandId with the same
 * parameters refers to the original transfer without starting a second copy. A Git commit
 * carries its objects plus only the selected working changes. An omitted
 * expectedTargetCommit permits creation of the destination ref only.
 */
export type TransferWorkspaceParams = {
    destination:           WorkspaceLocation;
    expectedTargetCommit?: string;
    files:                 WorkspaceFileVersion[];
    removedPaths?:         string[];
    source:                WorkspaceRevision;
    targetRef?:            string;
}

/**
 * When present, revision pins the repository checkout on its holder and includes its exact
 * verified commit.
 */
export type WorkspaceCommitGraph = {
    commits:    WorkspaceCommit[];
    position:   SnapshotPosition;
    repository: WorkspaceLocation;
    revision?:  WorkspaceRevision;
}

export type WorkspaceCommit = {
    commit:  string;
    parents: string[];
    refs:    string[];
}
