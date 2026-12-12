/// Generated from packages/contracts/schema/driver.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

/// Prepared round inputs with local read-only attachment paths and inline images handed to a
/// driver.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PreparedInputs {
    pub images: Vec<PreparedImage>,

    pub inputs: Vec<Option<serde_json::Value>>,
}

/// Host-prepared inline image for a driver turn. Base64 data is omitted when the driver
/// reads by path.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedImage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<String>,

    pub media_type: String,

    pub path: String,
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
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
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
#[serde(rename_all = "camelCase")]
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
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
pub struct DriverHandshake {
    pub challenge: String,

    pub header: FrameHeader,

    pub kind: DriverHandshakeKind,

    pub tree: TreeRef,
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
pub enum DriverHandshakeKind {
    #[serde(rename = "driver.handshake")]
    DriverHandshake,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRef {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

/// After re-handshake, report the persisted protocol position and any live callbacks under
/// their original IDs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCheckpoint {
    pub capabilities: DriverCapabilities,

    pub challenge: String,

    pub driver_launch_id: String,

    pub header: FrameHeader,

    pub kind: DriverCheckpointKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub live_round: Option<LiveRound>,

    pub positions: Vec<StreamPosition>,

    pub tree: TreeRef,
}

/// Single-version host capability declaration reported by the driver in driver.checkpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverCapabilities {
    pub account_identity_anchor: bool,

    pub account_probe: bool,

    pub form_reply: bool,

    pub interrupt: bool,

    pub intervene: bool,

    /// Without permissionReply, the host still takes a permission reply for a request it
    /// reported with ownerAsk.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_ask_reply: Option<bool>,

    pub permission_reply: bool,

    pub stop_subagent: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DriverCheckpointKind {
    #[serde(rename = "driver.checkpoint")]
    DriverCheckpoint,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveRound {
    pub consumption_id: String,

    pub pending_requests: Vec<PendingVendorRequest>,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingVendorRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameter_digest: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,

    pub vendor_request_id: String,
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

/// The driver-host verified that the original open input was never sent to the vendor. Echo
/// the OpenRoundV2 header.requestId, permitId and attemptId so the engine can release that
/// reservation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRoundRejected {
    pub attempt_id: String,

    pub dispatch: Dispatch,

    pub error: CommandError,

    pub header: FrameHeader,

    pub kind: OpenRoundRejectedKind,

    pub permit_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Dispatch {
    #[serde(rename = "notSent")]
    NotSent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandError {
    pub code: ErrorCode,

    pub correlation_id: String,

    pub location: String,

    pub retry: Retry,
}

/// Error codes returned in FailedReceipt. 【待产品定】CONSTRAINT_REJECTED：所属组织的约束插件拒绝了当前操作，携带插件 ID
/// 与原因；CONSTRAINT_UNAVAILABLE：所属组织的约束插件不可用或检查出错，操作未执行。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    #[serde(rename = "ACCESS_DENIED")]
    AccessDenied,

    #[serde(rename = "ACCOUNT_LOGIN_REQUIRED")]
    AccountLoginRequired,

    #[serde(rename = "CONFIG_CORRUPT")]
    ConfigCorrupt,

    #[serde(rename = "CONSTRAINT_REJECTED")]
    ConstraintRejected,

    #[serde(rename = "CONSTRAINT_UNAVAILABLE")]
    ConstraintUnavailable,

    #[serde(rename = "EFFECT_UNKNOWN")]
    EffectUnknown,

    #[serde(rename = "EXTERNAL_UNAVAILABLE")]
    ExternalUnavailable,

    #[serde(rename = "HOST_OFFLINE")]
    HostOffline,

    #[serde(rename = "INSTANCE_MISMATCH")]
    InstanceMismatch,

    #[serde(rename = "INVALID_ARGUMENT")]
    InvalidArgument,

    #[serde(rename = "NOT_FOUND")]
    NotFound,

    #[serde(rename = "PEER_IDENTITY_MISMATCH")]
    PeerIdentityMismatch,

    #[serde(rename = "PROTOCOL_UNSUPPORTED")]
    ProtocolUnsupported,

    #[serde(rename = "WRITE_CONFLICT")]
    WriteConflict,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Retry {
    #[serde(rename = "correctInput")]
    CorrectInput,

    #[serde(rename = "loginAgain")]
    LoginAgain,

    #[serde(rename = "reconcileFirst")]
    ReconcileFirst,

    #[serde(rename = "none")]
    RetryNone,

    #[serde(rename = "sameCommand")]
    SameCommand,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum OpenRoundRejectedKind {
    #[serde(rename = "driver.openRejected")]
    DriverOpenRejected,
}

/// Acceptance acknowledges the input at the vendor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorAccepted {
    pub evidence_ref: String,

    pub header: FrameHeader,

    pub kind: VendorAcceptedKind,

    pub message_ids: Vec<String>,

    pub target: VendorRoundRef,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum VendorAcceptedKind {
    #[serde(rename = "driver.accepted")]
    DriverAccepted,
}

/// Only original-round consumption evidence advances the mailbox consumption cursor.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InputConsumed {
    pub evidence_ref: String,

    pub header: FrameHeader,

    pub kind: InputConsumedKind,

    pub message_ids: Vec<String>,

    pub target: VendorRoundRef,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum InputConsumedKind {
    #[serde(rename = "driver.consumed")]
    DriverConsumed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalPending {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_path: Option<String>,

    /// An earlier callback of this same call already checked the owner's irreversible list
    /// (Claude's can_use_tool after PreToolUse).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub brake_checked: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,

    pub header: FrameHeader,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<HashMap<String, Option<serde_json::Value>>>,

    pub kind: ApprovalPendingKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<ApprovalOption>>,

    /// The Agent asks the user about this call under the permission mode the role chose. An
    /// unlisted call then waits for the owner's answer instead of being allowed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_ask: Option<bool>,

    pub parameter_digest: String,

    pub source_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_message: Option<bool>,

    pub target: VendorRoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,

    pub tool_call_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ApprovalPendingKind {
    #[serde(rename = "driver.approvalPending")]
    DriverApprovalPending,
}

/// Verbatim approval choice offered by a vendor for an approval request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOption {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,

    pub kind: ApprovalOptionKind,

    pub label: String,

    pub option_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<HashMap<String, Option<serde_json::Value>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalOptionKind {
    #[serde(rename = "allow_always")]
    AllowAlways,

    #[serde(rename = "allow_once")]
    AllowOnce,

    Cancel,

    #[serde(rename = "reject_always")]
    RejectAlways,

    #[serde(rename = "reject_once")]
    RejectOnce,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalAnswer {
    pub decision: Decision,

    pub decision_id: String,

    pub header: FrameHeader,

    pub kind: ApprovalAnswerKind,

    pub parameter_digest: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub target: VendorRoundRef,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Allow,

    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ApprovalAnswerKind {
    #[serde(rename = "driver.approvalAnswer")]
    DriverApprovalAnswer,
}

/// The driver-host reports evidence that the vendor has registered this round's input and
/// the original round can now be interrupted. Its outcome is reported separately by
/// RoundTerminal.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelReady {
    pub evidence_ref: String,

    pub header: FrameHeader,

    pub kind: CancelReadyKind,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum CancelReadyKind {
    #[serde(rename = "driver.cancelReady")]
    DriverCancelReady,
}

/// After CancelReady, the engine claims the interrupt for this vendor attempt and sends its
/// original ID through the tree control connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InterruptRound {
    pub header: FrameHeader,

    pub kind: InterruptRoundKind,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum InterruptRoundKind {
    #[serde(rename = "driver.interrupt")]
    DriverInterrupt,
}

/// A CLI stdout control response has a request ID but no round ID. The world writer resolves
/// the original send on the authenticated tree.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlResponse {
    pub header: FrameHeader,

    pub kind: ControlResponseKind,

    pub source_sequence: i64,

    pub subtype: Subtype,

    pub vendor_connection_generation: i64,

    pub vendor_request_id: String,

    pub vendor_session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ControlResponseKind {
    #[serde(rename = "driver.controlResponse")]
    DriverControlResponse,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Subtype {
    Error,

    Success,
}

/// Vendor answer to the original pending request. It does not establish the terminal state
/// of the round.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorReply {
    pub header: FrameHeader,

    pub kind: VendorReplyKind,

    pub outcome: Outcome,

    pub source_ref: String,

    pub target: VendorRoundRef,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum VendorReplyKind {
    #[serde(rename = "driver.vendorReply")]
    DriverVendorReply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Acknowledged,

    Cancelled,

    Disconnected,

    Rejected,

    #[serde(rename = "timedOut")]
    TimedOut,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolProgress {
    pub header: FrameHeader,

    pub kind: ToolProgressKind,

    pub reading: ToolProgressReading,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ToolProgressKind {
    #[serde(rename = "driver.toolProgress")]
    DriverToolProgress,
}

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundActivity {
    pub activity: ActivityDetail,

    pub body: String,

    pub header: FrameHeader,

    pub kind: RoundActivityKind,

    pub source_ref: String,

    pub target: VendorRoundRef,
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

    pub kind: ActivityKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_tool_call_id: Option<String>,

    /// action identifies a speech segment; reply is a whole-turn fallback or historical summary;
    /// message identifies an outgoing letter.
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
pub enum ActivityKind {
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

/// action identifies a speech segment; reply is a whole-turn fallback or historical summary;
/// message identifies an outgoing letter.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpeechSource {
    Action,

    Message,

    Reply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RoundActivityKind {
    #[serde(rename = "driver.activity")]
    DriverActivity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<ActivityDetail>,

    pub body: String,

    pub header: FrameHeader,

    pub kind: ToolResultKind,

    pub source_ref: String,

    pub target: VendorRoundRef,

    pub tool_call_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ToolResultKind {
    #[serde(rename = "driver.toolResult")]
    DriverToolResult,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DriverUsage {
    pub header: FrameHeader,

    pub kind: DriverUsageKind,

    pub reading: UsageReading,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DriverUsageKind {
    #[serde(rename = "driver.usage")]
    DriverUsage,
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

/// Observed terminal on the original vendor round; final output and measured usage are
/// independently optional.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundTerminal {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<TerminalFailure>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub final_text: Option<String>,

    pub header: FrameHeader,

    pub kind: RoundTerminalKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading: Option<UsageReading>,

    pub source_ref: String,

    pub state: State,

    pub target: VendorRoundRef,
}

/// Classified error on an observed failed round. Preserve the original vendor reason and its
/// request ID when supplied. RoundTerminal.sourceRef identifies the evidence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TerminalFailure {
    pub code: Code,

    pub evidence_level: EvidenceLevel,

    /// Whether a billing failure includes an explicit subscription limit rejection.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quota_confirmed: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rate_limited: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    pub vendor_reason: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Code {
    #[serde(rename = "ACCOUNT_LOGIN_REQUIRED")]
    AccountLoginRequired,

    #[serde(rename = "ACCOUNT_QUOTA_EXHAUSTED")]
    AccountQuotaExhausted,

    #[serde(rename = "VENDOR_ERROR")]
    VendorError,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceLevel {
    Direct,

    Indirect,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RoundTerminalKind {
    #[serde(rename = "driver.terminal")]
    DriverTerminal,
}

/// Preserve the public TS and Rust name State for RoundTerminal.state during generation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Completed,

    Failed,

    Interrupted,
}

/// The engine sends this after durably committing the driver report. Echo the report's
/// header.requestId on the return connection and give the world commit sequence for that
/// report.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportAck {
    pub commit_sequence: i64,

    pub header: FrameHeader,

    pub kind: ReportAckKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum ReportAckKind {
    #[serde(rename = "driver.reportAck")]
    DriverReportAck,
}

/// The original occurrence in its execution scope. At least one of prompt and reason
/// supplies this turn’s input.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceInput {
    pub kind: OccurrenceInputKind,

    pub occurrence_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub scope: ExecutionScope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OccurrenceInputKind {
    Occurrence,
}

/// Negotiated open for a batch that can include an occurrence. A peer with no occurrence
/// input support retains the occurrence for a later dispatch.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenRoundV2 {
    pub header: FrameHeader,

    pub inputs: Vec<HarnessInput>,

    pub kind: OpenRoundV2Kind,

    /// Lowercase hexadecimal SHA-256 of the UTF-8 canonicalJson of {permit, tree, workspace,
    /// inputs}. Input order is significant. Both endpoints use openRoundDigest.
    pub parameter_digest: String,

    pub permit: RoundPermit,

    pub tree: TreeRef,

    pub workspace: WorkspaceRef,
}

/// The original occurrence in its execution scope. At least one of prompt and reason
/// supplies this turn’s input.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessInput {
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
    pub kind: Option<OccurrenceInputKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ExecutionScope>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum OpenRoundV2Kind {
    #[serde(rename = "driver.openRoundV2")]
    DriverOpenRoundV2,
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

/// A turn the vendor CLI started on its own after its round ended, for example on a
/// background task's notification. target is that ended round. The host keeps the turn's
/// output until the engine adopts it as a new round or declines it. joined: the turn ran on
/// joinedRound before that round's own input. ended: the vendor closed before any decision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorTurnReport {
    /// The notifications the turn answers, as the vendor named them.
    pub cause: Cause,

    pub event: VendorTurnReportEvent,

    pub header: FrameHeader,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub joined_round: Option<RoundRef>,

    pub kind: VendorTurnReportKind,

    pub session: HostSession,

    pub source_ref: String,

    pub target: VendorRoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_closed: Option<bool>,

    pub vendor_turn_id: String,
}

/// The notifications the turn answers, as the vendor named them.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Cause {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<String>,

    pub run_ids: Vec<String>,

    pub task_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorTurnReportEvent {
    Ended,

    Joined,

    Started,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum VendorTurnReportKind {
    #[serde(rename = "driver.vendorTurn")]
    DriverVendorTurn,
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

/// Open a round on a vendor turn already running in this session. It carries no input: the
/// vendor started the turn itself.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AdoptVendorTurn {
    pub header: FrameHeader,

    pub kind: AdoptVendorTurnKind,

    /// Lowercase hexadecimal SHA-256 of the UTF-8 canonicalJson of {permit, tree, workspace,
    /// vendorTurnId}. Both endpoints use adoptDigest.
    pub parameter_digest: String,

    pub permit: RoundPermit,

    pub tree: TreeRef,

    pub vendor_turn_id: String,

    pub workspace: WorkspaceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AdoptVendorTurnKind {
    #[serde(rename = "driver.adoptVendorTurn")]
    DriverAdoptVendorTurn,
}

/// The engine does not open a round on this vendor turn. The host records its speech on the
/// ended round target. treeChanged and roleChanged also interrupt the turn.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeclineVendorTurn {
    pub header: FrameHeader,

    pub kind: DeclineVendorTurnKind,

    pub reason: DeclineVendorTurnReason,

    pub target: VendorRoundRef,

    pub tree: TreeRef,

    pub vendor_turn_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DeclineVendorTurnKind {
    #[serde(rename = "driver.declineVendorTurn")]
    DriverDeclineVendorTurn,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeclineVendorTurnReason {
    Handoff,

    #[serde(rename = "openFailed")]
    OpenFailed,

    #[serde(rename = "roleChanged")]
    RoleChanged,

    #[serde(rename = "treeChanged")]
    TreeChanged,
}

/// The original request, observed runtime and directory are independently addressable.
/// Absence of a vendor round ID preserves the original RawDesk attempt.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundOpenedV2 {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_model: Option<String>,

    pub header: FrameHeader,

    pub kind: RoundOpenedV2Kind,

    pub open_request_id: String,

    pub runtime: RuntimeIdentity,

    pub session: HostSession,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<SettingsEvidence>,

    pub source_ref: String,

    pub target: VendorRoundRef,

    pub workspace_identity: ResolvedWorkspace,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RoundOpenedV2Kind {
    #[serde(rename = "driver.roundOpenedV2")]
    DriverRoundOpenedV2,
}

/// The registered driver and effective configuration select an evidence combination. Only
/// observed running versions are populated. actualDriverVersion identifies the SDK or
/// adapter, actualExecutableVersion the vendor program.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeIdentity {
    pub account_config_version: String,

    pub account_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_driver_version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_executable_version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_host_build: Option<String>,

    pub auth_mode: AuthMode,

    pub configuration_digest: String,

    pub driver_id: String,

    pub execution: InstanceAddress,

    pub platform: String,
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
pub struct SettingsEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_effective_round: Option<RoundRef>,

    /// The MCP servers of this session besides RawDesk's own rawdesk, as the driver knew them
    /// when the round opened, sorted by name. Left out when the driver does not know them, for
    /// example after another host took the session over.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<McpConnection>>,

    pub settings_version: String,

    pub source_ref: String,

    pub state: SettingsEvidenceState,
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
    /// none; notApproved: the server names a credential, and the owner has not saved it with
    /// mcp.setServer as it now stands (a role added or changed it); notGranted: the role's
    /// execution scope has no grant for a credential of the server on this computer;
    /// credentialUnavailable: granted, but its value could not be read; grantChanged: the grant
    /// changed after the round was prepared; unsafeValue: a setting holds ${, which an Agent
    /// program would replace with one of its own environment variables; commandNotFound: the
    /// command is not found on the computer that runs the role; cannotDisable: a vendor global
    /// server RawDesk cannot turn off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<McpConnectionReason>,

    pub source: Source,

    pub state: McpConnectionState,
}

/// noCredentials: the server names a credential, and the role's execution scope carries
/// none; notApproved: the server names a credential, and the owner has not saved it with
/// mcp.setServer as it now stands (a role added or changed it); notGranted: the role's
/// execution scope has no grant for a credential of the server on this computer;
/// credentialUnavailable: granted, but its value could not be read; grantChanged: the grant
/// changed after the round was prepared; unsafeValue: a setting holds ${, which an Agent
/// program would replace with one of its own environment variables; commandNotFound: the
/// command is not found on the computer that runs the role; cannotDisable: a vendor global
/// server RawDesk cannot turn off.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum McpConnectionReason {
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
pub enum McpConnectionState {
    Connected,

    Failed,

    #[serde(rename = "notConnected")]
    NotConnected,

    Pending,

    Submitted,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SettingsEvidenceState {
    Effective,

    Submitted,
}

/// The workspace holder returns volume and file identifiers as lossless strings after
/// resolving the reference locally.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedWorkspace {
    pub file_id: String,

    pub volume_id: String,

    pub workspace: WorkspaceRef,
}

/// A missing feature has no measurement. Each native child capability is reported
/// separately, including unknowns.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessCapabilities {
    pub features: Features,

    pub runtime: RuntimeIdentity,

    pub runtime_source_ref: String,

    pub subagents: SubagentCapabilities,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Features {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fork: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub interrupt: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub intervene: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence_input: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub open: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pre_execution_approval: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reconcile: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub replay: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume: Option<CapabilityEvidence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<CapabilityEvidence>,
}

/// A conclusive claim must resolve to a matching measurement for this runtime and capability.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_ref: Option<String>,

    pub state: CapabilityEvidenceState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CapabilityEvidenceState {
    #[serde(rename = "observedOnly")]
    ObservedOnly,

    Supported,

    Unknown,

    Unsupported,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentCapabilities {
    pub independent_stop: CapabilityEvidence,

    pub output: CapabilityEvidence,

    pub pre_execution_approval: CapabilityEvidence,

    pub start: CapabilityEvidence,

    pub terminal: CapabilityEvidence,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentReport {
    pub child: SubagentRef,

    pub event: SubagentReportEvent,

    pub header: FrameHeader,

    pub kind: SubagentReportKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,

    pub session: HostSession,

    pub source_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub stop_outcome: Option<StopOutcome>,

    pub target: VendorRoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<Terminal>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub usage: Option<MeterReading>,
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
pub enum SubagentReportEvent {
    #[serde(rename = "approvalPending")]
    ApprovalPending,

    Output,

    Start,

    #[serde(rename = "stopReply")]
    StopReply,

    Terminal,

    Usage,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SubagentReportKind {
    #[serde(rename = "driver.subagent")]
    DriverSubagent,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StopOutcome {
    Acknowledged,

    Rejected,

    Unconfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Terminal {
    Completed,

    Failed,

    Stopped,
}

/// rawSourceId identifies the original measurement before normalization, meterSequence
/// orders it on that meter. The normalized reading retains its consumption and source IDs.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeterReading {
    pub meter_sequence: i64,

    pub parent_inclusion: ParentInclusion,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_source_id: Option<String>,

    pub raw_source_id: String,

    pub reading: UsageReading,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentInclusion {
    Included,

    Independent,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountReport {
    pub account: AccountState,

    pub header: FrameHeader,

    pub kind: AccountReportKind,

    pub session: HostSession,

    pub target: VendorRoundRef,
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

    pub state: AccountStateState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub windows: Option<Vec<WindowReading>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AccountStateState {
    Available,

    Cooldown,

    Exhausted,

    #[serde(rename = "loginRequired")]
    LoginRequired,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum AccountReportKind {
    #[serde(rename = "driver.accountState")]
    DriverAccountState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageReport {
    pub header: FrameHeader,

    pub kind: UsageReportKind,

    pub session: HostSession,

    pub target: VendorRoundRef,

    pub usage: MeterReading,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum UsageReportKind {
    #[serde(rename = "driver.meterReading")]
    DriverMeterReading,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandoffStatus {
    pub blockers: Vec<LiveResource>,

    pub positions: Vec<StreamPosition>,

    pub session: HostSession,

    pub state: HandoffStatusState,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveResource {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub child: Option<SubagentRef>,

    pub kind: LiveResourceKind,

    pub request_id: String,

    pub source_ref: String,

    pub state: LiveResourceState,

    /// Engine-assigned ID for this generation of the native child, used with its parent target
    /// by occupancy.stopSubagent. Omitted until assigned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub subagent_id: Option<String>,

    pub target: VendorRoundRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveResourceKind {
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
pub enum LiveResourceState {
    Live,

    Unconfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum HandoffStatusState {
    Active,

    Blocked,

    #[serde(rename = "pendingRecovery")]
    PendingRecovery,

    Released,
}

/// An ordinary request for answers from the live vendor session. Secret fields expose their
/// field IDs and accept only an authorized credential reference.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FormPending {
    pub fields: Vec<RequestedField>,

    pub header: FrameHeader,

    pub kind: FormPendingKind,

    pub parameter_digest: String,

    pub session: HostSession,

    pub source_ref: String,

    pub target: VendorRoundRef,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestedField {
    pub field_id: String,

    pub kind: RequestedFieldKind,

    pub label: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<OptionElement>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestedFieldKind {
    Choice,

    Secret,

    Text,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OptionElement {
    pub label: String,

    pub option_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum FormPendingKind {
    #[serde(rename = "driver.formPending")]
    DriverFormPending,
}
