/// Generated from packages/contracts/schema/base.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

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

/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeOwnership {
    pub scope: ScopeKind,

    pub world_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceAddress {
    pub device_id: String,
}

/// Explicit startup selection. Existing installations without a mode are world hosts. An
/// executor has an instance root and no world database. Test instances use their own
/// identity and opt in to loopback pairing.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceConfiguration {
    pub address: InstanceAddress,

    pub kind: InstanceKind,

    pub mode: InstanceMode,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstanceKind {
    Production,

    Test,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum InstanceMode {
    Executor,

    World,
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

/// The sequence identifies the durable world commit. Result is the registered operation’s
/// response data.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommittedReceipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    pub command_id: String,

    pub commit_sequence: i64,

    pub result: HashMap<String, Option<serde_json::Value>>,

    pub status: CommittedReceiptStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CommittedReceiptStatus {
    Applied,

    Received,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FailedReceipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    pub command_id: String,

    pub error: CommandError,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,

    pub status: FailedReceiptStatus,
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
#[serde(rename_all = "camelCase")]
pub enum FailedReceiptStatus {
    Failed,

    #[serde(rename = "needsReconciliation")]
    NeedsReconciliation,
}

/// The sequence identifies the durable world commit. Result is the registered operation’s
/// response data.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Receipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<HashMap<String, Option<serde_json::Value>>>,

    pub status: ReceiptStatus,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<CommandError>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub hint: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReceiptStatus {
    Applied,

    Failed,

    #[serde(rename = "needsReconciliation")]
    NeedsReconciliation,

    Received,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreateOrganizationParams {
    pub workspace: WorkspaceRef,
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
pub struct ReadOrganizationParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationSnapshot {
    pub worlds: Vec<CreatedOrganization>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedOrganization {
    pub roles: Vec<RoleSummary>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub structure: Option<OrganizationStructure>,

    pub version: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub workspace: Option<WorkspaceRef>,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleSummary {
    pub address: RoleAddress,

    pub display_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
}

/// The current organizations and objects of the world next to the Stage-1 role list and
/// preferred workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationStructure {
    pub objects: Vec<OrganizationObject>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub orgs: Option<Vec<Org>>,
}

/// Each object has one revision sequence. A relationship or settings change increments
/// version by one. settingsVersion is the object revision at which its settings last changed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationObject {
    pub archived: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<RoleAvatarRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_budget: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_credentials: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<ObjectSettings>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_version: Option<i64>,

    pub subject: OrganizationSubject,

    pub values: OrganizationChanges,

    pub version: i64,
}

/// Immutable reference interpreted within the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAvatarRef {
    pub byte_length: i32,

    pub digest: String,

    pub media_type: MediaType,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum MediaType {
    #[serde(rename = "image/jpeg")]
    ImageJpeg,

    #[serde(rename = "image/png")]
    ImagePng,

    #[serde(rename = "image/webp")]
    ImageWebp,
}

/// Stored or revised object settings, narrowed by subject.kind to RoleSettings or
/// NodeSettings.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configurations: Option<Vec<NamedConfiguration>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_helper_role_id: Option<String>,

    /// Names from the world's MCP list (mcp.list) selected for this role. Takes effect from the
    /// role's next round: the driver hands each one to the Agent next to RawDesk's own rawdesk,
    /// with the values of credentials granted to the role's execution scope on the computer that
    /// runs it. A server with a credential that the owner has not saved as it stands, a
    /// credential not granted or not readable, or a command not found on that computer, is left
    /// out. occupancy.status shows what the session actually has. Left out or empty selects none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_configuration: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<SkillRef>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upfront_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedConfiguration {
    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_description: Option<String>,
}

/// An exact installed content version, independent of the current package pointer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRef {
    pub package_id: String,

    pub version: String,
}

/// Stable object inside the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationSubject {
    pub id: String,

    pub kind: SubjectKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubjectKind {
    Node,

    Org,

    Role,

    World,
}

/// Stored object values. A supplied roots or relations collection replaces the collection
/// for this object.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_root: Option<DefaultRootClass>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_scope: Option<ExecutionScopeClass>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub office: Option<DefaultRootClass>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relations: Option<Vec<OrganizationRelation>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots: Option<WorkspaceRoots>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DefaultRootClass {
    pub owner_device_id: String,

    /// POSIX path under the registered root. Use . for the root itself.
    pub relative_path: String,

    pub root_id: String,
}

/// A workspace is selected separately. World work omits scopeId; node work identifies the
/// world and node.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionScopeClass {
    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub world_id: String,
}

/// A named, directed edge. Responsibility belongs to this relationship.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationRelation {
    pub from: OrganizationSubject,

    pub kind: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,

    pub relation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    pub to: OrganizationSubject,
}

/// The organization transaction keeps the node workspace equal to preferredRoot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRoots {
    pub preferred_root: DefaultRootClass,

    pub roots: Vec<WorkspaceRoot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceRoot {
    pub kind: RootKind,

    pub workspace: DefaultRootClass,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RootKind {
    Folder,

    Repository,
}

/// Generic organization grouping record and origin attribution.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Org {
    pub archived: bool,

    pub display_name: String,

    pub id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<PluginSource>,

    pub revision: i64,
}

/// Plugin identity and version that created an organization.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginSource {
    pub id: String,

    pub version: String,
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
pub struct SentMessage {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    pub deliveries: Vec<RecipientReceipt>,

    pub message_id: String,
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

    pub status: RecipientReceiptStatus,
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

    pub role: RoleClass,

    pub round_id: String,

    pub session_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleClass {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RecipientReceiptStatus {
    Consumed,

    Pending,

    Received,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadConversationParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    /// Include the current speech draft in the role's owner conversation.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_round_activity: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeConversationParams {
    pub after: ExclusivePosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    /// With includeRoundActivity, accept speechAppend after an identified full draft. Reconnect
    /// for a new full draft on any base mismatch. Omit for full snapshots only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_deltas: Option<bool>,

    /// Follow changes to the role's rounds as well as mail. A draft is a replaceable snapshot
    /// independent of the commit watermark.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_round_activity: Option<bool>,

    /// Include observed Unix millisecond timestamps for live latency measurements.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_timing: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExclusivePosition {
    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ordinal: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_commit_end: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMessageEntry {
    pub created_position: FactPosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub deliveries: Option<Vec<ConversationDelivery>>,

    pub key: ConversationMessageKey,

    pub kind: ConversationMessageEntryKind,

    pub mail_state: ConversationMailState,

    pub position: FactPosition,

    pub published_position: FactPosition,

    pub value: Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FactPosition {
    pub commit_sequence: i64,

    pub ordinal: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationDelivery {
    pub commit_sequence: i64,

    pub member_version: i64,

    pub message_id: String,

    pub position: FactPosition,

    pub recipient: RoleAddress,

    pub status: RecipientReceiptStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationMessageKey {
    pub message_id: String,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationMessageEntryKind {
    Message,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConversationMailState {
    #[serde(rename = "inFlight")]
    InFlight,

    Processed,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Owner,

    Role,

    System,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationRoundReplyEntry {
    pub created_position: FactPosition,

    pub key: ConversationRoundReplyKey,

    pub kind: ConversationRoundReplyEntryKind,

    pub position: FactPosition,

    pub published_position: FactPosition,

    pub value: RoundReply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationRoundReplyKey {
    pub attempt_id: String,

    pub source_id: String,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConversationRoundReplyEntryKind {
    #[serde(rename = "roundReply")]
    RoundReply,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundReply {
    pub body: String,

    pub commit_sequence: i64,

    pub conversation_id: String,

    pub round: RoundRef,

    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationBlindReplyEntry {
    pub created_position: FactPosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub deliveries: Option<Vec<ConversationDelivery>>,

    pub key: ConversationBlindReplyKey,

    pub kind: ConversationBlindReplyEntryKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mail_state: Option<ConversationMailState>,

    pub position: FactPosition,

    pub published_position: FactPosition,

    pub value: BlindReplyView,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationBlindReplyKey {
    pub conversation_id: String,

    pub reply_id: String,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConversationBlindReplyEntryKind {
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

/// The original command receipt on this world writer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiptRef {
    pub command_id: String,

    pub commit_sequence: i64,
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
#[serde(rename_all = "camelCase")]
pub struct ConversationOwnerItemEntry {
    pub created_position: FactPosition,

    pub key: ConversationOwnerItemKey,

    pub kind: ConversationOwnerItemEntryKind,

    pub position: FactPosition,

    pub published_position: FactPosition,

    pub value: ConversationOwnerItem,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationOwnerItemKey {
    pub item_id: String,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConversationOwnerItemEntryKind {
    #[serde(rename = "ownerItem")]
    OwnerItem,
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

    pub status: ConversationOwnerItemStatus,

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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ConversationOwnerItemStatus {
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
pub struct ConversationSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collection_through: Option<i64>,

    pub entries: Vec<ConversationEntry>,

    pub position: SnapshotPosition,

    pub resume_after: ExclusivePosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round_changes: Option<Vec<RoundChange>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_draft: Option<SpeechDraft>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationEntry {
    pub created_position: FactPosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub deliveries: Option<Vec<ConversationDelivery>>,

    pub key: ConversationKey,

    pub kind: ConversationEntryKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mail_state: Option<ConversationMailState>,

    pub position: FactPosition,

    pub published_position: FactPosition,

    pub value: ValueClass,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConversationKey {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,

    pub world: WorldAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attempt_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub conversation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ConversationEntryKind {
    #[serde(rename = "blindReply")]
    BlindReply,

    Message,

    #[serde(rename = "ownerItem")]
    OwnerItem,

    #[serde(rename = "roundReply")]
    RoundReply,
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
    pub ask_status: Option<AskStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub attachments: Option<Vec<MessageAttachment>>,

    pub body: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sequence: Option<i64>,

    pub conversation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub member_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub mentions: Option<Vec<RoleAddress>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,

    /// An empty list records a message for the world owner with no per-role delivery.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub recipients: Option<Vec<RoleAddress>>,

    /// This letter’s original record once collected.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_to_message_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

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
    pub source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub author: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub collector: Option<MessageAuthor>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub receipt: Option<ReceiptRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reply_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_refs: Option<Vec<RecordSourceRef>>,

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
    pub status: Option<ConversationOwnerItemStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub updated_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub visibility: Option<Visibility>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub withdrawal_reason: Option<String>,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoundChange {
    pub attempt_id: String,

    pub position: FactPosition,

    pub round_id: String,

    pub state: State,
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
pub struct ConversationUpdate {
    pub caught_up: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub collection_through: Option<i64>,

    /// Remove the previously displayed draft, including when resuming a subscription.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub draft_cleared: Option<bool>,

    pub entries: Vec<ConversationEntry>,

    pub from: ExclusivePosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round_changes: Option<Vec<RoundChange>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_append: Option<SpeechAppend>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_draft: Option<SpeechDraft>,

    pub through: ExclusivePosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub timing: Option<Timing>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpeechAppend {
    pub attempt_id: String,

    pub base_sequence: i64,

    /// Length in UTF-16 code units of the previously delivered draft.
    pub offset_utf16: i64,

    pub round_id: String,

    pub segment_id: String,

    pub sequence: i64,

    /// Only text appended after baseSequence for this round, attempt and segment.
    pub text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Timing {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub commit_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed_at_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_delta_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitEndPosition {
    pub at_commit_end: bool,

    pub commit_sequence: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueryActivityParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    /// Exclude events matching these kinds (pass [] on MCP to include high-frequency budget and
    /// delivery details).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude_kinds: Option<Vec<String>>,

    /// Include activity.roleSnapshot entries on the first page (MCP defaults to false unless
    /// kinds includes activity.roleSnapshot). When multiple role snapshots are truncated by
    /// maxBytes or limit (complete=false without nextCursor), query a single role via roleId or
    /// call occupancy.status.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_role_snapshots: Option<bool>,

    /// Include only events matching these kinds.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kinds: Option<Vec<String>>,

    /// Maximum timeline entries per page (MCP defaults to 20).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<i32>,

    /// Maximum response JSON size in bytes before entry-boundary truncation (MCP defaults to
    /// 16000).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_bytes: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeActivityParams {
    pub after: ExclusivePosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub committed_through: Option<i64>,

    pub events: Vec<ActivityEvent>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub originals_through: Option<i64>,

    pub position: SnapshotPosition,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub resume_after: Option<ExclusivePosition>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEvent {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cause_kind: Option<MessageCauseKind>,

    pub command_id: String,

    pub commit_sequence: i64,

    pub data: HashMap<String, Option<serde_json::Value>>,

    pub event_id: String,

    /// Shape version of data for this kind. Absent on rows written before versions and read as 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub event_version: Option<i64>,

    pub kind: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ordinal: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub record_id: Option<String>,

    pub target: TargetAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub times: Option<EventTimes>,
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
pub struct ActivityUpdate {
    pub caught_up: bool,

    pub events: Vec<ActivityEvent>,

    pub from: ExclusivePosition,

    pub through: ExclusivePosition,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubscribeWorldParams {
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldChange {
    pub after_sequence: i64,

    pub areas: Vec<String>,

    pub commit_sequence: i64,

    pub engine_launch_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_ids: Option<Vec<String>>,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub build_id: String,

    pub engine_launch_id: String,

    pub instance: InstanceAddress,

    pub worlds: Vec<WorldRuntimeStatus>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldRuntimeStatus {
    pub commit_sequence: i64,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum OrganizationCreateTarget {
    WorldAddress(WorldAddress),
    InstanceAddress(InstanceAddress),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum OrganizationCreateParams {
    CreateOrganizationParams(CreateOrganizationParams),
    CreateMemberParams(super::organization::CreateMemberParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum OrganizationCreateResult {
    CreatedOrganization(CreatedOrganization),
    CreatedMember(super::organization::CreatedMember),
}
