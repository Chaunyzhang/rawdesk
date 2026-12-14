/// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    /// Previously retained tag for the same page cursor. Opts into unchanged or entryOrder
    /// responses. First-page drafts are always read live.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub if_tag: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineSnapshot {
    pub entries: Vec<TimelineEntry>,

    /// Only with ifTag. Rebuild this page in this order. A nonnegative index references that
    /// exact prior page, -1 consumes the next returned entry. All other prior entries are
    /// discarded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub entry_order: Option<Vec<i64>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub history_tag: Option<String>,

    pub position: SnapshotPosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_draft: Option<SpeechDraft>,

    /// Reuse prior history and pagination. Empty entries carry no replacement. Apply the speech
    /// draft independently.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unchanged: Option<bool>,
}

/// An inserted letter is placed at its confirmed input commit. value.commitSequence remains
/// the original send commit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineEntry {
    pub commit_sequence: i64,

    pub kind: TimelineEntryKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_progress: Option<Vec<ToolProgressReading>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<State>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<ValueClass>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_state: Option<DeliveryState>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_mode: Option<ReadMode>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<RoleNotReadyReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<TimelineEntryStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub action: Option<Action>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Ask,

    Deliver,

    Dispatch,

    Rework,

    Send,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DeliveryState {
    Consumed,

    Dispatching,

    #[serde(rename = "needsReconciliation")]
    NeedsReconciliation,

    #[serde(rename = "nextRound")]
    NextRound,

    Queued,

    #[serde(rename = "vendorAccepted")]
    VendorAccepted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TimelineEntryKind {
    Action,

    Activity,

    #[serde(rename = "blindReply")]
    BlindReply,

    Card,

    Message,

    Round,

    Speech,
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
#[serde(rename_all = "snake_case")]
pub enum ReadMode {
    Insert,

    Start,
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
#[serde(rename_all = "camelCase")]
pub enum RoleNotReadyReason {
    #[serde(rename = "agentUnavailable")]
    AgentUnavailable,

    #[serde(rename = "loginRequired")]
    LoginRequired,

    #[serde(rename = "notConnected")]
    NotConnected,

    #[serde(rename = "quotaExhausted")]
    QuotaExhausted,

    #[serde(rename = "rateLimited")]
    RateLimited,

    #[serde(rename = "startFailed")]
    StartFailed,

    #[serde(rename = "workspaceUnavailable")]
    WorkspaceUnavailable,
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
#[serde(rename_all = "snake_case")]
pub enum TimelineEntryStatus {
    Consumed,

    Pending,

    Received,
}

/// Sender comes from the authenticated connection. Recipients and membership version are
/// fixed on commit.
///
/// Every scoped record carries an explicit world or node scope in this world.
///
/// Before reveal, the private reply is readable by its author, the designated collector, and
/// the owner authenticated over a trusted connection. Never an ordinary Message or activity
/// event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ValueClass {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activity: Option<ActivityDetail>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub holder: Option<InstanceAddress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,

    /// An empty list records a message for the world owner with no per-role delivery.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<RoleAddress>>,

    /// This letter’s original record once collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub related_source_ids: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask_status: Option<AskStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub materials: Option<Vec<ConversationMaterialRequest>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<ConversationMailboxRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub question_state: Option<QuestionState>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<ReceiptRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub released_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responses: Option<Vec<ConversationItemResponse>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_role: Option<RoleAddress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<ValueStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<Visibility>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub withdrawal_reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub collector: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_refs: Option<Vec<RecordSourceRef>>,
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
#[serde(rename_all = "snake_case")]
pub enum AskStatus {
    Answered,

    Closed,

    Pending,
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
pub struct ConversationMaterialRequest {
    pub content: String,

    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMailboxRef {
    pub conversation_id: String,

    pub message_id: String,

    pub role: RoleAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionState {
    Answered,

    Held,

    Pending,

    Skipped,

    Stopped,

    Withdrawn,
}

/// The original command receipt on this world writer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptRef {
    pub command_id: String,

    pub commit_sequence: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Resolution {
    Answered,

    Withdrawn,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationItemResponse {
    pub author: MessageAuthor,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,

    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub invitee: Option<RoleAddress>,

    pub kind: ConversationItemResponseKind,

    pub mail: ConversationMailboxRef,

    #[serde(rename = "option")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_item_response_option: Option<String>,

    pub receipt: ReceiptRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationItemResponseKind {
    Answer,

    Decision,

    Forward,

    Opinion,

    Withdraw,
}

/// Use holder and sourceId before the original collector has assigned a recordId.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordSourceRef {
    pub holder: InstanceAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ValueStatus {
    Open,

    Resolved,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Visibility {
    Node,

    Owner,

    World,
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
pub struct SpeechDraft {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,

    pub round_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub segment_id: Option<String>,

    pub sequence: i64,

    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineRound {
    pub commit_sequence: i64,

    pub kind: TimelineRoundKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_progress: Option<Vec<ToolProgressReading>>,

    pub round: RoundRef,

    pub state: State,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_source_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineRoundKind {
    Round,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineActivity {
    pub commit_sequence: i64,

    pub kind: TimelineActivityKind,

    pub value: RoundActivityItem,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineActivityKind {
    Activity,

    Speech,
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

/// An inserted letter is placed at its confirmed input commit. value.commitSequence remains
/// the original send commit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineMessage {
    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_state: Option<DeliveryState>,

    pub kind: TimelineMessageKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_mode: Option<ReadMode>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<RoleNotReadyReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<TimelineEntryStatus>,

    pub value: Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineMessageKind {
    Message,
}

/// Sender comes from the authenticated connection. Recipients and membership version are
/// fixed on commit.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Message {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask_status: Option<AskStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub command_id: String,

    pub commit_sequence: i64,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    pub member_version: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    pub message_id: String,

    /// An empty list records a message for the world owner with no per-role delivery.
    pub recipients: Vec<RoleAddress>,

    /// This letter’s original record once collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub sender: MessageAuthor,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineAction {
    pub action: Action,

    pub commit_sequence: i64,

    pub kind: TimelineActionKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<RoleNotReadyReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    pub value: Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineActionKind {
    Action,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineCard {
    pub commit_sequence: i64,

    pub kind: TimelineCardKind,

    pub value: ConversationOwnerItem,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimelineCardKind {
    Card,
}

/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationOwnerItem {
    pub body: String,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,

    pub item_id: String,

    pub kind: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub materials: Option<Vec<ConversationMaterialRequest>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<ConversationMailboxRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub question_state: Option<QuestionState>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<ReceiptRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipient: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub released_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolution: Option<Resolution>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responses: Option<Vec<ConversationItemResponse>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub source_id: String,

    pub source_role: RoleAddress,

    pub status: ValueStatus,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,

    pub visibility: Visibility,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub withdrawal_reason: Option<String>,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineBlindReply {
    pub commit_sequence: i64,

    pub kind: TimelineBlindReplyKind,

    pub value: BlindReplyView,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TimelineBlindReplyKind {
    #[serde(rename = "blindReply")]
    BlindReply,
}

/// Before reveal, the private reply is readable by its author, the designated collector, and
/// the owner authenticated over a trusted connection. Never an ordinary Message or activity
/// event.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlindReplyView {
    pub author: MessageAuthor,

    pub body: String,

    pub collector: MessageAuthor,

    pub conversation_id: String,

    pub member_version: i64,

    pub receipt: ReceiptRef,

    pub reply_id: String,

    pub source_refs: Vec<RecordSourceRef>,
}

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

    pub status: GraphResultStatus,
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
pub enum RetrievalType {
    Graph,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GraphResultStatus {
    Empty,

    Error,

    #[serde(rename = "ok")]
    StatusOk,
}
