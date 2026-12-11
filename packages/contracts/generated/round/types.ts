// Generated from packages/contracts/schema/round.json by scripts/gen-contracts.mjs. Do not edit.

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
    kind:              ActivityDetailKind;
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

export type ActivityDetailKind = "speech" | "thinking" | "toolCall" | "command" | "toolResult" | "fileChange" | "subagent" | "backgroundTask" | "approval" | "intervention" | "interrupt" | "message" | "terminal" | "vendorEvent";

/**
 * In the round view, message identifies an explicit outgoing letter. A reply is the final
 * text of the round, shown in the reporting role’s owner conversation without mail delivery
 * or wakeup.
 */
export type SpeechSource = "action" | "reply" | "message";

/**
 * The node and world share this monetary reservation when the node kind carries budget. An
 * applicable accountMoney ledger shares the same reservation. A world-only round has no
 * node ledger. The reservation records the estimate made at admission. Its optional token
 * vector, priced model and version identify the original quote. Subscription windows
 * reserve basis points.
 */
export type BudgetReservation = {
    basis:           UsageBasis;
    currency:        string;
    permit:          RoundPermit;
    pricedModel?:    string;
    pricingVersion?: string;
    reservedMicros:  number;
    state:           BudgetReservationState;
    tokens?:         TokenUsage;
    windows:         WindowReservation[];
}

/**
 * sourceRef identifies the original report or the estimation basis. Times are Unix
 * milliseconds.
 */
export type UsageBasis = {
    confidence?:  Confidence;
    kind:         UsageBasisKind;
    observedAtMs: number;
    reason?:      string;
    sourceRef:    string;
}

export type Confidence = "low" | "medium" | "high";

export type UsageBasisKind = "reported" | "estimated";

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

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

export type ScopeKind = "world" | "node";

export type BudgetReservationState = "reserved" | "settled" | "released";

export type TokenUsage = {
    cacheCreation?: number;
    cacheRead?:     number;
    input?:         number;
    output?:        number;
}

export type WindowReservation = {
    reservedBps: number;
    windowId:    string;
}

/**
 * Record one use of the issued permit against its original binding before any vendor send.
 */
export type PermitUse = {
    attemptId:     string;
    consumptionId: string;
    intentId:      string;
    permitId:      string;
}

/**
 * One posting per consumption, ledger and source. A correction is a signed delta. All
 * applicable token-priced ledgers (node, world and accountMoney) share the original
 * consumption ID.
 */
export type BudgetPosting = {
    amount:          number;
    basis:           UsageBasis;
    consumptionId:   string;
    kind:            BudgetPostingKind;
    pricedModel?:    string;
    pricingVersion?: string;
    reading?:        UsageReading;
    repricing?:      Repricing;
    scope:           LedgerScope;
    sourceId:        string;
}

export type BudgetPostingKind = "used" | "correction";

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
 * previousNetMicros is the sum of all signed posting amounts for this consumption ID in
 * this ledger. The signed price correction equals recalculatedMicros minus
 * previousNetMicros. Each price version applies once to each applicable node, world or
 * accountMoney ledger. Account credits track official balance changes and subscription
 * windows track basis points.
 */
export type Repricing = {
    previousNetMicros:  number;
    recalculatedMicros: number;
}

/**
 * scopeId is the node, world or verified account reference. All money uses millionths of
 * the world currency. Account credits use millionths of the official balance unit (CREDIT
 * for pure credits). Only subscription windows have a windowId and use basis points.
 */
export type LedgerScope = {
    currency?: string;
    kind:      LedgerScopeKind;
    scopeId:   string;
    windowId?: string;
}

export type LedgerScopeKind = "node" | "world" | "accountWindow" | "accountMoney" | "accountCredits";

export type BudgetLimit = {
    /**
     * Only on the accountCredits rule. Absent means disabled. Its limit is independent of the
     * account money limit.
     */
    creditsEnabled?: boolean;
    limit:           number;
    scope:           LedgerScope;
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

export type ReadBudgetParams = {
    accountRef?: string;
    scope?:      ScopeKind;
    scopeId?:    string;
    worldId?:    string;
}

export type BudgetSnapshot = {
    accountWindows: LedgerBalance[];
    commitSequence: number;
    node?:          LedgerBalance;
    world:          LedgerBalance;
}

/**
 * used includes the signed correction. reserved is still in flight. basis describes the
 * latest usage posting and is absent until there is one.
 */
export type LedgerBalance = {
    basis?:     UsageBasis;
    correction: number;
    /**
     * Read projection of the accountCredits limit rule at limitVersion. Absent means disabled.
     */
    creditsEnabled?: boolean;
    limit?:          number;
    /**
     * Version of this scope's budget.limit row. Starts at zero and increments only on a
     * committed limit change. Use it for both budget.setLimit expectedVersion and the owner
     * challenge targetVersion.
     */
    limitVersion: number;
    reserved:     number;
    scope:        LedgerScope;
    used:         number;
}

/**
 * Without handoffId, read the role's current state. With handoffId, also read that handoff
 * of this role; a handoff of another role reads as not found.
 */
export type OccupancyStatusParams = {
    handoffId?: string;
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
    state:             RoundAttemptState;
    terminalSourceId?: string;
    tree?:             TreeRef;
}

export type InputState = "intentRecorded" | "possiblySent" | "vendorAccepted" | "consumed";

export type RoundAttemptState = "starting" | "inRound" | "waitingOwner" | "waitingCondition" | "idle" | "released" | "paused" | "terminated" | "needsReconciliation";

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

/**
 * The vendor connection has its own lifetime across engine re-handshakes. Keep the original
 * vendor round ID when observed.
 */
export type VendorRoundRef = {
    round:                      RoundClass;
    vendorConnectionGeneration: number;
    vendorRoundId?:             string;
    vendorSessionId:            string;
}

/**
 * Original RawDesk round attempt. The role address names the holding world. The execution
 * endpoint is bound independently.
 */
export type RoundClass = {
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
 * The hosting process launch and original vendor process instance are independent of the
 * engine connection.
 */
export type HostSession = {
    driverLaunchId:   string;
    tree:             TreeClass;
    vendorInstanceId: string;
}

export type TreeClass = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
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
     * none; notApproved: the server names a credential, and its command, arguments, URL or
     * settings changed since the owner last saved it with mcp.setServer, which approves it
     * again; notGranted: the role's execution scope has no grant for a credential of the server
     * on this computer; credentialUnavailable: granted, but its value could not be read;
     * grantChanged: the grant changed after the round was prepared; unsafeValue: a setting
     * holds ${, which an Agent program would replace with one of its own environment variables;
     * commandNotFound: the command is not found on the computer that runs the role;
     * cannotDisable: a vendor global server RawDesk cannot turn off.
     */
    reason?: Reason;
    source:  Source;
    state:   MCPServerState;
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

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
}

/**
 * Ephemeral text delta from the original vendor stream. The host orders deltas on its
 * negotiated report channel. Discard on restart.
 */
export type SpeechDraftReport = {
    delta:        string;
    header:       FrameHeader;
    kind:         SpeechDraftReportKind;
    observedAtMs: number;
    segmentId:    string;
    sequence:     number;
    target:       VendorRoundRef;
}

export type SpeechDraftReportKind = "driver.speechDraft";

const tokenKinds = ['input', 'output', 'cacheRead', 'cacheCreation'] as const;

function quantity(n: number): number {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('Expected a non-negative safe integer budget quantity');
  return n;
}

// A session counter epoch changes on reset. A known zero baseline can represent
// the start of a fresh session. Drivers normalize cumulative counters to TokenUsage.
export type ModelUsageSnapshot = {
  sessionEpoch: string; sourceId: string; models: Readonly<Record<string, TokenUsage>>;
};

function isZeroUsage(tokens: TokenUsage): boolean {
  const counts = Object.values(tokens);
  return counts.length > 0 && counts.every(count => count === 0);
}

export function modelSourceId(consumptionId: string, model: string) {
  return JSON.stringify(['budget.modelTotal', consumptionId, model]);
}

export function modelUsageDifferences(
  consumptionId: string, previous: ModelUsageSnapshot | undefined,
  current: ModelUsageSnapshot & { previousSourceId: string; basis: UsageBasis; sourceSequence?: number },
): UsageReading[] | undefined {
  if (!previous || previous.sessionEpoch !== current.sessionEpoch || previous.sourceId !== current.previousSourceId ||
      previous.sourceId === current.sourceId) return undefined;
  if (Object.keys(previous.models).some(model => !Object.hasOwn(current.models, model))) return undefined;
  const readings: UsageReading[] = [];
  let zeroReading: UsageReading | undefined;
  for (const [model, cumulative] of Object.entries(current.models)) {
    const before = Object.hasOwn(previous.models, model) ? previous.models[model] : undefined;
    const tokens: TokenUsage = {};
    for (const key of tokenKinds) {
      const oldCount = before ? before[key] : 0;
      const count = cumulative[key];
      if (count === undefined && before?.[key] === undefined) continue;
      if (oldCount === undefined || count === undefined || quantity(count) < quantity(oldCount)) return undefined;
      tokens[key] = count - oldCount;
    }
    if (!Object.keys(tokens).length) return undefined;
    const reading: UsageReading = { consumptionId, model, tokens, sourceId: modelSourceId(consumptionId, model),
      basis: { ...current.basis, sourceRef: JSON.stringify([previous.sourceId, current.sourceId, current.basis.sourceRef]) },
      ...(current.sourceSequence !== undefined && { sourceSequence: current.sourceSequence }) };
    if (!isZeroUsage(tokens)) readings.push(reading);
    else if (!zeroReading || model < zeroReading.model) zeroReading = reading;
  }
  if (!readings.length && zeroReading) readings.push(zeroReading);
  return readings;
}
