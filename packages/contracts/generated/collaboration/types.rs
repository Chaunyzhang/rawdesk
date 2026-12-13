/// Generated from packages/contracts/schema/collaboration.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

pub type SourceCursor = Option<serde_json::Value>;

/// Submit on the sender's world. destination is the holder of the addressed conversation,
/// including when there are no named recipients. The scoped immutable references travel
/// independently of the letter.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerSendParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ScopedArtifactRef>>,

    pub destination: WorldAddress,

    pub message: SendMessageParams,
}

/// Open this immutable version on its holding device under the current authorization for
/// scope.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScopedArtifactRef {
    pub scope: ExecutionScope,

    pub version: ArtifactVersionRef,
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

/// One immutable version. digest is SHA-256 of the artifact bytes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersionRef {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldAddress {
    pub device_id: String,

    pub instance_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageParams {
    /// Ask one local role for a reply.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<bool>,

    /// Owner uploads from artifacts.upload. Only the owner may attach; sending binds each one to
    /// this message's scope.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    pub message_id: String,

    /// Recipient roles. In local mail, an empty list is rejected from roles and accepted only
    /// from the owner, recording the owner's message in this conversation with no role delivery
    /// or wakeup.
    pub recipients: Vec<RoleAddress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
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
#[serde(rename_all = "camelCase")]
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRef {
    pub owner_device_id: String,

    /// POSIX path under the registered root. Use . for the root itself.
    pub relative_path: String,

    pub root_id: String,
}

/// Providing a collector opens a blind discussion. Membership changes preserve the original
/// collector of each earlier reply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenConversationParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collector: Option<MessageAuthor>,

    pub conversation_id: String,

    pub members: Vec<MessageAuthor>,
}

/// The owner, role or system that sent the message. For a role, subjectId is its stable
/// roleId.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAuthor {
    pub device_id: String,

    pub instance_id: String,

    pub kind: RecipientKind,

    pub subject_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecipientKind {
    Owner,

    Role,

    System,
}

/// Replace the named membership at expectedVersion. Existing letters retain their original
/// version.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetMembersParams {
    pub conversation_id: String,

    pub members: Vec<MessageAuthor>,
}

/// Absence of kind denotes legacy expanding membership. Blind groups name the collector;
/// only positive historical evidence yields a snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MembershipSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collector: Option<MessageAuthor>,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<MembershipSnapshotKind>,

    pub members: Vec<MessageAuthor>,

    pub member_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MembershipSnapshotKind {
    Blind,

    Group,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListConversationsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMembersParams {
    pub conversation_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConversationList {
    pub items: Vec<ConversationSummary>,

    pub position: SnapshotPosition,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collector: Option<MessageAuthor>,

    pub conversation_id: String,

    /// Absent if the creation time was not recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,

    pub kind: MembershipSnapshotKind,

    /// Null if there are no visible messages. Absent if the latest visible message has no
    /// recorded time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_message_at_ms: Option<i64>,

    pub members: Vec<MessageAuthor>,

    pub member_version: i64,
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

/// Post to the frozen group membership. Only mentions request a wake.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupPostParams {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    pub kind: GroupPostParamsKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    pub message_id: String,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum GroupPostParamsKind {
    Post,
}

/// File the private blind reply into isolated memory storage with restricted source
/// visibility. Resolve author and collector on the writer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlindReplyParams {
    pub body: String,

    pub conversation_id: String,

    pub kind: BlindReplyParamsKind,

    pub reply_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_refs: Option<Vec<RecordSourceRef>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlindReplyParamsKind {
    #[serde(rename = "blindReply")]
    BlindReply,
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

/// The designated collector publishes to the selected recipients in this snapshot. Each
/// recipient gets one delivery even on overlapping reveals.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealParams {
    pub conversation_id: String,

    pub kind: RevealParamsKind,

    pub member_version: i64,

    pub message_id: String,

    pub recipients: Vec<RoleAddress>,

    pub reply_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RevealParamsKind {
    Reveal,
}

/// The public replay record contains only non-sensitive identifiers.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlindReplyReceipt {
    pub conversation_id: String,

    pub receipt: ReceiptRef,

    pub reply_id: String,
}

/// The original command receipt on this world writer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptRef {
    pub command_id: String,

    pub commit_sequence: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealReceipt {
    pub conversation_id: String,

    pub deliveries: Vec<RevealDelivery>,

    pub reply_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevealDelivery {
    pub conversation_id: String,

    pub mail: MailboxRef,

    pub member_version: i64,

    pub receipt: ReceiptRef,

    pub reply_id: String,
}

/// A message in a particular role mailbox. The stable role stays the addressee after its
/// occupant or session changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxRef {
    pub conversation_id: String,

    pub message_id: String,

    pub role: RoleAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferParams {
    pub action_id: String,

    pub assignment_id: String,

    pub reason: String,

    /// Expected assignments.state row version. Until that row exists, compare the original
    /// assignments.assignment row version.
    pub state_version: i64,

    pub to_role: RoleAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WithdrawAssignmentParams {
    pub action_id: String,

    pub assignment_id: String,

    pub reason: String,

    /// Expected assignments.state row version. Until that row exists, compare the original
    /// assignments.assignment row version.
    pub state_version: i64,
}

/// Use VersionedDeliveryParams only when an assignments.state row exists. stateVersion
/// identifies that row's version. Use DeliverParams without stateVersion for an assignment
/// without a state row. When assignments.state exists, deliveries from another role or after
/// withdrawal fail with WRITE_CONFLICT at assignment.assignee. claimVersion, if supplied,
/// identifies the first claim.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionedDeliveryParams {
    pub artifacts: Vec<ArtifactVersionRef>,

    pub assignment_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ScopedArtifactRef>>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub claim_version: Option<i64>,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reported: Option<ReportedWork>,

    pub state_version: i64,
}

/// References supplied by the delivery author. Holder-verified artifact versions are
/// returned in artifacts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportedWork {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tests: Option<Vec<TestResult>>,
}

/// Canonical remote repository identity and the PR number within it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullRequestRef {
    pub number: i64,

    pub repository: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestResult {
    pub command: String,

    pub result: String,
}

/// The role writes its report in body and may offer its own reply options. Address an owner
/// decision or an ordinary question to a selected role.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AskParams {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub conversation_id: String,

    pub item_id: String,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    pub recipient: MessageAuthor,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_kind: Option<RequestKind>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    Decision,

    Question,
}

/// List each requested material with its reason.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestMaterialParams {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub conversation_id: String,

    pub item_id: String,

    pub materials: Vec<MaterialRequest>,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    pub recipient: MessageAuthor,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaterialRequest {
    pub content: String,

    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ForwardItemParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,

    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    pub invitee: RoleAddress,

    pub item_id: String,

    pub kind: ForwardItemParamsKind,

    pub message_id: String,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ForwardItemParamsKind {
    Forward,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpinionParams {
    pub body: String,

    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    pub item_id: String,

    pub kind: OpinionParamsKind,

    pub message_id: String,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OpinionParamsKind {
    Opinion,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerItemParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,

    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    pub item_id: String,

    pub kind: AnswerItemParamsKind,

    pub message_id: String,

    #[serde(rename = "option")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub answer_item_params_option: Option<String>,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AnswerItemParamsKind {
    Answer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecideItemParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,

    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    pub item_id: String,

    pub kind: DecideItemParamsKind,

    pub message_id: String,

    #[serde(rename = "option")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decide_item_params_option: Option<String>,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DecideItemParamsKind {
    Decision,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkipItemParams {
    pub cause_id: String,

    pub cause_kind: CauseKind,

    pub item_id: String,

    pub kind: SkipItemParamsKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CauseKind {
    Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SkipItemParamsKind {
    Skip,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WithdrawItemParams {
    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    pub item_id: String,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    /// Original record referred to by causeId, when already collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitParams {
    pub condition: WaitCondition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    pub scope: ExecutionScope,

    pub wait_id: String,
}

/// A deadline is an absolute UTC time in milliseconds. A quorum counts matching distinct
/// replies from the named sources. Delivery and acceptance refer to the latest current
/// delivery of one visible assignment.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitCondition {
    /// Match only a delivery or acceptance committed strictly later. For rework use the return
    /// receipt's commitSequence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub after_commit_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conditions: Option<Vec<WaitCondition>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub count: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub dedupe_key: Option<String>,

    /// For acceptance, require this exact delivery.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery_id: Option<String>,

    pub kind: WaitConditionKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sources: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WaitConditionKind {
    Acceptance,

    #[serde(rename = "allOf")]
    AllOf,

    #[serde(rename = "anyOf")]
    AnyOf,

    Deadline,

    Delivery,

    Quorum,
}

/// One JSON object on stdout. Neighboring pages may overlap. The event ID is stable within
/// its source.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourcePage {
    pub events: Vec<SourceEvent>,

    pub next_cursor: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceEvent {
    pub event_id: String,

    /// UTC Unix milliseconds supplied by the source.
    pub occurred_at: i64,

    pub payload: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateScheduleParams {
    pub active: bool,

    pub kind: UpdateScheduleParamsKind,

    pub rule: ScheduleRule,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateScheduleParamsKind {
    Schedule,
}

/// localTime is the first local date/time in the named IANA timeZone. Omit recurrence for a
/// single occurrence or supply an RFC 5545 RRULE.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRule {
    pub gap: Gap,

    pub local_time: String,

    pub missed: Missed,

    pub overlap: Overlap,

    pub prompt: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub recurrence: Option<String>,

    pub rule_id: String,

    pub scope: ExecutionScope,

    pub time_zone: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Gap {
    #[serde(rename = "nextValid")]
    NextValid,

    Skip,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Missed {
    #[serde(rename = "catchUp")]
    CatchUp,

    Coalesce,

    Skip,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Overlap {
    Both,

    Earlier,

    Later,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateSourceParams {
    pub active: bool,

    pub kind: UpdateSourceParamsKind,

    pub source: SourceDefinition,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateSourceParamsKind {
    Source,
}

/// The target role owns this local command in the named scope and workspace. Only grants
/// valid for that scope can be requested. Credentials are references.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDefinition {
    pub argv: Vec<String>,

    pub credential_refs: Vec<String>,

    pub executable: String,

    pub scope: ExecutionScope,

    pub source_id: String,

    pub workspace: WorkspaceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UpdateLoopParams {
    pub kind: UpdateLoopParamsKind,

    #[serde(rename = "loop")]
    pub update_loop_params_loop: LoopRule,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UpdateLoopParamsKind {
    Loop,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopRule {
    pub active: bool,

    pub loop_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    pub scope: ExecutionScope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveWakeParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,
}

/// Omit the selector to read all wakeups for the addressed role.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeStatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeStatus {
    pub loops: Vec<LoopRegistration>,

    pub occurrences: Vec<WakeOccurrence>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pause_reason: Option<String>,

    pub schedules: Vec<ScheduleRegistration>,

    pub sources: Vec<SourceRegistration>,

    pub waits: Vec<WaitRegistration>,

    pub watermark: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LoopRegistration {
    #[serde(rename = "loop")]
    pub loop_registration_loop: LoopRule,

    pub role: RoleAddress,

    pub version: i64,
}

/// The original receipt and source identity stay with this occurrence across admission and
/// replay. scheduledAt includes its UTC offset.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WakeOccurrence {
    pub action_id: String,

    pub due_at_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub input_position: Option<i64>,

    pub kind: WakeOccurrenceKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub loop_id: Option<String>,

    pub occurred_at: i64,

    pub occurrence_id: String,

    pub payload: Option<serde_json::Value>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub receipt: ReceiptRef,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_version: Option<i64>,

    /// Local scheduled time with an explicit UTC offset.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scheduled_at: Option<String>,

    pub scope: ExecutionScope,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,

    pub status: WakeOccurrenceStatus,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_attempt_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WakeOccurrenceKind {
    Loop,

    Schedule,

    Source,

    Wait,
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
#[serde(rename_all = "snake_case")]
pub enum WakeOccurrenceStatus {
    Dispatched,

    Pending,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRegistration {
    pub active: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_due_at_ms: Option<i64>,

    pub role: RoleAddress,

    pub rule: ScheduleRule,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SourceRegistration {
    pub active: bool,

    pub cursor: Option<serde_json::Value>,

    pub role: RoleAddress,

    pub source: SourceDefinition,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WaitRegistration {
    pub condition: WaitCondition,

    pub missing_sources: Vec<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_due_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occurrence_id: Option<String>,

    pub role: RoleAddress,

    pub round: RoundRef,

    pub scope: ExecutionScope,

    pub seen_sources: Vec<String>,

    pub seen_through: i64,

    pub status: WaitRegistrationStatus,

    pub wait_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WaitRegistrationStatus {
    Expired,

    Pending,

    Satisfied,
}

/// settings always carries events and mutedRoles. kinds lists the inbox item kinds that
/// belong to each event; kinds not listed never notify. The engine only records
/// NotificationIntent for question (including decision asks) and material request cards; the
/// desktop classifies all other categories using kinds. done has no inbox kinds: deliveries
/// and RAW replies are found in conversations.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationStatus {
    /// Inbox item kinds belonging to each event. The engine only records NotificationIntent for
    /// question and material cards (inbox.ask and inbox.requestMaterial); the desktop classifies
    /// all other categories using kinds.
    pub kinds: Kinds,

    pub settings: NotificationSettings,

    pub version: i64,
}

/// Inbox item kinds belonging to each event. The engine only records NotificationIntent for
/// question and material cards (inbox.ask and inbox.requestMaterial); the desktop classifies
/// all other categories using kinds.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Kinds {
    pub owner_action: Vec<String>,

    pub problems: Vec<String>,

    pub system: Vec<String>,
}

/// enabled turns system notifications on, sound plays with them. events turns each kind of
/// event on or off; mutedRoles are role IDs of this world whose events never notify, while
/// their items still reach the inbox. A change that leaves events or mutedRoles out keeps
/// their current values. A world that has never set them notifies: enabled on, sound off,
/// ownerAction and problems on, done and system off, no muted roles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationSettings {
    pub enabled: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<NotificationEvents>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_roles: Option<Vec<String>>,

    pub sound: bool,
}

/// ownerAction: the owner has to act (approval, material, question, decision, form,
/// permission). done: a delivery handed to the owner or a reply of RAW. problems: an Agent
/// error, a login or quota that ran out, a budget at its line, a role without an Agent.
/// system: RawDesk itself, such as a failed update.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationEvents {
    pub done: bool,

    pub owner_action: bool,

    pub problems: bool,

    pub system: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotificationStatusParams {
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KeepAwakeStatusParams {
}

/// roles are working now: a round is starting or open, or an unpaused wake waits to start
/// one without backoff. nextWakeAtMs is the earliest pending wake, wait deadline, or backoff
/// retry due within the lead time. holding is true when keepAwake is on, the platform is
/// supported and roles or nextWakeAtMs are present.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeStatus {
    pub holding: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_wake_at_ms: Option<i64>,

    pub roles: Vec<RoleAddress>,

    pub settings: KeepAwakeSettings,

    pub supported: bool,

    pub version: i64,
}

/// keepAwake is off when the world has never set it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeSettings {
    pub keep_awake: bool,
}

/// Emitted only for question (including decision asks) and material request cards
/// (inbox.ask, inbox.requestMaterial, and their replies); the desktop classifies other
/// categories using NotificationStatus.kinds. Deduplicate by itemId, itemVersion and target.
/// Resolve visible content only for its authenticated reader.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NotificationIntent {
    pub conversation_id: String,

    pub item_id: String,

    pub item_version: i64,

    pub source_role: RoleAddress,

    pub target: MessageAuthor,
}

/// The role chat and the unified inbox display this same item ID. Owner-private items
/// require the trusted control connection.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxItem {
    pub body: String,

    pub conversation_id: String,

    /// Unix time in milliseconds at the engine write.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at_ms: Option<i64>,

    pub item_id: String,

    /// Kinds produced by RawDesk are listed in examples. Readers preserve other nonempty values
    /// for compatibility.
    pub kind: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub materials: Option<Vec<MaterialRequest>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<MailboxRef>,

    /// Original tool call reference and full input for an execution.permissionPending card, so
    /// the owner can inspect the complete request and jump straight to the round and tool call.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_request: Option<PermissionRequestRef>,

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
    pub responses: Option<Vec<ItemResponse>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    /// For organization.changed this is the activity event ID. Its data.revisions lists the
    /// changed subjects, their new and previous versions and the author. Use revisions.read for
    /// the full before and after states.
    pub source_id: String,

    pub source_role: RoleAddress,

    pub status: InboxItemStatus,

    /// Unix time in milliseconds of the latest committed content or status change, when recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,

    pub visibility: Visibility,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub withdrawal_reason: Option<String>,

    pub world_id: String,
}

/// Original tool call reference and full input for an execution.permissionPending card, so
/// the owner can inspect the complete request and jump straight to the round and tool call.
///
/// Original tool call identity, full input, and vendor-offered approval options attached to
/// an execution.permissionPending card.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequestRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_path: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub child: Option<SubagentRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,

    pub input: HashMap<String, Option<serde_json::Value>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<ApprovalOption>>,

    pub round: RoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub supports_message: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,

    pub tool_call_id: String,

    pub tool_name: String,

    pub vendor_request_id: String,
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

/// Verbatim approval choice offered by a vendor for an approval request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalOption {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,

    pub kind: OptionKind,

    pub label: String,

    pub option_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<HashMap<String, Option<serde_json::Value>>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OptionKind {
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
#[serde(rename_all = "snake_case")]
pub enum QuestionState {
    Answered,

    Held,

    Pending,

    Skipped,

    Stopped,

    Withdrawn,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Resolution {
    Answered,

    Withdrawn,
}

/// Each response belongs to the original item. A forwarded opinion is distinct from the
/// authenticated owner’s final decision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ItemResponse {
    pub author: MessageAuthor,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,

    pub cause_id: String,

    pub cause_kind: MessageCauseKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub invitee: Option<RoleAddress>,

    pub kind: ItemResponseKind,

    pub mail: MailboxRef,

    #[serde(rename = "option")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_response_option: Option<String>,

    pub receipt: ReceiptRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ItemResponseKind {
    Answer,

    Decision,

    Forward,

    Opinion,

    Withdraw,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InboxItemStatus {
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
pub struct TodoGraph {
    pub assignment_id: String,

    pub edges: Vec<TodoDependency>,
}

/// An optional caller-selected status and dispatch describe the requested follow-up.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TodoDependency {
    pub dependent_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub dispatch: Option<DispatchParams>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub on_status: Option<String>,

    pub prerequisite_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DispatchParams {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub offered_to: Option<RoleAddress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub workspace: WorkspaceRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

/// Committed with the verified delivery on the owning world. The original delivery carries
/// the mailbox and readable host artifacts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDeliveryLink {
    pub assignment_id: String,

    pub delivery_id: String,

    pub remote_source: RemoteDeliverySource,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteDeliverySource {
    pub consumption_id: String,

    pub origin: RemoteRoundRef,

    pub original_request_id: String,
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
#[serde(rename_all = "camelCase")]
pub struct TreeRef {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReplyItemParams {
    SkipItemParams(SkipItemParams),
    ForwardItemParams(ForwardItemParams),
    OpinionParams(OpinionParams),
    AnswerItemParams(AnswerItemParams),
    DecideItemParams(DecideItemParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum UpdateWakeParams {
    UpdateScheduleParams(UpdateScheduleParams),
    UpdateSourceParams(UpdateSourceParams),
    UpdateLoopParams(UpdateLoopParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WakeRegistration {
    ScheduleRegistration(ScheduleRegistration),
    SourceRegistration(SourceRegistration),
    LoopRegistration(LoopRegistration),
}
