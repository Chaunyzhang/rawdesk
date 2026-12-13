/// Generated from packages/contracts/schema/intervention.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryStatus {
    /// Read from the correction original and its corrects relation, independently of the
    /// letter's delivery rows.
    pub corrections: Vec<Correction>,

    /// The target role's in-flight deliveries within rounds.
    pub messages: Vec<MessageDelivery>,

    /// Visible cross-world deliveries at this snapshot, in flight or whole-letter complete.
    /// Omitted when no visible peer letter matches.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer_deliveries: Option<Vec<PeerDeliveryEvidence>>,

    pub position: SnapshotPosition,

    /// Each processed, visible local letter once.
    pub processed: Vec<ProcessedMessage>,
}

/// The message references the committed delivery to the original action’s role. Owner-only
/// mail creates no role delivery. The correction text stays in the message.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Correction {
    pub command_id: String,

    pub message: MailboxRef,

    pub original_action: OriginalSource,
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
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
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
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

/// Each recipient and message keeps its own evidence, including when several messages enter
/// one round together.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageDelivery {
    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence_ref: Option<String>,

    pub message: MailboxRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<RoleNotReadyReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    pub state: MessageDeliveryState,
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
pub enum MessageDeliveryState {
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

/// The sender commit, target commit, contiguous acknowledgement, attachment availability and
/// role consumption are independent facts. An omitted report has not been observed. A
/// processed letter carries the receiver world's completion position and no role receipts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerDeliveryEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<PeerAttachmentEvidence>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_position: Option<FactPosition>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub confirmed_through: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub gaps: Option<Vec<PeerSequenceGap>>,

    pub mail: PeerMailRecord,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roles: Option<Vec<RecipientReceipt>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub send_status: Option<PeerSendStatus>,

    pub state: ConversationMailState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_for_peer: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub waiting_reason: Option<PeerWaitingReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerAttachmentEvidence {
    pub asset: ScopedArtifactRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<ChunkProgress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready_receipt: Option<ReceiptRef>,

    pub state: PeerAttachmentEvidenceState,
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

/// One immutable version. digest is SHA-256 of the artifact bytes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersionRef {
    pub artifact_id: String,

    pub digest: String,

    pub holder: InstanceAddress,

    pub version: i64,
}

/// Offsets and digests refer to the bound manifest. Only verified durable chunks count.
/// ready requires a verified, readable version on the receiver.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkProgress {
    pub asset: ScopedArtifactRef,

    pub missing: Vec<ChunkRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub readable_as: Option<ScopedArtifactRef>,

    pub ready: bool,

    pub received: Vec<ChunkRef>,

    pub upload_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkRef {
    pub digest: String,

    pub length: i64,

    pub offset: i64,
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
pub enum PeerAttachmentEvidenceState {
    Pending,

    Ready,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactPosition {
    pub commit_sequence: i64,

    pub ordinal: i64,
}

/// Inclusive missing source sequence interval above the contiguous acknowledgement.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerSequenceGap {
    pub first: i64,

    pub last: i64,
}

/// Stable occurrence, reused across connections. A sequence starts at 1 for each directed
/// source generation and target. Sender and receiver commits belong to separate databases.
/// Absence of the target commit means unconfirmed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerMailRecord {
    pub command_id: String,

    pub params_digest: String,

    pub source: WorldAddress,

    pub source_commit_sequence: i64,

    pub source_generation: i64,

    pub source_sequence: i64,

    pub target: WorldAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_commit_sequence: Option<i64>,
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
pub struct RecipientReceipt {
    pub commit_sequence: i64,

    pub member_version: i64,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_mode: Option<ReadMode>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_round: Option<RoundRef>,

    pub recipient: RoleAddress,

    pub status: Status,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadMode {
    Insert,

    Start,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Consumed,

    Pending,

    Received,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PeerSendStatus {
    Cancelled,

    Confirmed,

    #[serde(rename = "needsReconciliation")]
    NeedsReconciliation,

    #[serde(rename = "possiblySent")]
    PossiblySent,

    Queued,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConversationMailState {
    #[serde(rename = "inFlight")]
    InFlight,

    Processed,
}

/// Latest evidence explaining the wait. A missing current connection observation does not
/// prove the peer offline.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PeerWaitingReason {
    #[serde(rename = "connectionNotObserved")]
    ConnectionNotObserved,

    #[serde(rename = "peerOffline")]
    PeerOffline,

    #[serde(rename = "protocolUnsupported")]
    ProtocolUnsupported,

    #[serde(rename = "receiptPending")]
    ReceiptPending,

    #[serde(rename = "trustRevoked")]
    TrustRevoked,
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

/// A local letter whose whole-letter processing is complete. It carries no body, recipients
/// or per-role receipts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessedMessage {
    pub completed_position: FactPosition,

    pub conversation_id: String,

    pub message_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerDeliveryLookup {
    pub command_id: String,

    pub source: WorldAddress,

    pub source_generation: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryLookup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommandLookup {
    pub command_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InterruptParams {
    pub round: RoundRef,
}

/// The last control is kept with the addressed round. Live readings are present while the
/// supervisor can sample that same tree and round.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ControlReadings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_control: Option<InterruptReceipt>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub live: Option<LiveControlReadings>,

    pub round: RoundRef,
}

/// A cancel reply and the terminal report for the selected original round are independent
/// and can arrive in either order.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptReceipt {
    pub cancel_state: CancelState,

    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_ref: Option<String>,

    pub round: RoundRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<RoundEnd>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree_control: Option<TreeControlEvidence>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CancelState {
    #[serde(rename = "awaitingReady")]
    AwaitingReady,

    Sent,

    Unconfirmed,

    #[serde(rename = "vendorAcknowledged")]
    VendorAcknowledged,

    #[serde(rename = "withdrawnBeforeSend")]
    WithdrawnBeforeSend,
}

/// Terminal evidence from the selected driver.terminal report. Preserve the classified
/// vendor error on failure.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundEnd {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<TerminalFailure>,

    pub source_ref: String,

    pub state: RoundEndState,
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
#[serde(rename_all = "snake_case")]
pub enum RoundEndState {
    Completed,

    Failed,

    Interrupted,
}

/// controlMs runs from opening the independent control connection to the matching OS
/// response. commitMs is measured through the world writer's commit acknowledgement.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeControlEvidence {
    /// Raw-output consumer positions sampled immediately after the OS response, before
    /// confirming vendor termination.
    pub awaiting_vendor: AwaitingVendor,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_ms: Option<f64>,

    pub control_ms: f64,

    pub receipt: TreeControlReceipt,
}

/// Raw-output consumer positions sampled immediately after the OS response, before
/// confirming vendor termination.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AwaitingVendor {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub positions: Option<Vec<StreamPosition>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub round: RoundRef,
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

/// The OS control response and durable round termination are independent facts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeControlReceipt {
    pub header: FrameHeader,

    pub kind: Kind,

    pub outcome: Outcome,

    pub persisted: bool,

    pub round: RoundRef,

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
pub enum Kind {
    #[serde(rename = "tree.controlReceipt")]
    TreeControlReceipt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    #[serde(rename = "osAcknowledged")]
    OsAcknowledged,

    Unconfirmed,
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
pub struct LiveControlReadings {
    pub positions: Vec<StreamPosition>,

    pub processes: Vec<ProcessMemory>,

    pub tree: TreeRef,

    pub unconfirmed_bytes: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessMemory {
    pub pid: i64,

    pub process: Process,

    /// Resident bytes at sampling time. Null when the OS could not supply a reading.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rss_bytes: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Process {
    Cli,

    #[serde(rename = "driverHost")]
    DriverHost,

    Engine,

    Proxy,

    Supervisor,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AttemptLookup {
    pub attempt_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InterruptStatusLookup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,
}
