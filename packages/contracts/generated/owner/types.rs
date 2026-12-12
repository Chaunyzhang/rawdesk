/// Generated from packages/contracts/schema/owner.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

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

    pub kind: DeviceOwnerChallengeKind,

    pub request: DeviceChallengeRequest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DeviceOwnerChallengeKind {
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
    pub operation: Operation,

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
pub enum Operation {
    #[serde(rename = "devices.pair")]
    DevicesPair,

    #[serde(rename = "devices.unpair")]
    DevicesUnpair,
}

/// The committed, single consumption of the verified challenge.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerDecision {
    pub challenge_id: String,

    pub command_id: String,

    pub control_id: String,

    pub decided_at_ms: i64,

    pub decision_id: String,

    pub operation: String,

    pub operation_digest: String,

    pub target_id: String,

    pub target_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListGrantsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

/// Grants in this world (optionally filtered to one scope), ordered by scope, execution
/// device, instance and credential reference. Include revoked grants with their current
/// version. A target absent from the complete snapshot has granted=false and version zero.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantSnapshot {
    pub grants: Vec<VersionedGrant>,

    pub position: SnapshotPosition,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionedGrant {
    pub grant: ScopeGrant,

    /// Observed browser identity runtime availability on the execution device. Omit when
    /// unreported.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime_availability: Option<RuntimeAvailability>,

    /// Committed grant row version for this exact scope, device, instance and credential
    /// reference. Each committed grant change increments it by one.
    pub version: i64,
}

/// credentialRef names one resource in the selected kind on this world or node and execution
/// instance. An absent kind means credential. A browser identity has its own row and
/// challenge target. Only references travel in this command.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeGrant {
    pub credential_ref: String,

    pub execution: InstanceAddress,

    pub granted: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub resource_kind: Option<ResourceKind>,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResourceKind {
    #[serde(rename = "browserIdentity")]
    BrowserIdentity,

    Credential,
}

/// Observed browser identity runtime availability on the execution device. Omit when
/// unreported.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuntimeAvailability {
    pub available: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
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
pub struct BudgetSetting {
    pub limit: BudgetLimitEdit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetLimitEdit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits_enabled: Option<bool>,

    pub limit: Option<BudgetLimitValue>,

    pub scope: LedgerScope,
}

/// An amount in the scope unit. null and the explicit unlimited value both remove the limit.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BudgetLimitValue {
    Enum(BudgetLimitValueEnum),

    Integer(i64),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BudgetLimitValueEnum {
    Unlimited,
}

/// scopeId is the node, world or verified account reference. All money uses millionths of
/// the world currency. Account credits use millionths of the official balance unit (CREDIT
/// for pure credits). Only subscription windows have a windowId and use basis points.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerScope {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,

    pub kind: Kind,

    pub scope_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Kind {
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
pub struct PreviousBudgetSetting {
    pub limit: Limit,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limit {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credits_enabled: Option<bool>,

    pub limit: Option<BudgetLimitValue>,

    pub scope: LedgerScope,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RulesSetting {
    pub rules: Vec<IrreversibleRule>,
}

/// Match the resolved operation and any specified repository, target branch and canonical
/// parameter fields.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IrreversibleRule {
    pub operation: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<HashMap<String, Option<serde_json::Value>>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub repository: Option<String>,

    pub rule_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantSetting {
    pub grant: ScopeGrant,
}

/// A credential the owner registered in this world. Its value lives in the system keychain
/// of the world's computer, written by the owner's own client after the change commits; it
/// never travels in a command. valueVersion counts the values: 0 is no value, the next
/// number registers or replaces the value, and 0 again removes the credential and revokes
/// every grant of it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CredentialSetting {
    pub credential: Credential,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Credential {
    pub credential_ref: String,

    pub value_version: i64,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListCredentialsParams {
}

/// Registered credentials of this world by name. Values are never returned.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CredentialSnapshot {
    pub credentials: Vec<RegisteredCredential>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredCredential {
    pub credential_ref: String,

    /// Grants of this credential in this world that are on.
    pub grants: Vec<VersionedGrant>,

    pub registered_at_ms: i64,

    pub updated_at_ms: i64,

    pub value_version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplySettingsParams {
    pub changes: Vec<SettingsChange>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopBudgetAuth>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub proof: Option<SignedProof>,
}

/// before and params are settings in the same domain format for the same target. The writer
/// checks before against the committed values.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsChange {
    pub before: BeforeClass,

    pub expected_version: i64,

    pub method: Method,

    pub params: ParamsClass,
}

/// A credential the owner registered in this world. Its value lives in the system keychain
/// of the world's computer, written by the owner's own client after the change commits; it
/// never travels in a command. valueVersion counts the values: 0 is no value, the next
/// number registers or replaces the value, and 0 again removes the credential and revokes
/// every grant of it.
///
/// enabled turns system notifications on, sound plays with them. events turns each kind of
/// event on or off; mutedRoles are role IDs of this world whose events never notify, while
/// their items still reach the inbox. A change that leaves events or mutedRoles out keeps
/// their current values. A world that has never set them notifies: enabled on, sound off,
/// ownerAction and problems on, done and system off, no muted roles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BeforeClass {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<Limit>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<IrreversibleRule>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<ScopeGrant>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<Credential>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<NotificationEvents>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_roles: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sound: Option<bool>,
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
pub enum Method {
    #[serde(rename = "approvals.setRules")]
    ApprovalsSetRules,

    #[serde(rename = "budget.setLimit")]
    BudgetSetLimit,

    #[serde(rename = "notifications.configure")]
    NotificationsConfigure,

    #[serde(rename = "privacy.setCredential")]
    PrivacySetCredential,

    #[serde(rename = "privacy.setGrant")]
    PrivacySetGrant,
}

/// A credential the owner registered in this world. Its value lives in the system keychain
/// of the world's computer, written by the owner's own client after the change commits; it
/// never travels in a command. valueVersion counts the values: 0 is no value, the next
/// number registers or replaces the value, and 0 again removes the credential and revokes
/// every grant of it.
///
/// enabled turns system notifications on, sound plays with them. events turns each kind of
/// event on or off; mutedRoles are role IDs of this world whose events never notify, while
/// their items still reach the inbox. A change that leaves events or mutedRoles out keeps
/// their current values. A world that has never set them notifies: enabled on, sound off,
/// ownerAction and problems on, done and system off, no muted roles.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParamsClass {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<BudgetLimitEdit>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<Vec<IrreversibleRule>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<ScopeGrant>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential: Option<Credential>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub events: Option<NotificationEvents>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub muted_roles: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sound: Option<bool>,
}

/// The desktop generates a private 32-byte random credential. During enrollment the owner
/// service endorses its SHA-256 digest for this installation. Present the credential and
/// that same endorsement on the authenticated local connection for budget saves.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopBudgetAuth {
    pub credential: String,

    pub endorsement: String,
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
    pub kind: Option<OwnerChallengeKind>,

    pub request: ChallengeRequest,

    /// Display names for role IDs referenced in a settings challenge, supplied by the issuing
    /// world.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_names: Option<HashMap<String, String>>,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OwnerChallengeKind {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldAddress {
    pub device_id: String,

    pub instance_id: String,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsReceipt {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_id: Option<String>,

    /// Committed version for each change, in request order.
    pub versions: Vec<i64>,
}

/// Original handler for node, world and subscription window rules. The accounting handler
/// also checks the established unit of account money and credits.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetLimitParams {
    pub limit: BudgetLimit,

    pub proof: SignedProof,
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

/// The installed credential writer only accepts absent or credential resourceKind. Register
/// the resource-aware operation with its writer.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetGrantParams {
    pub grant: ScopeGrant,

    pub proof: SignedProof,
}

/// The resource writer compares the exact kind-specific challenge target and version before
/// consuming a decision.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetResourceGrantParams {
    pub grant: ScopeGrant,

    pub proof: SignedProof,
}

/// version is the target's committed limit or grant version after consuming the challenge.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerChangeReceipt {
    pub decision_id: String,

    pub version: i64,
}

/// Keep actor and authorization references even on denial. Do not store credential bytes or
/// signatures.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnerAudit {
    /// When the audit was written, in Unix milliseconds. Rows written before this field read as
    /// unknown time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_ms: Option<i64>,

    pub audit_id: String,

    pub authorization_version: i64,

    pub command_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub control_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_id: Option<String>,

    pub identity_kind: IdentityKind,

    pub operation: String,

    pub result: ResultEnum,

    /// The version of the target or rule set the command was checked against, when the command
    /// named one.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rule_version: Option<i64>,

    pub subject_id: String,

    pub target_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IdentityKind {
    Owner,

    Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ResultEnum {
    Applied,

    Denied,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListInboxParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadInboxParams {
    pub item_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InboxSnapshot {
    pub items: Vec<InboxItem>,

    pub position: SnapshotPosition,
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

    pub status: Status,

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MaterialRequest {
    pub content: String,

    pub reason: String,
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

/// Original tool call identity, full input, and vendor-offered approval options attached to
/// an execution.permissionPending card.
///
/// Original tool call reference and full input for an execution.permissionPending card, so
/// the owner can inspect the complete request and jump straight to the round and tool call.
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
pub enum ItemResponseKind {
    Answer,

    Decision,

    Forward,

    Opinion,

    Withdraw,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Status {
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
pub struct SystemMessagePage {
    pub messages: Vec<SystemMessage>,

    pub position: SnapshotPosition,
}

/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMessage {
    pub body: String,

    pub category: Category,

    pub created_at_ms: i64,

    pub details: HashMap<String, Option<serde_json::Value>>,

    pub item_id: String,

    pub kind: SystemMessageKind,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_role: Option<RoleAddress>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub state: Option<State>,

    pub updated_at_ms: i64,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Category {
    Error,

    Notification,

    Reminder,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum SystemMessageKind {
    #[serde(rename = "budget.alert")]
    BudgetAlert,

    #[serde(rename = "execution.ACCOUNT_LOGIN_REQUIRED")]
    ExecutionAccountLoginRequired,

    #[serde(rename = "execution.accountMissing")]
    ExecutionAccountMissing,

    #[serde(rename = "execution.ACCOUNT_QUOTA_EXHAUSTED")]
    ExecutionAccountQuotaExhausted,

    #[serde(rename = "execution.invalidReport")]
    ExecutionInvalidReport,

    #[serde(rename = "execution.processStopFailed")]
    ExecutionProcessStopFailed,

    #[serde(rename = "execution.unsent")]
    ExecutionUnsent,

    #[serde(rename = "execution.VENDOR_ERROR")]
    ExecutionVendorError,

    #[serde(rename = "organization.changed")]
    OrganizationChanged,

    #[serde(rename = "runtime.buildFailed")]
    RuntimeBuildFailed,

    #[serde(rename = "runtime.failed")]
    RuntimeFailed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Active,

    Cleared,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscribeSystemParams {
    pub after_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope: Option<ScopeKind>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SystemMessageUpdate {
    pub commit_sequence: i64,

    pub messages: Vec<SystemMessage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InboxUpdate {
    pub commit_sequence: i64,

    pub items: Vec<InboxItem>,
}
