// Generated from packages/contracts/schema/tree.json by scripts/gen-contracts.mjs. Do not edit.

export type TreeChallenge = {
    challenge: string;
    header:    FrameHeader;
    kind:      TreeChallengeKind;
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

export type TreeChallengeKind = "tree.challenge";

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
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
    kind:                TreeIdentityReportKind;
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

export type RoleAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
    roleId:     string;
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

export type TreeIdentityReportKind = "tree.identity";

/**
 * Only a durable contiguous prefix may be acknowledged. The enclosing frame fixes the tree
 * and connection generations.
 */
export type StreamPosition = {
    consumer:          Consumer;
    contiguousThrough: number;
    gaps:              SequenceGap[];
    stream:            StreamPositionStream;
}

export type Consumer = "engine" | "driverHost" | "archive";

/**
 * Inclusive missing sequence interval beyond the durable contiguous position.
 */
export type SequenceGap = {
    first: number;
    last:  number;
}

export type StreamPositionStream = "rawOutput" | "mcpRequest";

export type TreeStop = {
    header: FrameHeader;
    kind:   TreeStopKind;
    round:  RoundRef;
    tree:   TreeRef;
}

export type TreeStopKind = "tree.stop";

/**
 * Write the interrupt record for this round to the CLI's stdin, using header.requestId as
 * its vendor request ID.
 */
export type TreeInterrupt = {
    header: FrameHeader;
    kind:   TreeInterruptKind;
    round:  RoundRef;
    tree:   TreeRef;
}

export type TreeInterruptKind = "tree.interrupt";

/**
 * The OS control response and durable round termination are independent facts.
 */
export type TreeControlReceipt = {
    header:    FrameHeader;
    kind:      TreeControlReceiptKind;
    outcome:   Outcome;
    persisted: boolean;
    round:     RoundRef;
    tree:      TreeRef;
}

export type TreeControlReceiptKind = "tree.controlReceipt";

export type Outcome = "osAcknowledged" | "unconfirmed";

export type TreeInput = {
    bytesBase64: string;
    /**
     * More bytes of this stdin record follow on the same input connection. Publish only the
     * complete record.
     */
    continued?: boolean;
    header:     FrameHeader;
    kind:       TreeInputKind;
    tree:       TreeRef;
}

export type TreeInputKind = "tree.stdin";

/**
 * Raw bytes. continued means another fragment follows. The tree assigns the sequence
 * independently of the consumer.
 */
export type TreeOutput = {
    bytesBase64: string;
    continued:   boolean;
    header:      FrameHeader;
    kind:        TreeOutputKind;
    sequence:    number;
    stream:      TreeOutputStream;
    tree:        TreeRef;
}

export type TreeOutputKind = "tree.output";

export type TreeOutputStream = "stdout" | "stderr";

export type StreamACK = {
    header:   FrameHeader;
    kind:     StreamACKKind;
    position: StreamPosition;
    tree:     TreeRef;
}

export type StreamACKKind = "tree.ack";

/**
 * Opaque MCP bytes. The original command ID is derived from the proxy identity and request
 * sequence and is echoed in the reply.
 */
export type MCPRequest = {
    bytesBase64: string;
    commandId:   string;
    header:      FrameHeader;
    kind:        MCPRequestKind;
    sequence:    number;
    tree:        TreeRef;
}

export type MCPRequestKind = "tree.mcpRequest";

/**
 * Opaque MCP bytes. The original command ID is derived from the proxy identity and request
 * sequence and is echoed in the reply.
 */
export type MCPReply = {
    bytesBase64: string;
    commandId:   string;
    header:      FrameHeader;
    kind:        MCPReplyKind;
    sequence:    number;
    tree:        TreeRef;
}

export type MCPReplyKind = "tree.mcpReply";

/**
 * A session-scoped handle to a registered endpoint or file template. The trusted host
 * resolves its address, method and encoding.
 */
export type ManagedEndpoint = {
    endpointId: string;
    transport:  Transport;
}

export type Transport = "stdio" | "loopbackHttp" | "sse" | "unixSocket" | "namedPipe" | "sessionFile" | "sdkCallback";

/**
 * A received record from a registered callback, file or local protocol endpoint. The
 * archive reference and sequence identify its original contents.
 */
export type EndpointRecord = {
    bytesBase64: string;
    continued?:  boolean;
    endpointId:  string;
    sequence:    number;
    sourceRef:   string;
}

/**
 * Registered at tree launch. Legacy local launches have no ownership record. Local MCP
 * keeps its spool across an engine restart. Remote MCP requires a live route to the owning
 * company.
 */
export type TreeOwnership = {
    company:   CompanyAddress;
    execution: InstanceAddress;
    route:     Route;
    tree:      TreeRef;
}

export type CompanyAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
}

export type Route = "local" | "remote";

/**
 * Header for a sealed inclusive sequence interval. The authenticated data channel carries
 * exactly byteLength bytes with this SHA-256, independently of control traffic.
 */
export type RemoteStreamSegment = {
    byteLength: number;
    digest:     string;
    first:      number;
    header:     FrameHeader;
    kind:       RemoteStreamSegmentKind;
    last:       number;
    origin:     RemoteRoundRef;
    stream:     RemoteStream;
}

export type RemoteStreamSegmentKind = "execution.segment";

/**
 * Stable across reconnects. The role identifies the owning company, execution identifies
 * the running instance, and tree and round identify this occurrence.
 */
export type RemoteRoundRef = {
    execution: InstanceAddress;
    round:     RoundRef;
    tree:      TreeRef;
}

export type RemoteStream = "rawOutput" | "mcpRequest" | "protocol" | "usage";

/**
 * Sent by the company after durable archive and domain commit. The same original tree and
 * round can be acknowledged on a new authenticated connection. Only whole segments ending
 * at or below every required reader's contiguous position can be reclaimed.
 */
export type RemoteArchiveACK = {
    commitSequence:    number;
    contiguousThrough: number;
    gaps:              SequenceGap[];
    header:            FrameHeader;
    kind:              RemoteArchiveACKKind;
    origin:            RemoteRoundRef;
    stream:            RemoteStream;
}

export type RemoteArchiveACKKind = "execution.archiveAck";
