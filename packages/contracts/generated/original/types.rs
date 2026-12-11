/// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadRoundsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_sequence: Option<i64>,

    /// This progress reading’s sourceSequence, returned in position.filter.atSourceSequence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_source_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_watermark: Option<i64>,

    /// Previous page position.nextCursor. History pages contain up to 20 rounds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub part: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundActivitySnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_part: Option<i64>,

    pub position: SnapshotPosition,

    pub rounds: Vec<RoundActivityView>,

    /// UTF-8 slice of the serialized item or progress reading for the requested source.
    /// offsetBytes and totalBytes refer to that JSON. bodyBytes and vendorResultBytes refer to
    /// the original unescaped fields.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_chunk: Option<SourceChunk>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotPosition {
    pub complete: bool,

    pub connection_generation: i64,

    pub filter: HashMap<String, Option<serde_json::Value>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,

    pub snapshot_id: String,

    pub target: TargetAddress,

    pub watermark: i64,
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
#[serde(rename_all = "camelCase")]
pub struct RoundActivityView {
    pub items: Vec<RoundActivityItem>,

    /// Latest progress for tools whose final result has not arrived (a background launch's
    /// placeholder result does not count) and tasks without a completion notification. Omitted
    /// when no such progress is available.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_progress: Option<Vec<ToolProgressReading>>,

    pub round: RoundRef,

    pub state: State,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_source_id: Option<String>,

    pub unavailable: Vec<Unavailable>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_turn: Option<VendorTurnCause>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundActivityItem {
    pub activity: ActivityDetail,

    pub body: String,

    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    pub holder: InstanceAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<RoleAddress>>,

    pub record_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_source_ids: Option<Vec<String>>,

    pub round: RoundRef,

    pub source_id: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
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
pub enum State {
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
pub struct Unavailable {
    pub field: String,

    pub reason: Reason,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum Reason {
    #[serde(rename = "厂商未提供")]
    Empty,
}

/// This round carries a turn the vendor started on its own after parentRound ended. adopted:
/// the round was opened for that turn. joined: the turn ran on this round before its own
/// input.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorTurnCause {
    pub disposition: Disposition,

    pub parent_round: RoundRef,

    pub task_ids: Vec<String>,

    pub vendor_turn_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Disposition {
    Adopted,

    Joined,
}

/// UTF-8 slice of the serialized item or progress reading for the requested source.
/// offsetBytes and totalBytes refer to that JSON. bodyBytes and vendorResultBytes refer to
/// the original unescaped fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceChunk {
    pub body_bytes: i64,

    pub offset_bytes: i64,

    pub source_id: String,

    pub text: String,

    pub total_bytes: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_result_bytes: Option<i64>,
}

/// Identify the start by record ID or by its source on the holder. The receiver authorizes
/// the start, each explicit edge and each returned endpoint.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub direction: Option<Direction>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relations: Option<Vec<RelationKind>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<Source>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Direction {
    Both,

    Incoming,

    Outgoing,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RelationKind {
    #[serde(rename = "approvalAction")]
    ApprovalAction,

    Corrects,

    #[serde(rename = "dispatchDelivery")]
    DispatchDelivery,

    Reply,

    Supplements,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Source {
    pub holder: InstanceAddress,

    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphResult {
    pub edges: Vec<OriginalRelation>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandError>,

    pub items: Vec<OriginalRecord>,

    pub position: SnapshotPosition,

    pub retrieval_type: RetrievalType,

    pub status: Status,
}

/// Directed from the reply, delivery, approval or correction to the original record. Both
/// IDs name records in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalRelation {
    pub edge_id: String,

    pub from_record_id: String,

    pub kind: RelationKind,

    pub to_record_id: String,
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

/// A holder assigns one record ID per source object, independent of text. Preserve the
/// verbatim final body and the context known at commit, including messages written before a
/// round.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OriginalRecord {
    pub author: MessageAuthor,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    pub holder: InstanceAddress,

    pub kind: OriginalRecordKind,

    pub occurred_at_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_ref: Option<String>,

    pub record_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<RoleAddress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_version: Option<String>,

    pub source_id: String,

    pub world_id: String,
}

/// The owner, role or system that sent the message. For a role, subjectId is its stable
/// roleId.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAuthor {
    pub device_id: String,

    pub instance_id: String,

    pub kind: AuthorKind,

    pub subject_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthorKind {
    Owner,

    Role,

    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OriginalRecordKind {
    Action,

    Approval,

    Assignment,

    Correction,

    Delivery,

    #[serde(rename = "result")]
    KindResult,

    Message,

    Rejection,

    Reply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RetrievalType {
    Graph,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Empty,

    Error,

    #[serde(rename = "ok")]
    StatusOk,
}
