/// Generated from packages/contracts/schema/work.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

/// Submit to the local role. dispatch.offeredTo is the full address of the other world's
/// role.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerDispatchParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ScopedArtifactRef>>,

    pub dispatch: DispatchClass,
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
pub struct DispatchClass {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    pub message_id: String,

    pub offered_to: RoleAddress,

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

/// File locally against the referenced original. Compare delivery.assignmentId, the
/// authenticated assignee and the origin ownership version before queuing its return.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerDeliverParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ScopedArtifactRef>>,

    pub delivery: DeliverParams,

    pub original: RemoteAssignmentRef,
}

/// The receiver loads the original return mailbox and registered artifact versions. Use
/// reported for the author's commit, tests or PR. Older text-only deliveries are also
/// readable. Deliver as the current assignee or, before claim, the addressed role. Withdrawn
/// and misaddressed submissions fail at assignment.assignee.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliverParams {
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

/// The origin mailbox identifies the issuing world, role and group conversation. Keep this
/// ownership version and its participants when the origin is offline.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteAssignmentRef {
    pub assignee: RoleAddress,

    pub assignment_id: String,

    pub origin: MailboxRef,

    pub ownership_version: i64,

    pub participants: Vec<RoleAddress>,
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

/// Return bytes with the supplied digest from the original execution workspace. A saved
/// revision also pins its historical identity and version.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterExecutionFileParams {
    pub assignment_id: String,

    pub execution_file: ExecutionFileClass,
}

/// A readable immutable revision on its holder. File and volume identifiers are lossless
/// strings.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ExecutionFileClass {
    pub digest: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<FileIdentity>,

    pub location: WorkspaceLocation,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileIdentity {
    pub file_id: String,

    pub volume_id: String,
}

/// A path under a registered root on exactly this holding instance. The holder resolves and
/// authorizes the actual object.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLocation {
    pub holder: InstanceAddress,

    pub relative_path: String,

    pub root_id: String,
}

/// Register only after the receiver verifies a locally durable copy or independently
/// readable reference for this exact version.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RegisterReceivedArtifactParams {
    pub transfer: ChunkManifest,
}

/// One upload identifies this exact scope, immutable asset, total byte length and ordered
/// partition. Each block and the entire version have independent SHA-256 digests. A
/// zero-byte asset has no blocks.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkManifest {
    pub asset: ScopedArtifactRef,

    pub byte_length: i64,

    pub chunks: Vec<ChunkRef>,

    pub upload_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkRef {
    pub digest: String,

    pub length: i64,

    pub offset: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadPeerArtifactParams {
    pub asset: ScopedArtifactRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<i64>,

    /// Defaults to stream. A path request uses the authenticated vendor session on the running
    /// machine.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<Mode>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<i64>,
}

/// Defaults to stream. A path request uses the authenticated vendor session on the running
/// machine.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Path,

    Stream,
}

/// byteLength is the total size of the immutable asset. digest is the SHA-256 of the actual
/// bytes in [offset, nextOffset). asset.version.digest covers the entire asset.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerArtifactChunk {
    pub asset: ScopedArtifactRef,

    pub byte_length: i64,

    pub bytes_base64: String,

    pub complete: bool,

    pub digest: String,

    pub next_offset: i64,

    pub offset: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub path_unavailable_reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_only_copy: Option<ReadOnlyArtifactCopy>,
}

/// Read-only path on the running machine for the authenticated session. leaseId identifies
/// its cleanup on expiry or revocation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadOnlyArtifactCopy {
    pub expires_at_ms: i64,

    pub lease_id: String,

    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OccupancyStatusesParams {
    pub role_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OccupancyStatuses {
    pub statuses: Vec<OccupancyStatus>,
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

    pub state: AttemptState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tree: Option<TreeRef>,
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
pub enum AttemptState {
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

    pub kind: KindEnum,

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
pub enum KindEnum {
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
    pub round: RoundRef,

    pub vendor_connection_generation: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_round_id: Option<String>,

    pub vendor_session_id: String,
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

    pub tree: TreeRef,

    pub vendor_instance_id: String,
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
    /// none; notApproved: the server names a credential, and the owner has not saved it with
    /// mcp.setServer as it now stands (a role added or changed it); notGranted: the role's
    /// execution scope has no grant for a credential of the server on this computer;
    /// credentialUnavailable: granted, but its value could not be read; grantChanged: the grant
    /// changed after the round was prepared; unsafeValue: a setting holds ${, which an Agent
    /// program would replace with one of its own environment variables; commandNotFound: the
    /// command is not found on the computer that runs the role; cannotDisable: a vendor global
    /// server RawDesk cannot turn off.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<Reason>,

    pub source: Source,

    pub state: McpServerState,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerListParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_only: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_role_ids: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkerList {
    pub position: SnapshotPosition,

    pub workers: Vec<WorkerView>,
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

/// An active worker exposes its current placement even before its first round.
/// occupancyGeneration comes from occupancy.current, independently of any attempt. Older
/// snapshots may omit it on the nested occupancy status.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerView {
    pub conversation_id: String,

    pub display_name: String,

    pub occupancy: OccupancyStatus,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupancy_generation: Option<i64>,

    pub worker: Worker,
}

/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Worker {
    pub archived: bool,

    pub base_role_id: String,

    pub command_id: String,

    pub initiator_role: RoleAddress,

    pub role: RoleAddress,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub version: i64,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpawnWorkerParams {
    pub base_role_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,

    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateParams {
    /// Optional base role ID for a created temporary role. Defaults to the initiator's
    /// defaultHelperRoleId.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_role_id: Option<String>,

    /// Your local source assignment. Reuse its authorized directory unless workspace is explicit.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_assignment_id: Option<String>,

    /// Optional observed version of parentAssignmentId.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_version: Option<i64>,

    /// The task the recipient role receives.
    pub prompt: String,

    /// Require this child's current acceptance before handing in the parent, including text-only
    /// hand-ins. Requires parentAssignmentId.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_review: Option<bool>,

    /// Short title. Names a temporary role created for it and heads the dispatch.
    pub task: String,

    /// An existing role ID in this world. Omit to create a temporary role.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,

    /// Optional current organization object version of the recipient specified by to.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DelegateResult {
    pub assignment_id: String,

    pub claimed: bool,

    pub conversation_id: String,

    pub created: bool,

    pub display_name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_assignment_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<RoleNotReadyReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_review: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    pub worker: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace_source: Option<WorkspaceSource>,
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
#[serde(rename_all = "snake_case")]
pub enum WorkspaceSource {
    Default,

    Explicit,

    Parent,
}

/// An omitted occupancyGeneration means the worker's current seat.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloseWorkerParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub occupancy_generation: Option<i64>,
}

/// Version zero means new rounds have never been paused for this role. Mail, running work
/// and child roles keep their own state.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DispatchStatus {
    pub paused: bool,

    pub role: RoleAddress,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoleControlParams {
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentListParams {
    /// Local owner only. Return just the latest matching id and an empty assignments array.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_only: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentList {
    pub assignments: Vec<Assignment>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_assignment_id: Option<String>,

    pub position: SnapshotPosition,
}

/// The original role and message fix the return mailbox. The writer row version controls
/// conditional changes. Memory identifies this dispatch by the origin role’s holding
/// instance and assignmentId.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Assignment {
    pub assignment_id: String,

    pub dispatch_command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub offered_to: Option<RoleAddress>,

    pub origin: MailboxRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub workspace: WorkspaceRef,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentRevisionParams {
    pub assignment_ids: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AssignmentRevisions {
    pub revisions: Vec<AssignmentRevision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentRevision {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub accepted_delivery_id: Option<String>,

    pub assignment_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_version: Option<i64>,

    pub state_version: i64,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentView {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions: Option<Vec<AssignmentAction>>,

    pub assignment: Assignment,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<ScopedArtifactRef>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub claim: Option<AssignmentClaim>,

    pub deliveries: Vec<DeliveryView>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub dependency_review: Option<DependencyReview>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub graph: Option<TodoGraph>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_delivery: Option<LastDelivery>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_rework: Option<LastRework>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_assignment_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<RoleNotReadyReason>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_original: Option<RemoteAssignmentRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub require_review: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub retry_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<AssignmentState>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub todos: Option<Vec<Todo>>,

    pub version: i64,

    pub worktrees: Vec<Worktree>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentAction {
    pub action_id: String,

    pub actor: MessageAuthor,

    pub assignment_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_role: Option<RoleAddress>,

    pub kind: AssignmentActionKind,

    pub reason: String,

    pub receipt: ReceiptRef,

    pub state_version: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub to_role: Option<RoleAddress>,
}

/// The owner, role or system that sent the message. For a role, subjectId is its stable
/// roleId.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageAuthor {
    pub device_id: String,

    pub instance_id: String,

    pub kind: Kind,

    pub subject_id: String,

    pub world_id: String,
}

/// Preserve the public TS and Rust name Kind for MessageAuthor.kind during generation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Owner,

    Role,

    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssignmentActionKind {
    Transfer,

    Withdraw,
}

/// The original command receipt on this world writer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptRef {
    pub command_id: String,

    pub commit_sequence: i64,
}

/// One claim per assignment. claimVersion is the assignment version committed by the winning
/// conditional write.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentClaim {
    pub assignment_id: String,

    pub claimant: AssignmentParticipant,

    pub claim_version: i64,

    pub command_id: String,
}

/// The target role and its current occupancy generation. Include the original round only
/// when the role itself invokes the operation in that round.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentParticipant {
    pub occupancy_generation: i64,

    pub role: RoleAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,
}

/// recordId is the memory.graph starting record once its committed source has been collected.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryView {
    pub artifacts: Vec<ArtifactVersion>,

    pub delivery: Delivery,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<Message>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub remote_source: Option<RemoteDeliverySource>,
}

/// Content and provenance as registered by the holder, independently of the lifetime of the
/// worker and checkout.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactVersion {
    pub assignment_id: String,

    pub byte_length: i64,

    pub commit: String,

    pub content_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestRef>,

    #[serde(rename = "ref")]
    pub artifact_version_ref: ArtifactVersionRef,

    pub tests: Vec<TestResult>,

    pub worktree_id: String,
}

/// sender identifies the addressed role. initiator is the authenticated author of the
/// delivery message in the dispatching role’s original mailbox. The delivery and the mail
/// carry the assignment as their cause. An optional claimVersion refers to the recorded
/// claim. Resolve the original record by the mailbox’s holding instance and deliveryId.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Delivery {
    pub artifacts: Vec<ArtifactVersionRef>,

    pub assignment_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub claim_version: Option<i64>,

    pub command_id: String,

    pub delivery_id: String,

    pub initiator: MessageAuthor,

    pub mail: MailboxRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reported: Option<ReportedWork>,

    pub sender: AssignmentParticipant,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub state_version: Option<i64>,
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

/// Only explicitly required dependencies. Ready before hand-in. Verified when the same
/// accepted revisions still back this hand-in. Independent of the review of this hand-in.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DependencyReview {
    pub accepted: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipts: Option<Vec<DependencyReceipt>>,

    pub required: i64,

    pub status: DependencyReviewStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DependencyReceipt {
    pub acceptance_id: String,

    pub assignment_id: String,

    pub delivery_id: String,

    pub state_version: i64,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DependencyReviewStatus {
    Changed,

    Pending,

    Ready,

    Verified,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastDelivery {
    /// A visible hand-in at the current revision came from a different role. Historical review
    /// is unchanged.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee_mismatch: Option<bool>,

    pub assignment_version: i64,

    /// Zero-based positions in the assignment's readable attachments for this delivery only.
    /// Omitted when unavailable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachment_indexes: Option<Vec<i64>>,

    pub delivery_id: String,

    /// Review of this exact delivery at the current assignment and ownership versions.
    /// Independent of claim status.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub review: Option<Review>,

    /// Engine-verified source acceptances at hand-in. All indexes refer to readable parent
    /// attachments. Registered after a return does not imply file creation time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_reviews: Option<Vec<SourceReview>>,

    pub state_version: i64,
}

/// Review of this exact delivery at the current assignment and ownership versions.
/// Independent of claim status.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Review {
    Accepted,

    Pending,

    Returned,

    Superseded,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceReview {
    pub acceptance_id: String,

    pub accepted_attachment_indexes: Vec<i64>,

    pub assignment_id: String,

    pub attachment_indexes: Vec<i64>,

    pub claimed: bool,

    pub delivery_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rework: Option<SourceRework>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceRework {
    pub assignment_version: i64,

    /// Delivery returned for rework.
    pub delivery_id: String,

    pub previous_attachment_indexes: Vec<i64>,

    pub registered_after_indexes: Vec<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LastRework {
    pub assignment_version: i64,

    pub delivery_id: String,

    pub message_id: String,
}

/// Current ownership. The first winning claim and the original return mailbox remain
/// separate immutable evidence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignee: Option<RoleAddress>,

    pub assignment_id: String,

    pub status: AssignmentStateStatus,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AssignmentStateStatus {
    Claimed,

    Offered,

    Withdrawn,
}

/// The caller supplies the display status and any acceptance criteria.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub acceptance: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifacts: Option<Vec<ArtifactVersionRef>>,

    pub assignment_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocker: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priority: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source: Option<MailboxRef>,

    pub status: String,

    pub title: String,

    pub todo_id: String,
}

/// The holder resolves both references and records the checked-out base and file identities.
/// A released checkout remains referencable.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Worktree {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment_id: Option<String>,

    pub base_commit: String,

    pub checkout: ResolvedWorkspace,

    pub holder: InstanceAddress,

    pub repository: ResolvedWorkspace,

    pub state: WorktreeState,

    pub version: i64,

    pub worker: RoleAddress,

    pub worktree_id: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorktreeState {
    Active,

    Released,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignmentKey {
    pub assignment_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReworkParams {
    pub assignment_id: String,

    pub body: String,

    pub message_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub assignment_id: Option<String>,

    pub base_revision: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub branch: Option<String>,

    pub checkout: WorkspaceRef,

    pub repository: WorkspaceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeKey {
    pub worktree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterArtifactParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_id: Option<String>,

    pub assignment_id: String,

    pub commit: String,

    pub file: WorkspaceRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestRef>,

    pub tests: Vec<TestResult>,

    pub worktree_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadArtifactParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub length: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub offset: Option<i64>,

    #[serde(rename = "ref")]
    pub read_artifact_params_ref: ArtifactVersionRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactChunk {
    pub artifact: ArtifactVersion,

    pub bytes_base64: String,

    pub complete: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_offset: Option<i64>,

    pub offset: i64,
}

/// Receiver-side binding of a role credential to its session, executing device and proxy.
/// Only the digest is stored.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionToken {
    pub execution: InstanceAddress,

    pub occupancy_generation: i64,

    pub revoked: bool,

    pub role: RoleAddress,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub session_id: String,

    pub token_digest: String,

    pub tree: TreeRef,

    pub world_id: String,
}

/// directory identifies the opened list target or find root, including an empty directory.
/// When present, revision pins that directory's location and identity on its holder and
/// includes the verified commit for a Git checkout.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceListing {
    pub directory: FileIdentity,

    pub entries: Vec<WorkspaceEntry>,

    pub position: SnapshotPosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<WorkspaceRevision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceEntry {
    pub entry_kind: EntryKind,

    pub identity: FileIdentity,

    pub location: WorkspaceLocation,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Directory,

    File,
}

/// The holder pins the location and directory identity, records the exact verified commit
/// for a Git checkout, and assigns a holder-local, monotonically increasing version of at
/// least 1. The holder persists issued revisions and their pinned identities across
/// restarts. A revision records what the holder pinned at issuance. The directory contents
/// can change afterward.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceRevision {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,

    pub location: WorkspaceLocation,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListWorkspaceParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    pub holder: InstanceAddress,

    pub relative_path: String,

    pub root_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FindWorkspaceParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    #[serde(rename = "match")]
    pub find_workspace_params_match: Match,

    pub query: String,

    pub under: WorkspaceLocation,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Match {
    Content,

    Name,
}

/// Read the current file at location, or the exact revision returned by a read, write or
/// conflict.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadWorkspaceParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<WorkspaceLocation>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<WorkspaceFileVersion>,
}

/// A readable immutable revision on its holder. File and volume identifiers are lossless
/// strings.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceFileVersion {
    pub digest: String,

    pub identity: FileIdentity,

    pub location: WorkspaceLocation,

    pub version: i64,
}

/// parent is the opened parent directory of revision.location, as observed with the file
/// revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceFileContents {
    pub bytes_base64: String,

    pub parent: FileIdentity,

    pub revision: WorkspaceFileVersion,
}

/// The command ID identifies the write. The holder verifies the opened parent and final name
/// before creating or replacing. Replacement also checks the observed file identity and
/// revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriteWorkspaceParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base: Option<WorkspaceFileVersion>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,

    pub location: WorkspaceLocation,

    pub parent: FileIdentity,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upload: Option<ChunkManifest>,

    pub write_mode: WriteMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WriteMode {
    Create,

    Replace,
}

/// A conflict returns both durable readable versions. Unknown retains the original action
/// for reconciliation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceWriteReceipt {
    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub current: Option<WorkspaceFileVersion>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub proposed: Option<WorkspaceFileVersion>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub state: WorkspaceWriteReceiptState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceWriteReceiptState {
    Conflict,

    Unknown,

    Written,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceDiff {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commits: Option<CommitComparison>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<FileComparison>,

    pub patch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitComparison {
    pub base_commit: String,

    pub head_commit: String,

    pub repository: WorkspaceLocation,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileComparison {
    pub after: WorkspaceFileVersion,

    pub before: WorkspaceFileVersion,
}

/// Explicit copy from the pinned source to destination. The source holder validates source
/// against its persisted issuance record. Replaying the same commandId with the same
/// parameters refers to the original transfer without starting a second copy. A Git commit
/// carries its objects plus only the selected working changes. An omitted
/// expectedTargetCommit permits creation of the destination ref only.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferWorkspaceParams {
    pub destination: WorkspaceLocation,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub expected_target_commit: Option<String>,

    pub files: Vec<WorkspaceFileVersion>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed_paths: Option<Vec<String>>,

    pub source: WorkspaceRevision,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_ref: Option<String>,
}

/// When present, revision pins the repository checkout on its holder and includes its exact
/// verified commit.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceCommitGraph {
    pub commits: Vec<WorkspaceCommit>,

    pub position: SnapshotPosition,

    pub repository: WorkspaceLocation,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<WorkspaceRevision>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceCommit {
    pub commit: String,

    pub parents: Vec<String>,

    pub refs: Vec<String>,
}
