/// Generated from packages/contracts/schema/round.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};

/// Latest transient progress for this tool or task. sourceSequence is the CLI output
/// sequence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolProgressReading {
    pub body: String,

    pub source_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

/// Classification and correlations from this fact. Files name observed changes; vendorResult
/// preserves the optional structured tool result as JSON. A thinking fact carries the
/// reasoning text the vendor showed as its body, empty when the vendor withheld it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityDetail {
    /// For thinking: how long the vendor spent on this block, measured by the driver from the
    /// block's first and last streamed events. Absent when the driver did not see the block
    /// stream.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,

    pub kind: ActivityDetailKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,

    /// In the round view, message identifies an explicit outgoing letter. A reply is the final
    /// text of the round, shown in the reporting role’s owner conversation without mail delivery
    /// or wakeup.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_source: Option<SpeechSource>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub task_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_result: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActivityDetailKind {
    Approval,

    #[serde(rename = "backgroundTask")]
    BackgroundTask,

    Command,

    #[serde(rename = "fileChange")]
    FileChange,

    Interrupt,

    Intervention,

    Message,

    Speech,

    Subagent,

    Terminal,

    Thinking,

    #[serde(rename = "toolCall")]
    ToolCall,

    #[serde(rename = "toolResult")]
    ToolResult,

    #[serde(rename = "vendorEvent")]
    VendorEvent,
}

/// In the round view, message identifies an explicit outgoing letter. A reply is the final
/// text of the round, shown in the reporting role’s owner conversation without mail delivery
/// or wakeup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeechSource {
    Action,

    Message,

    Reply,
}

/// The node and world share this monetary reservation when the node kind carries budget. An
/// applicable accountMoney ledger shares the same reservation. A world-only round has no
/// node ledger. The reservation records the estimate made at admission. Its optional token
/// vector, priced model and version identify the original quote. Subscription windows
/// reserve basis points.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetReservation {
    pub basis: UsageBasis,

    pub currency: String,

    pub permit: RoundPermit,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priced_model: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,

    pub reserved_micros: i64,

    pub state: BudgetReservationState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<TokenUsage>,

    pub windows: Vec<WindowReservation>,
}

/// sourceRef identifies the original report or the estimation basis. Times are Unix
/// milliseconds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBasis {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<Confidence>,

    pub kind: UsageBasisKind,

    pub observed_at_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub source_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Confidence {
    High,

    Low,

    Medium,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UsageBasisKind {
    Estimated,

    Reported,
}

/// Single-use credential issued with the reservation. Reattach reports the original attempt
/// and consumption without presenting a new permit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundPermit {
    pub binding: RoundBinding,

    pub consumption_id: String,

    pub intent_id: String,

    pub permit_id: String,

    pub reservation_id: String,
}

/// The writer fixes these facts for this attempt. An empty window list means the optional
/// account brake does not apply.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundBinding {
    pub account_config_version: String,

    pub account_ref: String,

    pub account_window_ids: Vec<String>,

    pub driver_version: String,

    pub execution: InstanceAddress,

    pub grant_version: i64,

    pub model: String,

    /// The Agent's own permission mode for this round; absent when none was chosen.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,

    /// Reasoning effort for this model; absent uses the vendor default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,

    pub relation_version: i64,

    pub round: RoundRef,

    pub rule_version: i64,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub settings_version: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

/// Original RawDesk round attempt. The role address names the holding world. The execution
/// endpoint is bound independently.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundRef {
    pub attempt_id: String,

    pub occupancy_generation: i64,

    pub role: RoleAddress,

    pub round_id: String,

    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BudgetReservationState {
    Released,

    Reserved,

    Settled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_creation: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_read: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowReservation {
    pub reserved_bps: i64,

    pub window_id: String,
}

/// Record one use of the issued permit against its original binding before any vendor send.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermitUse {
    pub attempt_id: String,

    pub consumption_id: String,

    pub intent_id: String,

    pub permit_id: String,
}

/// One posting per consumption, ledger and source. A correction is a signed delta. All
/// applicable token-priced ledgers (node, world and accountMoney) share the original
/// consumption ID.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetPosting {
    pub amount: i64,

    pub basis: UsageBasis,

    pub consumption_id: String,

    pub kind: BudgetPostingKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priced_model: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading: Option<UsageReading>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub repricing: Option<Repricing>,

    pub scope: LedgerScope,

    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BudgetPostingKind {
    Correction,

    Used,
}

/// The source ID survives replay. Missing token components remain absent. Pricing and
/// corrections refer back to this evidence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageReading {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_windows: Option<Vec<WindowReading>>,

    pub basis: UsageBasis,

    pub consumption_id: String,

    pub model: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priced_model: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,

    pub source_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_sequence: Option<i64>,

    pub tokens: TokenUsage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowReading {
    pub account_ref: String,

    pub basis: UsageBasis,

    pub used_bps: i64,

    pub window_id: String,
}

/// previousNetMicros is the sum of all signed posting amounts for this consumption ID in
/// this ledger. The signed price correction equals recalculatedMicros minus
/// previousNetMicros. Each price version applies once to each applicable node, world or
/// accountMoney ledger. Account credits track official balance changes and subscription
/// windows track basis points.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repricing {
    pub previous_net_micros: i64,

    pub recalculated_micros: i64,
}

/// scopeId is the node, world or verified account reference. All money uses millionths of
/// the world currency. Account credits use millionths of the official balance unit (CREDIT
/// for pure credits). Only subscription windows have a windowId and use basis points.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerScope {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,

    pub kind: LedgerScopeKind,

    pub scope_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LedgerScopeKind {
    #[serde(rename = "accountCredits")]
    AccountCredits,

    #[serde(rename = "accountMoney")]
    AccountMoney,

    #[serde(rename = "accountWindow")]
    AccountWindow,

    Node,

    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetLimit {
    /// Only on the accountCredits rule. Absent means disabled. Its limit is independent of the
    /// account money limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits_enabled: Option<bool>,

    pub limit: i64,

    pub scope: LedgerScope,
}

/// The immutable original or its durable content reference, the holder and the settings
/// actually in force.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalSource {
    pub cause_id: String,

    pub command_id: String,

    pub holder: InstanceAddress,

    pub original_ref: String,

    pub round: RoundRef,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub settings_version: String,

    pub source_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadBudgetParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetSnapshot {
    pub account_windows: Vec<LedgerBalance>,

    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<LedgerBalance>,

    pub world: LedgerBalance,
}

/// used includes the signed correction. reserved is still in flight. basis describes the
/// latest usage posting and is absent until there is one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerBalance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub basis: Option<UsageBasis>,

    pub correction: i64,

    /// Read projection of the accountCredits limit rule at limitVersion. Absent means disabled.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits_enabled: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<i64>,

    /// Version of this scope's budget.limit row. Starts at zero and increments only on a
    /// committed limit change. Use it for both budget.setLimit expectedVersion and the owner
    /// challenge targetVersion.
    pub limit_version: i64,

    pub reserved: i64,

    pub scope: LedgerScope,

    pub used: i64,
}

/// Without handoffId, read the role's current state. With handoffId, also read that handoff
/// of this role; a handoff of another role reads as not found.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccupancyStatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccupancyStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt: Option<RoundAttempt>,

    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff: Option<HandoffStatus>,

    /// The MCP servers the role's session actually has besides RawDesk's own rawdesk, as its
    /// driver reported them when the role's latest round opened. Left out before any driver
    /// reported them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<McpConnection>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupancy_generation: Option<i64>,

    pub paused: bool,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub summary_handoff: Option<SummaryHandoffStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundAttempt {
    pub binding: RoundBinding,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_state: Option<InputState>,

    pub state: RoundAttemptState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree: Option<TreeRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InputState {
    Consumed,

    #[serde(rename = "intentRecorded")]
    IntentRecorded,

    #[serde(rename = "possiblySent")]
    PossiblySent,

    #[serde(rename = "vendorAccepted")]
    VendorAccepted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RoundAttemptState {
    Idle,

    #[serde(rename = "inRound")]
    InRound,

    #[serde(rename = "needsReconciliation")]
    NeedsReconciliation,

    Paused,

    Released,

    Starting,

    Terminated,

    #[serde(rename = "waitingCondition")]
    WaitingCondition,

    #[serde(rename = "waitingOwner")]
    WaitingOwner,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRef {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandoffStatus {
    pub blockers: Vec<LiveResource>,

    pub positions: Vec<StreamPosition>,

    pub session: HostSession,

    pub state: HandoffState,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveResource {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child: Option<SubagentRef>,

    pub kind: BlockerKind,

    pub request_id: String,

    pub source_ref: String,

    pub state: BlockerState,

    /// Engine-assigned ID for this generation of the native child, used with its parent target
    /// by occupancy.stopSubagent. Omitted until assigned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_id: Option<String>,

    pub target: VendorRoundRef,
}

/// A native task ID is scoped to the vendor instance, session and its use generation. The
/// enclosing target names the original parent round. For a nested task, parentTaskId and
/// parentTaskGeneration identify its native parent in the same vendor instance and session.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_task_generation: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_task_id: Option<String>,

    pub task_generation: i64,

    pub task_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlockerKind {
    Approval,

    #[serde(rename = "queuedInput")]
    QueuedInput,

    Subagent,

    Tool,

    #[serde(rename = "unknownWrite")]
    UnknownWrite,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockerState {
    Live,

    Unconfirmed,
}

/// The vendor connection has its own lifetime across engine re-handshakes. Keep the original
/// vendor round ID when observed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorRoundRef {
    pub round: RoundClass,

    pub vendor_connection_generation: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_round_id: Option<String>,

    pub vendor_session_id: String,
}

/// Original RawDesk round attempt. The role address names the holding world. The execution
/// endpoint is bound independently.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundClass {
    pub attempt_id: String,

    pub occupancy_generation: i64,

    pub role: RoleAddress,

    pub round_id: String,

    pub session_id: String,
}

/// Only a durable contiguous prefix may be acknowledged. The enclosing frame fixes the tree
/// and connection generations.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamPosition {
    pub consumer: Consumer,

    pub contiguous_through: i64,

    pub gaps: Vec<SequenceGap>,

    pub stream: Stream,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Consumer {
    Archive,

    #[serde(rename = "driverHost")]
    DriverHost,

    Engine,
}

/// Inclusive missing sequence interval beyond the durable contiguous position.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SequenceGap {
    pub first: i64,

    pub last: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stream {
    #[serde(rename = "mcpRequest")]
    McpRequest,

    #[serde(rename = "rawOutput")]
    RawOutput,
}

/// The hosting process launch and original vendor process instance are independent of the
/// engine connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSession {
    pub driver_launch_id: String,

    pub tree: TreeClass,

    pub vendor_instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeClass {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HandoffState {
    Active,

    Blocked,

    #[serde(rename = "pendingRecovery")]
    PendingRecovery,

    Released,
}

/// One MCP server of a session. source role: chosen in the role's settings (mcpServers);
/// vendorGlobal: the vendor program starts it from its own configuration and RawDesk cannot
/// turn it off. state connected, pending or failed: what the vendor reported, its own words
/// in detail; submitted: handed to the vendor, which reports no connection state; unknown:
/// the vendor's report does not name it, or RawDesk cannot see a vendorGlobal server;
/// notConnected: RawDesk did not hand it to the vendor, for the reason given.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpConnection {
    /// The credential, command or setting that is missing or refused, or the vendor's words for
    /// the state. Never a credential value.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,

    /// The server name, or * for every server a vendor starts from its own global configuration
    /// when RawDesk cannot see their names.
    pub name: String,

    /// noCredentials: the server names a credential, and the role's execution scope carries
    /// none; notApproved: the server names a credential, and its command, arguments, URL or
    /// settings changed since the owner last saved it with mcp.setServer, which approves it
    /// again; notGranted: the role's execution scope has no grant for a credential of the server
    /// on this computer; credentialUnavailable: granted, but its value could not be read;
    /// grantChanged: the grant changed after the round was prepared; unsafeValue: a setting
    /// holds ${, which an Agent program would replace with one of its own environment variables;
    /// commandNotFound: the command is not found on the computer that runs the role;
    /// cannotDisable: a vendor global server RawDesk cannot turn off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,

    pub source: Source,

    pub state: McpServerState,
}

/// noCredentials: the server names a credential, and the role's execution scope carries
/// none; notApproved: the server names a credential, and its command, arguments, URL or
/// settings changed since the owner last saved it with mcp.setServer, which approves it
/// again; notGranted: the role's execution scope has no grant for a credential of the server
/// on this computer; credentialUnavailable: granted, but its value could not be read;
/// grantChanged: the grant changed after the round was prepared; unsafeValue: a setting
/// holds ${, which an Agent program would replace with one of its own environment variables;
/// commandNotFound: the command is not found on the computer that runs the role;
/// cannotDisable: a vendor global server RawDesk cannot turn off.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    #[serde(rename = "cannotDisable")]
    CannotDisable,

    #[serde(rename = "commandNotFound")]
    CommandNotFound,

    #[serde(rename = "credentialUnavailable")]
    CredentialUnavailable,

    #[serde(rename = "grantChanged")]
    GrantChanged,

    #[serde(rename = "noCredentials")]
    NoCredentials,

    #[serde(rename = "notApproved")]
    NotApproved,

    #[serde(rename = "notGranted")]
    NotGranted,

    #[serde(rename = "unsafeValue")]
    UnsafeValue,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Role,

    #[serde(rename = "vendorGlobal")]
    VendorGlobal,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpServerState {
    Connected,

    Failed,

    #[serde(rename = "notConnected")]
    NotConnected,

    Pending,

    Submitted,

    Unknown,
}

/// waiting: the original round has not ended. opening: the summary round is being prepared.
/// writing: the outgoing Agent is writing. ready: the summary is stored and fits the
/// successor. applied and failed are read by handoffId after the handoff closed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryHandoffStatus {
    pub handoff_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupancy_generation: Option<i64>,

    pub phase: Phase,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<SummaryHandoffFailure>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Applied,

    Failed,

    Opening,

    Ready,

    Waiting,

    Writing,
}

/// sessionNotEstablished: the original session was never established. sessionUnavailable:
/// the original session cannot be continued. accountOffline: the account went offline.
/// waitTimeout: the original round did not end in time. writingTimeout: the summary was not
/// written in time. interrupted: the summary round was interrupted. emptyReply: the reply
/// was empty. capacityUnknown: no evidence of the successor's capacity. inputTooLarge: the
/// summary exceeds the successor's capacity. roundFailed: another open or vendor failure;
/// read the original round for details.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SummaryHandoffFailure {
    #[serde(rename = "accountOffline")]
    AccountOffline,

    #[serde(rename = "capacityUnknown")]
    CapacityUnknown,

    #[serde(rename = "emptyReply")]
    EmptyReply,

    #[serde(rename = "inputTooLarge")]
    InputTooLarge,

    Interrupted,

    #[serde(rename = "roundFailed")]
    RoundFailed,

    #[serde(rename = "sessionNotEstablished")]
    SessionNotEstablished,

    #[serde(rename = "sessionUnavailable")]
    SessionUnavailable,

    #[serde(rename = "waitTimeout")]
    WaitTimeout,

    #[serde(rename = "writingTimeout")]
    WritingTimeout,
}

/// Stable across reconnects. The role identifies the owning world, execution identifies the
/// running instance, and tree and round identify this occurrence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteRoundRef {
    pub execution: InstanceAddress,

    pub round: RoundRef,

    pub tree: TreeRef,
}

/// Issued with the original budget reservation for one open. The stored header pins the host
/// launch, directed endpoints, connection generation and original request ID.
/// parameterDigest is the existing openRoundDigest of permit, tree, workspace and inputs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteLaunchPermit {
    pub header: FrameHeader,

    pub parameter_digest: String,

    pub permit: RoundPermit,

    pub tree: TreeRef,

    pub workspace: WorkspaceRef,
}

/// Every frame is bound to both authenticated endpoints and the engine launch registered by
/// the supervisor. A reply reverses the endpoints and echoes the request ID. A new handshake
/// changes the link, never the vendor request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameHeader {
    pub connection_generation: i64,

    pub engine_launch_id: String,

    pub protocol_major: i64,

    pub receiver: InstanceAddress,

    pub request_id: String,

    pub sender: InstanceAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRef {
    pub owner_device_id: String,

    /// POSIX path under the registered root. Use . for the root itself.
    pub relative_path: String,

    pub root_id: String,
}

/// Ephemeral text delta from the original vendor stream. The host orders deltas on its
/// negotiated report channel. Discard on restart.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechDraftReport {
    pub delta: String,

    pub header: FrameHeader,

    pub kind: SpeechDraftReportKind,

    pub observed_at_ms: i64,

    pub segment_id: String,

    pub sequence: i64,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SpeechDraftReportKind {
    #[serde(rename = "driver.speechDraft")]
    DriverSpeechDraft,
}
