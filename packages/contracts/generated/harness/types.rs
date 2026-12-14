/// Generated from packages/contracts/schema/harness.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClosePlacementParams {
    pub kind: ClosePlacementParamsKind,

    pub occupancy_generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClosePlacementParamsKind {
    Placement,
}

/// An omitted occupancyGeneration means the worker's current seat.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseOccupancyParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupancy_generation: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<ClosePlacementParamsKind>,
}

/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseOccupancyResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub archived: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_role_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub initiator_role: Option<RoleAddress>,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupancy_generation: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<CloseOccupancyResultState>,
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
#[serde(rename_all = "camelCase")]
pub enum CloseOccupancyResultState {
    Active,

    Closed,

    #[serde(rename = "pendingHandoff")]
    PendingHandoff,

    Starting,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartOccupancyParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,

    pub occupancy_generation: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,
}

/// An omitted model preserves the previous selection, null selects the official default, and
/// a string explicitly selects a model.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSelection {
    pub account_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,

    /// The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
    /// Agent starts in its usual setup and RawDesk answers its permission questions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,

    /// Reasoning effort for the selected model; null selects the vendor default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplaceOccupancyParams {
    /// When true, carry the previous original material into the successor's prompt; when false,
    /// have the outgoing Agent write a handoff summary in its own session and hand over only
    /// that summary.
    pub carry_context: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,

    pub occupancy_generation: i64,

    pub selection: HarnessSelection,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResetOccupancyParams {
    pub occupancy_generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacementReceipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,

    pub occupancy_generation: i64,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,

    pub state: CloseOccupancyResultState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountBinding {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,

    pub occupancy_generation: i64,

    pub role: RoleAddress,

    pub scope: ExecutionScope,

    pub selection: HarnessSelection,

    pub version: i64,
}

/// A workspace is selected separately. World work omits scopeId; node work identifies the
/// world and node.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionScope {
    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StopSubagentParams {
    pub parent: VendorRoundRef,

    /// Engine-assigned child ID as exposed by the parent's live resource.
    pub subagent_id: String,
}

/// The vendor connection has its own lifetime across engine re-handshakes. Keep the original
/// vendor round ID when observed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorRoundRef {
    pub round: RoundRef,

    pub vendor_connection_generation: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_round_id: Option<String>,

    pub vendor_session_id: String,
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
pub struct SubagentStopReceipt {
    pub impact: Impact,

    pub parent: VendorRoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,

    pub state: SubagentStopReceiptState,

    /// Engine-assigned child ID as exposed by the parent's live resource.
    pub subagent_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Impact {
    #[serde(rename = "childOnly")]
    ChildOnly,

    Unknown,

    #[serde(rename = "wholeRound")]
    WholeRound,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SubagentStopReceiptState {
    #[serde(rename = "cannotStopIndependently")]
    CannotStopIndependently,

    Requested,

    Stopped,

    Unconfirmed,
}

/// An authenticated owner or world role can recheck or explicitly abandon the original
/// attempt. Abandonment leaves any unknown external effect in the record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReconcileParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    pub disposition: Disposition,

    pub original_request_id: String,

    pub round: RoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Disposition {
    Abandon,

    Check,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reconciliation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    pub original_request_id: String,

    pub round: RoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,

    pub state: ReconciliationState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReconciliationState {
    Abandoned,

    Confirmed,

    #[serde(rename = "notApplied")]
    NotApplied,

    Pending,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountLookup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoveryStatus {
    pub account: AccountState,

    pub blockers: Vec<LiveResource>,

    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending_wake_id: Option<String>,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub session: Option<VendorRoundRef>,

    pub state: RecoveryStatusState,
}

/// Missing or stale readings keep their evidence and timestamp. A missing window is not a
/// zero reading.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountState {
    pub account_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,

    pub state: StateState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<WindowReading>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StateState {
    Available,

    Cooldown,

    Exhausted,

    #[serde(rename = "loginRequired")]
    LoginRequired,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowReading {
    pub account_ref: String,

    pub basis: UsageBasis,

    pub used_bps: i64,

    pub window_id: String,
}

/// sourceRef identifies the original report or the estimation basis. Times are Unix
/// milliseconds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageBasis {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub confidence: Option<Confidence>,

    pub kind: BasisKind,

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
pub enum BasisKind {
    Estimated,

    Reported,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RecoveryStatusState {
    Available,

    #[serde(rename = "needsOfficialLogin")]
    NeedsOfficialLogin,

    Rechecking,

    Unknown,

    Waiting,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CapacityParams {
}

/// Memory readings are in bytes when measured. Per-tree quota and unconfirmed bytes come
/// from the authenticated identity sample.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapacityStatus {
    pub active_trees: Vec<TreeIdentityReport>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_bytes: Option<i64>,

    pub execution: InstanceAddress,

    pub queued_launch_ids: Vec<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reserved_bytes: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sampled_at_ms: Option<i64>,
}

/// The sender is the verifying execution device. agent is absent before the CLI starts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeIdentityReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<ProcessIdentity>,

    pub boot_id: String,

    pub challenge: String,

    pub executable_digest: String,

    pub file_descriptor_limit: i64,

    pub header: FrameHeader,

    pub kind: ActiveTreeKind,

    pub positions: Vec<StreamPosition>,

    pub proxy: ProcessIdentity,

    pub tree: TreeRef,

    /// Bytes currently charged to the tree's shared raw output and MCP quota, including
    /// outstanding reservations.
    pub unconfirmed_bytes: i64,
}

/// Kernel process identity read on the running device. PID and start time together identify
/// this process.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub parent_pid: i64,

    pub pid: i64,

    pub process_group_id: i64,

    pub started_at_unix_micros: i64,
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
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ActiveTreeKind {
    #[serde(rename = "tree.identity")]
    TreeIdentity,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRef {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityQuery {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubmitInputIntent {
    pub inputs: Vec<Input>,

    pub kind: SubmitInputIntentKind,
}

/// The original occurrence in its execution scope. At least one of prompt and reason
/// supplies this turn’s input.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<RoleAddress>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<InputKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ExecutionScope>,
}

/// A file the owner attached to a message. Read it with artifacts.read under the message's
/// visibility; byteLength and asset.version.digest cover the whole file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAttachment {
    pub asset: AttachmentAsset,

    pub byte_length: i32,

    pub media_type: String,

    pub name: String,
}

/// The same shape as work.json ScopedArtifactRef: one immutable version on its holder,
/// opened under the current authorization for scope.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachmentAsset {
    pub scope: ExecutionScope,

    pub version: AttachmentVersion,
}

/// The same shape as work.json ArtifactVersionRef. digest is SHA-256 of the whole file.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentVersion {
    pub artifact_id: String,

    pub digest: String,

    pub holder: InstanceAddress,

    pub version: i64,
}

/// Meaning of causeId: a replied-to message, a related assignment, the original source being
/// corrected, or an action referenced by approval mail.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MessageCauseKind {
    Action,

    Assignment,

    Correction,

    Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InputKind {
    Occurrence,
}

/// The owner, role or system that sent the message. For a role, subjectId is its stable
/// roleId.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAuthor {
    pub device_id: String,

    pub instance_id: String,

    pub kind: SenderKind,

    pub subject_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SenderKind {
    Owner,

    Role,

    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRef {
    pub owner_device_id: String,

    /// POSIX path under the registered root. Use . for the root itself.
    pub relative_path: String,

    pub root_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubmitInputIntentKind {
    Submit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InterveneIntent {
    pub inputs: Vec<RoundInput>,

    pub kind: InterveneIntentKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundInput {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub conversation_id: String,

    pub message_id: String,

    pub recipients: Vec<RoleAddress>,

    pub sender: MessageAuthor,

    pub workspace: WorkspaceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterveneIntentKind {
    Intervene,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InterruptIntent {
    pub kind: InterruptIntentKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InterruptIntentKind {
    Interrupt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StopChildIntent {
    pub child: SubagentRef,

    pub kind: StopChildIntentKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum StopChildIntentKind {
    #[serde(rename = "stopSubagent")]
    StopSubagent,
}

/// Ordinary form fields and selected options retain their original IDs. A secret answer
/// travels only as an authorized credential reference.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FormReplyIntent {
    pub answers: Vec<FormField>,

    pub kind: FormReplyIntentKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormField {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,

    pub field_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum FormReplyIntentKind {
    #[serde(rename = "formReply")]
    FormReply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionReplyIntent {
    pub action_id: String,

    /// ownerAnswer: the owner answered a question the Agent asked under its own permission mode.
    pub basis: Basis,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub child: Option<SubagentRef>,

    pub decision: Decision,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_id: Option<String>,

    pub kind: PermissionReplyIntentKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,

    pub tool_call_id: String,
}

/// ownerAnswer: the owner answered a question the Agent asked under its own permission mode.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Basis {
    Cancelled,

    Expired,

    Invalid,

    #[serde(rename = "notListed")]
    NotListed,

    #[serde(rename = "ownerAnswer")]
    OwnerAnswer,

    #[serde(rename = "ownerDecision")]
    OwnerDecision,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Allow,

    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PermissionReplyIntentKind {
    #[serde(rename = "permissionReply")]
    PermissionReply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CloseIntent {
    pub kind: CloseIntentKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CloseIntentKind {
    Close,
}

/// The original request digest and permit are matched against the receiver’s live binding. A
/// translator supplies intent only. Only the trusted host encodes and sends it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionFrame {
    pub header: FrameHeader,

    pub intent: ExecutionIntent,

    pub kind: ExecutionFrameKind,

    pub original_request_id: String,

    /// formReply and permissionReply echo the original vendor request digest. For submit,
    /// intervene, interrupt, close and stopSubagent use executionDigest: lowercase hexadecimal
    /// SHA-256 of the UTF-8 canonicalJson of {session, target, permit, originalRequestId,
    /// intent}.
    pub parameter_digest: String,

    pub permit: RoundPermit,

    pub session: HostSession,

    pub target: VendorRoundRef,
}

/// Ordinary form fields and selected options retain their original IDs. A secret answer
/// travels only as an authorized credential reference.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionIntent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inputs: Option<Vec<Input>>,

    pub kind: ExecutionIntentKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub child: Option<SubagentRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub answers: Option<Vec<FormField>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    /// ownerAnswer: the owner answered a question the Agent asked under its own permission mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub basis: Option<Basis>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<Decision>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub option_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ExecutionIntentKind {
    Close,

    #[serde(rename = "formReply")]
    FormReply,

    Interrupt,

    Intervene,

    #[serde(rename = "permissionReply")]
    PermissionReply,

    #[serde(rename = "stopSubagent")]
    StopSubagent,

    Submit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ExecutionFrameKind {
    #[serde(rename = "harness.execute")]
    HarnessExecute,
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

/// The hosting process launch and original vendor process instance are independent of the
/// engine connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostSession {
    pub driver_launch_id: String,

    pub tree: TreeRef,

    pub vendor_instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacedSpawnWorkerParams {
    pub base_role_id: String,

    pub device_id: String,

    pub display_name: String,

    pub instance_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacedStartOccupancyParams {
    pub device_id: String,

    pub instance_id: String,

    pub occupancy_generation: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlacedReplaceOccupancyParams {
    pub carry_context: bool,

    pub device_id: String,

    pub instance_id: String,

    pub occupancy_generation: i64,

    pub selection: HarnessSelection,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,
}

/// Negotiate execution.openRound on the authenticated control channel. An unconfirmed open
/// is looked up by the original request and launch.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteOpenRound {
    pub inputs: Vec<Input>,

    pub kind: RemoteOpenRoundKind,

    pub launch: RemoteLaunchPermit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RemoteOpenRoundKind {
    #[serde(rename = "execution.openRound")]
    ExecutionOpenRound,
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

/// Only a live remote tree may send. MCP preserves the proxy's launchId:sequence ID and
/// original HTTP bytes. CLI hashes canonicalJson(command) and presents the digest of the
/// local CLI credential over the paired channel. The host authenticates that digest for the
/// original session and checks revocation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionRpc {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<CommandEnvelope>,

    pub header: FrameHeader,

    pub kind: RemoteSessionRpcKind,

    pub origin: RemoteRoundRef,

    pub original_request_id: String,

    pub parameter_digest: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub token_digest: Option<String>,

    pub via: Via,
}

/// The receiving connection supplies the authenticated caller independently of this request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandEnvelope {
    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_version: Option<i64>,

    pub method: String,

    pub params: HashMap<String, Option<serde_json::Value>>,

    pub protocol_major: i64,

    pub target: TargetAddress,
}

/// Each operation specifies the address at which its owner accepts the request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetAddress {
    pub device_id: String,

    pub instance_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RemoteSessionRpcKind {
    #[serde(rename = "execution.rpc")]
    ExecutionRpc,
}

/// Stable across reconnects. The role identifies the owning world, execution identifies the
/// running instance, and tree and round identify this occurrence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteRoundRef {
    pub execution: InstanceAddress,

    pub round: RoundRef,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Via {
    Cli,

    Mcp,
}

/// Receipt-only request by the paired executor on the current connection. Read by original
/// round, tree and request ID, then compare the stored digest. A lookup never dispatches a
/// command. The executor retains only the original receipt identity after losing a reply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteSessionRpcLookup {
    pub header: FrameHeader,

    pub kind: RemoteSessionRpcLookupKind,

    pub origin: RemoteRoundRef,

    pub original_request_id: String,

    pub parameter_digest: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RemoteSessionRpcLookupKind {
    #[serde(rename = "execution.rpcLookup")]
    ExecutionRpcLookup,
}

/// Local evidence of one RPC. A new offline call finishes immediately. A possibly sent call
/// retains its original identity for a receipt lookup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteRpcOutcome {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,

    pub origin: RemoteRoundRef,

    pub original_request_id: String,

    pub parameter_digest: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_base64: Option<String>,

    pub state: RemoteRpcOutcomeState,
}

/// Error codes returned in FailedReceipt. 【待产品定】CONSTRAINT_REJECTED：所属组织的约束插件拒绝了当前操作，携带插件 ID
/// 与原因；CONSTRAINT_UNAVAILABLE：所属组织的约束插件不可用或检查出错，操作未执行。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    #[serde(rename = "EFFECT_UNKNOWN")]
    EffectUnknown,

    #[serde(rename = "HOST_OFFLINE")]
    HostOffline,

    #[serde(rename = "NOT_FOUND")]
    NotFound,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteRpcOutcomeState {
    #[serde(rename = "needsReconciliation")]
    NeedsReconciliation,

    #[serde(rename = "notReceived")]
    NotReceived,

    #[serde(rename = "notSent")]
    NotSent,

    Replied,
}

/// Echo the live call or lookup header in reverse. Only a lookup can return notReceived,
/// after the host has established absence of the original request. An unfinished request or
/// an unavailable receipt store does not establish absence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteSessionRpcReply {
    pub header: FrameHeader,

    pub kind: RemoteSessionRpcReplyKind,

    pub outcome: OutcomeClass,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RemoteSessionRpcReplyKind {
    #[serde(rename = "execution.rpcReply")]
    ExecutionRpcReply,
}

/// Local evidence of one RPC. A new offline call finishes immediately. A possibly sent call
/// retains its original identity for a receipt lookup.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutcomeClass {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<ErrorCode>,

    pub origin: RemoteRoundRef,

    pub original_request_id: String,

    pub parameter_digest: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_base64: Option<String>,

    pub state: OutcomeState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutcomeState {
    #[serde(rename = "notReceived")]
    NotReceived,

    Replied,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectAgentParams {
    pub agent: AgentRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carry_context: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,

    pub occupancy_generation: i64,

    /// The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
    /// Agent starts in its usual setup and RawDesk answers its permission questions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,

    /// Reasoning effort for the selected model; null selects the vendor default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,

    pub scope: ExecutionScope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRef {
    pub driver_id: String,

    pub execution: InstanceAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentBinding {
    pub agent: AgentRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,

    pub occupancy_generation: i64,

    /// The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
    /// Agent starts in its usual setup and RawDesk answers its permission questions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,

    /// Reasoning effort for the selected model; null selects the vendor default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,

    pub role: RoleAddress,

    pub scope: ExecutionScope,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentSelectionReceipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub handoff_id: Option<String>,

    pub occupancy_generation: i64,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,

    pub state: AgentSelectionReceiptState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentSelectionReceiptState {
    Active,

    #[serde(rename = "pendingHandoff")]
    PendingHandoff,

    Selected,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoginParams {
    pub agent: AgentRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_code: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub flow_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoginFlow {
    pub flow_id: String,

    pub status: Status,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Completed,

    Failed,

    Pending,
}

/// Run directly in the owner's interactive terminal on this execution instance. No login
/// output passes through the engine.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentLoginLaunch {
    pub args: Vec<String>,

    pub cwd: String,

    pub env: HashMap<String, String>,

    pub executable: String,

    pub execution: InstanceAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentScanTime {
    pub scanned_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentList {
    pub agents: Vec<LocalAgent>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub catalog: Option<Vec<AgentStatus>>,

    pub registered: Vec<RegisteredAccount>,

    pub scanned_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authenticated: Option<bool>,

    pub config_dir: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_version: Option<String>,

    pub executable: String,

    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<AccountState>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub registration: AccountRegistration,

    pub state: LocalAgentState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

/// Reference to the official configuration on its device. Identity evidence may link a
/// verified account, while aliases without evidence remain separate.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountRegistration {
    pub auth_mode: AuthMode,

    pub config_ref: String,

    pub driver_id: String,

    pub execution: InstanceAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity_evidence_ref: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AuthMode {
    #[serde(rename = "apiKey")]
    ApiKey,

    Subscription,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LocalAgentState {
    Available,

    Exhausted,

    #[serde(rename = "loginRequired")]
    LoginRequired,

    Unavailable,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatus {
    pub agent: AgentRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub authenticated: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_login_ref: Option<String>,

    pub installed: bool,

    pub logins: Vec<AgentLoginStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub models: Option<AgentModelTable>,

    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub state: AgentStatusState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentLoginStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub authenticated: Option<bool>,

    pub auth_mode: AuthMode,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,

    pub login_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub placements: Option<Vec<Placement>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reset_credits: Option<AgentResetCredits>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub resets_at: Option<HashMap<String, String>>,

    pub state: AccountState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Placement {
    pub role: RoleAddress,

    pub scope: ExecutionScope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentResetCredits {
    pub available_count: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_credit_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_expires_at: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<OptionElement>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionElement {
    pub available_count: i64,

    pub credit_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,

    pub kind: OptionKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OptionKind {
    Fable,

    Full,

    Session,

    Weekly,
}

/// The Agent's model list for the default login on this device. unavailable carries no
/// models and says why. A listed table whose latest refresh failed for the same login and
/// version is kept with stale and the failure reason; observedAtMs stays the time of the
/// last successful listing.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModelTable {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_version: Option<String>,

    pub models: Vec<AgentModel>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<i64>,

    /// The permission modes this Agent offers, in its own order.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_modes: Option<Vec<AgentPermissionMode>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<AgentModelTableReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub stale: Option<bool>,

    pub state: AgentModelTableState,
}

/// One model as this Agent reports it. model is the exact identifier a role stores; aliases
/// are other names the Agent accepts for it. Fields the Agent did not report are absent.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentModel {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aliases: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_effort: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,

    pub efforts: Vec<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,

    pub model: String,
}

/// One permission mode as this Agent names it. mode is the identifier a role stores. asks:
/// in this mode the Agent asks before some actions, and RawDesk puts those questions to the
/// owner. isDefault marks the mode the Agent starts in when none is chosen.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentPermissionMode {
    pub asks: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub is_default: Option<bool>,

    pub mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentModelTableReason {
    #[serde(rename = "loginRequired")]
    LoginRequired,

    #[serde(rename = "notInstalled")]
    NotInstalled,

    #[serde(rename = "notObserved")]
    NotObserved,

    #[serde(rename = "probeFailed")]
    ProbeFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentModelTableState {
    Listed,

    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgentStatusState {
    Available,

    Cooldown,

    Exhausted,

    #[serde(rename = "loginRequired")]
    LoginRequired,

    Unavailable,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredAccount {
    pub account_ref: String,

    pub registration: AccountRegistration,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<AgentListParamsView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentListParamsView {
    Agents,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentBindingsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ExecutionScope>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<AgentBindingsParamsView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentBindingsParamsView {
    Agents,

    Desktop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentBindings {
    pub roles: Vec<RoleAgentBinding>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAgentBinding {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<AgentRef>,

    pub binding_version: i64,

    pub display_name: String,

    /// Only in the local owner's desktop view, together with the displayed Agent and model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,

    pub occupancy_generation: i64,

    /// The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
    /// Agent starts in its usual setup and RawDesk answers its permission questions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,

    /// Reasoning effort for the selected model; null selects the vendor default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,

    pub role: RoleAddress,

    pub scope: ExecutionScope,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,

    pub source: Source,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Source {
    Explicit,

    Legacy,

    Missing,

    #[serde(rename = "suspectedIdentityChange")]
    SuspectedIdentityChange,

    Unavailable,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSettingsChange {
    pub action: Action,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_id: Option<DriverId>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ids: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub paused: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Automatic,

    #[serde(rename = "deleteAgy")]
    DeleteAgy,

    Order,

    Pause,

    #[serde(rename = "saveAgy")]
    SaveAgy,

    #[serde(rename = "selectAgy")]
    SelectAgy,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DriverId {
    Agy,

    Claude,

    Codex,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountSettings {
    pub accounts: Vec<SwitchAccount>,

    pub automatic_account_switching: bool,
}

/// For Claude and Codex id is agents.list loginRef. Saved agy ids select one shared login.
/// Usage carries its own observation time.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SwitchAccount {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<bool>,

    pub driver_id: DriverId,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,

    pub id: String,

    pub paused: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<AccountState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AgentLoginResult {
    AgentLoginLaunch(AgentLoginLaunch),
    AgentLoginFlow(AgentLoginFlow),
}
