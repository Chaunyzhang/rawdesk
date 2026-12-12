/// Generated from packages/contracts/schema/devices.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

pub type Id = String;
pub type DeviceName = String;
pub type Digest = String;
pub type Sequence = i64;
pub type PositiveSequence = i64;
pub type LocalProofBinding = Option<serde_json::Value>;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceNameParams {
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenameDeviceParams {
    pub name: String,
}

/// source is system until the owner renames the instance: the name then comes from the
/// computer name. revisions lists each rename, oldest first.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceNameStatus {
    pub name: String,

    pub revisions: Vec<Revision>,

    pub source: Source,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Revision {
    pub name: String,

    pub renamed_at_ms: i64,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Source {
    Owner,

    System,
}

/// Reply to a local role letter by ID. Routing, sender, thread and cause arguments are
/// ignored.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReplyMessageParams {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    pub message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<RoleAddress>>,

    pub reply_to_message_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sender: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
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

/// Local direct mail. The engine selects a dialogue from the participating roles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectMessageParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ask: Option<bool>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    pub message_id: String,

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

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

/// The original directed outbox identity, independent of the current connection and the
/// cancellation command ID.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CancelPeerMailParams {
    pub command_id: String,

    pub source: WorldAddress,

    pub source_generation: i64,

    pub target: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldAddress {
    pub device_id: String,

    pub instance_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CancelPeerMailResult {
    pub status: PeerSendStatus,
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

/// Address this local role directly and use the two roles’ conversation for the original and
/// return mail.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectDispatchParams {
    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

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

/// Check the presented TLS key against the registered peer, selected target and current
/// trust before opening either channel. Reconnect keeps the source generation; the new
/// connection generation invalidates old frames.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerHello {
    pub channel: Channel,

    /// Versions of the remote operations this install actually handles. Absence advertises no
    /// remote operation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_versions: Option<HashMap<String, i64>>,

    pub connection_generation: i64,

    pub protocol_majors: Vec<i64>,

    pub source: PeerIdentity,

    pub source_generation: i64,

    pub target: PeerIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Channel {
    Chunks,

    Control,
}

/// Fingerprint of the authenticated pairing public key (SHA-256 hex). A world holds its
/// named world. An executor serves the explicitly granted world addresses.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerIdentity {
    pub address: InstanceAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_worlds: Option<Vec<WorldAddress>>,

    pub fingerprint: String,

    pub mode: InstanceMode,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstanceMode {
    Executor,

    World,
}

/// pairingId refers to the one-time code exchange. The code itself is not part of a durable
/// command or audit record.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldPairParams {
    pub pairing_id: String,

    pub proof: SignedProof,

    pub subject: TrustSubject,
}

/// Base64 signature of the complete challenge serialized as UTF-8 JSON with the same
/// canonical ordering as the operation digest. Use the registered control key after this
/// operation’s presence confirmation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedProof {
    pub challenge: OwnerChallenge,

    pub signature: String,
}

/// challengeId is a fresh random nonce. The signature covers the complete challenge,
/// including the control, target, version, digest and expiry.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerChallenge {
    pub challenge_id: String,

    pub control_id: String,

    pub expires_at_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<PurpleKind>,

    pub request: ChallengeRequest,

    /// Display names for role IDs referenced in a settings challenge, supplied by the issuing
    /// world.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_names: Option<HashMap<String, String>>,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PurpleKind {
    Settings,
}

/// Lowercase SHA-256 of the UTF-8 JSON object {method, target, params, expectedVersion} with
/// proof omitted from params. Sort object keys recursively by UTF-16 code unit, preserve
/// array order, use JSON.stringify escaping with no whitespace. Control identity comes from
/// the connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChallengeRequest {
    pub operation: String,

    pub operation_digest: String,

    /// Only for owner.applySettings. The entire canonical unsigned operation, shown by the
    /// signer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_bytes: Option<String>,

    /// For budget.setLimit use budget.limit:<kind>:<scopeId>, appending :<windowId> only for
    /// accountWindow. accountMoney and accountCredits each use the accountRef as scopeId. The
    /// operation digest binds the limit, unit, creditsEnabled and expectedVersion. For a
    /// credential grant use
    /// privacy.grant:world:<worldId>:<deviceId>:<instanceId>:<credentialRef> or
    /// privacy.grant:node:<worldId>:<scopeId>:<deviceId>:<instanceId>:<credentialRef>. For a
    /// browser identity use privacy.browserIdentityGrant: followed by the compact JSON array
    /// [scope,worldId,scopeIdOrNull,deviceId,instanceId,credentialRef]. Pairing and revocation
    /// use devices.trust: followed by the compact JSON array [peerDeviceId,peerInstanceId].
    pub target_id: String,

    /// Use the target's limitVersion from budget.read or its grant version from
    /// privacy.listGrants, zero before the first change. The signed command carries the same
    /// expectedVersion.
    pub target_version: i64,
}

/// Bind this peer and its observed connection generation in the signed operation digest.
/// Offline revocation references the retained registration generation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrustSubject {
    pub connection_generation: i64,

    pub peer: PeerIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DevicePairParams {
    pub pairing_id: String,

    pub proof: DeviceSignedProof,

    pub subject: TrustSubject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceSignedProof {
    pub challenge: DeviceOwnerChallenge,

    pub signature: String,
}

/// Issued and consumed on this instance without a world database. Sign the complete UTF-8
/// canonical JSON including kind and device. The registered local control supplies the
/// verification key.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceOwnerChallenge {
    pub challenge_id: String,

    pub control_id: String,

    pub device: InstanceAddress,

    pub expires_at_ms: i64,

    pub kind: FluffyKind,

    pub request: DeviceChallengeRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FluffyKind {
    Device,
}

/// Digest the complete local instance command, excluding proof, exactly as for a world
/// challenge. The operation binds the peer identity, trust version and pairing session.
///
/// Lowercase SHA-256 of the UTF-8 JSON object {method, target, params, expectedVersion} with
/// proof omitted from params. Sort object keys recursively by UTF-16 code unit, preserve
/// array order, use JSON.stringify escaping with no whitespace. Control identity comes from
/// the connection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceChallengeRequest {
    pub operation: OperationEnum,

    pub operation_digest: String,

    /// Only for owner.applySettings. The entire canonical unsigned operation, shown by the
    /// signer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_bytes: Option<String>,

    /// For budget.setLimit use budget.limit:<kind>:<scopeId>, appending :<windowId> only for
    /// accountWindow. accountMoney and accountCredits each use the accountRef as scopeId. The
    /// operation digest binds the limit, unit, creditsEnabled and expectedVersion. For a
    /// credential grant use
    /// privacy.grant:world:<worldId>:<deviceId>:<instanceId>:<credentialRef> or
    /// privacy.grant:node:<worldId>:<scopeId>:<deviceId>:<instanceId>:<credentialRef>. For a
    /// browser identity use privacy.browserIdentityGrant: followed by the compact JSON array
    /// [scope,worldId,scopeIdOrNull,deviceId,instanceId,credentialRef]. Pairing and revocation
    /// use devices.trust: followed by the compact JSON array [peerDeviceId,peerInstanceId].
    pub target_id: String,

    /// Use the target's limitVersion from budget.read or its grant version from
    /// privacy.listGrants, zero before the first change. The signed command carries the same
    /// expectedVersion.
    pub target_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum OperationEnum {
    #[serde(rename = "devices.pair")]
    DevicesPair,

    #[serde(rename = "devices.unpair")]
    DevicesUnpair,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorldUnpairParams {
    pub proof: SignedProof,

    pub subject: TrustSubject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceUnpairParams {
    pub proof: DeviceSignedProof,

    pub subject: TrustSubject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub peer: Option<InstanceAddress>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DeviceSnapshot {
    pub devices: Vec<DeviceObservation>,

    pub position: SnapshotPosition,
}

/// Omitted capacity and login observations are unavailable. An unknown connectivity
/// observation includes its reason. name is the name the peer last reported for itself;
/// peers that do not report one have none.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceObservation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_sessions: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_memory_bytes: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_generation: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub logins: Option<Vec<LoginObservation>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<i64>,

    pub peer: PeerIdentity,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_launch_ids: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reserved_bytes: Option<i64>,

    pub state: DeviceObservationState,

    pub trust_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoginObservation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,

    pub driver_id: String,

    pub observed_at_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub state: LoginObservationState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LoginObservationState {
    Invalid,

    #[serde(rename = "loggedIn")]
    LoggedIn,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceObservationState {
    Offline,

    Online,

    Unknown,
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
pub struct DeviceCapabilities {
    pub address: InstanceAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_versions: Option<HashMap<String, i64>>,

    pub native_vm_embedding: bool,

    pub observed_at_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct VirtualMachineLocation {
    pub address: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerAssignmentLookup {
    pub original: RemoteAssignmentRef,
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

/// The receiver checks both authenticated addresses and generations before reading content.
/// paramsDigest is SHA-256 of the UTF-8 canonical JSON of content. A sender cannot
/// acknowledge its own delivery.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerMailEnvelope {
    pub connection_generation: i64,

    pub content: PeerMailContent,

    pub mail: PeerMailRecord,

    pub protocol_major: i64,
}

/// The committed letter contains the original author, membership version and addresses. Each
/// attachment is only a scoped immutable reference with its transfer manifest.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PeerMailContent {
    pub attachments: Vec<ChunkManifest>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub delivery: Option<Delivery>,

    pub kind: PeerMailContentKind,

    pub message: Message,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub original: Option<RemoteAssignmentRef>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkRef {
    pub digest: String,

    pub length: i64,

    pub offset: i64,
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
pub enum PeerMailContentKind {
    Delivery,

    Dispatch,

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

/// Returned after the receiver commits. mail keeps the original forward addresses and
/// includes the receiver's own commit. confirmedThrough and gaps report the routed receipt
/// stream, not role consumption; confirmedThrough is contiguous and cannot cross a gap.
/// inFlight may carry role and attachment progress. processed carries the receiver world's
/// whole-letter completion position, not earlier than the target commit, without role
/// receipts; attachments are reported by their original asset references.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerMailAcknowledgement {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<PeerAttachmentEvidence>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub completed_position: Option<FactPosition>,

    pub confirmed_through: i64,

    pub connection_generation: i64,

    pub gaps: Vec<PeerSequenceGap>,

    pub mail: PeerMailAcknowledgementMail,

    pub protocol_major: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roles: Option<Vec<RecipientReceipt>>,

    pub state: ConversationMailState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PeerAttachmentEvidence {
    pub asset: ScopedArtifactRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<ProgressClass>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ready_receipt: Option<ReceiptRef>,

    pub state: AttachmentState,
}

/// Offsets and digests refer to the bound manifest. Only verified durable chunks count.
/// ready requires a verified, readable version on the receiver.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressClass {
    pub asset: ScopedArtifactRef,

    pub missing: Vec<ChunkRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub readable_as: Option<ScopedArtifactRef>,

    pub ready: bool,

    pub received: Vec<ChunkRef>,

    pub upload_id: String,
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
pub enum AttachmentState {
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
pub struct PeerMailAcknowledgementMail {
    pub command_id: String,

    pub params_digest: String,

    pub source: WorldAddress,

    pub source_commit_sequence: i64,

    pub source_generation: i64,

    pub source_sequence: i64,

    pub target: WorldAddress,

    pub target_commit_sequence: i64,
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
pub enum ConversationMailState {
    #[serde(rename = "inFlight")]
    InFlight,

    Processed,
}

/// Pieces go in order from offset 0, at most 256 KiB each. A piece already received is
/// accepted again unchanged. The last piece checks the whole-file digest and, for png, jpeg,
/// gif and webp, that the bytes really are that image.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAttachmentParams {
    pub byte_length: i32,

    pub bytes_base64: String,

    pub digest: String,

    pub media_type: String,

    pub name: String,

    pub offset: i64,

    pub upload_id: String,
}

/// received counts the bytes kept so far. attachment is present once the whole file is
/// verified and stored; its asset is world-scoped until a message binds it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadAttachmentResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachment: Option<MessageAttachment>,

    pub received: i64,

    pub upload_id: String,
}

/// One binary payload of exactly chunk.length bytes follows this header on the authenticated
/// block channel.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChunkWriteHeader {
    pub chunk: ChunkRef,

    pub transfer: ChunkTransferRef,
}

/// Reopen on an authenticated block channel with the same scope, holder, immutable version,
/// upload ID and whole-file length. The asset version contains the whole-file digest.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkTransferRef {
    pub asset: ScopedArtifactRef,

    pub byte_length: i64,

    pub upload_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceChanged {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub command_id: String,

    pub commit_sequence: i64,

    pub data: DataClass,

    pub event_id: String,

    /// Shape version of data for this kind. Absent on rows written before versions and read as 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_version: Option<i64>,

    pub kind: DeviceChangedKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ordinal: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    pub target: TargetAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub times: Option<EventTimes>,
}

/// Omitted capacity and login observations are unavailable. An unknown connectivity
/// observation includes its reason. name is the name the peer last reported for itself;
/// peers that do not report one have none.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataClass {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_sessions: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub available_memory_bytes: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_generation: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub logins: Option<Vec<LoginObservation>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at_ms: Option<i64>,

    pub peer: PeerIdentity,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_launch_ids: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reserved_bytes: Option<i64>,

    pub state: DeviceObservationState,

    pub trust_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum DeviceChangedKind {
    #[serde(rename = "devices.changed")]
    DevicesChanged,
}

/// The three times an observed fact has. A time nobody measured is unknown and is never
/// filled from another clock.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EventTimes {
    pub committed_at_ms: KnownTime,

    pub host_received_at_ms: KnownTime,

    pub vendor_at_ms: KnownTime,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum KnownTime {
    Enum(KnownTimeEnum),

    Integer(i64),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KnownTimeEnum {
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryChanged {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub command_id: String,

    pub commit_sequence: i64,

    pub data: PeerDeliveryEvidence,

    pub event_id: String,

    /// Shape version of data for this kind. Absent on rows written before versions and read as 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_version: Option<i64>,

    pub kind: DeliveryChangedKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ordinal: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    pub target: TargetAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub times: Option<EventTimes>,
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
    pub gaps: Option<Vec<GapElement>>,

    pub mail: DataMail,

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

/// Inclusive missing source sequence interval above the contiguous acknowledgement.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GapElement {
    pub first: i64,

    pub last: i64,
}

/// Stable occurrence, reused across connections. A sequence starts at 1 for each directed
/// source generation and target. Sender and receiver commits belong to separate databases.
/// Absence of the target commit means unconfirmed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataMail {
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
pub enum DeliveryChangedKind {
    #[serde(rename = "devices.deliveryChanged")]
    DevicesDeliveryChanged,
}

/// The destination returns its own verified workspace revision only after receiving the
/// selected content. Progress retains the original upload IDs and missing ranges.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTransferReceipt {
    pub chunks: Vec<ChunkProgress>,

    pub command_id: String,

    pub destination: WorkspaceLocation,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub received: Option<WorkspaceRevision>,

    pub source: WorkspaceRevision,

    pub state: WorkspaceTransferReceiptState,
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

/// A path under a registered root on exactly this holding instance. The holder resolves and
/// authorizes the actual object.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLocation {
    pub holder: InstanceAddress,

    pub relative_path: String,

    pub root_id: String,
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
#[serde(rename_all = "snake_case")]
pub enum WorkspaceTransferReceiptState {
    Received,

    Transferring,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListPortsParams {
}

/// An empty list is an observation on the named connection. A device that could not be
/// observed returns a command error.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerSnapshot {
    pub holder: InstanceAddress,

    pub listeners: Vec<ListenerEndpoint>,

    pub observed_at_ms: i64,

    pub position: SnapshotPosition,
}

/// The literal listening address and port are interpreted on the observed instance.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListenerEndpoint {
    pub address: String,

    pub port: i32,
}

/// A tunnel is live for this client, target and connection only. Closing the session,
/// revoking trust or losing the connection ends the tunnel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortPreviewReceipt {
    pub binding: OpenPortPreviewParams,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandError>,

    pub holder: InstanceAddress,

    pub state: PortPreviewReceiptState,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tunnel_id: Option<String>,
}

/// Bind this client session to the observed target connection. The target resolves HTTP,
/// WebSocket and redirect traffic within the tunnel.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPortPreviewParams {
    pub client_session_id: String,

    pub connection_generation: i64,

    pub listener: ListenerEndpoint,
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
#[serde(rename_all = "snake_case")]
pub enum PortPreviewReceiptState {
    Closed,

    Failed,

    Open,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DeviceQueryTarget {
    WorldAddress(super::base::WorldAddress),
    InstanceAddress(super::base::InstanceAddress),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PairParams {
    WorldPairParams(WorldPairParams),
    DevicePairParams(DevicePairParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum UnpairParams {
    WorldUnpairParams(WorldUnpairParams),
    DeviceUnpairParams(DeviceUnpairParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SendMailParams {
    PeerSendParams(super::collaboration::PeerSendParams),
    GroupPostParams(super::collaboration::GroupPostParams),
    BlindReplyParams(super::collaboration::BlindReplyParams),
    RevealParams(super::collaboration::RevealParams),
    SendMessageParams(super::base::SendMessageParams),
    DirectMessageParams(DirectMessageParams),
    ReplyMessageParams(ReplyMessageParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SendMailResult {
    PeerMailRecord(PeerMailRecord),
    BlindReplyReceipt(super::collaboration::BlindReplyReceipt),
    RevealReceipt(super::collaboration::RevealReceipt),
    SentMessage(super::base::SentMessage),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MailDeliveryLookup {
    PeerDeliveryLookup(super::intervention::PeerDeliveryLookup),
    DeliveryLookup(super::intervention::DeliveryLookup),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DispatchAssignmentParams {
    PeerDispatchParams(super::work::PeerDispatchParams),
    DispatchParams(super::work::DispatchParams),
    DirectDispatchParams(DirectDispatchParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DeliverAssignmentParams {
    PeerDeliverParams(super::work::PeerDeliverParams),
    VersionedDeliveryParams(super::collaboration::VersionedDeliveryParams),
    DeliverParams(super::work::DeliverParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum DeliverAssignmentResult {
    PeerMailRecord(PeerMailRecord),
    Delivery(super::work::Delivery),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum AssignmentReadTarget {
    RoleAddress(super::base::RoleAddress),
    WorldAddress(super::base::WorldAddress),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadAssignmentParams {
    PeerAssignmentLookup(PeerAssignmentLookup),
    AssignmentKey(super::work::AssignmentKey),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RegisterAssetParams {
    RegisterExecutionFileParams(super::work::RegisterExecutionFileParams),
    RegisterReceivedArtifactParams(super::work::RegisterReceivedArtifactParams),
    RegisterArtifactParams(super::work::RegisterArtifactParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum RegisterAssetResult {
    ScopedArtifactRef(super::work::ScopedArtifactRef),
    ArtifactVersion(super::work::ArtifactVersion),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadAssetParams {
    ReadPeerArtifactParams(super::work::ReadPeerArtifactParams),
    ReadArtifactParams(super::work::ReadArtifactParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadAssetResult {
    PeerArtifactChunk(super::work::PeerArtifactChunk),
    ArtifactChunk(super::work::ArtifactChunk),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SpawnPlacementParams {
    PlacedSpawnWorkerParams(super::harness::PlacedSpawnWorkerParams),
    SpawnWorkerParams(super::work::SpawnWorkerParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum StartPlacementParams {
    PlacedStartOccupancyParams(super::harness::PlacedStartOccupancyParams),
    StartOccupancyParams(super::harness::StartOccupancyParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReplacePlacementParams {
    PlacedReplaceOccupancyParams(super::harness::PlacedReplaceOccupancyParams),
    ReplaceOccupancyParams(super::harness::ReplaceOccupancyParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum CompareWorkspaceParams {
    FileComparison(super::work::FileComparison),
    CommitComparison(super::work::CommitComparison),
}
