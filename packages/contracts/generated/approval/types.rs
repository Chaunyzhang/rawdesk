/// Generated from packages/contracts/schema/approval.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectTarget {
    pub kind: ObjectTargetKind,

    pub object_id: String,

    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectTargetKind {
    Object,
}

/// headSha is exact. If baseSha is present, execution requires atomic enforcement of both
/// commits and branch protection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeTarget {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,

    pub head_sha: String,

    pub kind: MergeTargetKind,

    pub pull_request: PullRequestRef,

    pub strategy: Strategy,

    pub target_branch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MergeTargetKind {
    #[serde(rename = "pullRequestMerge")]
    PullRequestMerge,
}

/// Canonical remote repository identity and the PR number within it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PullRequestRef {
    pub number: i64,

    pub repository: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Strategy {
    Merge,

    Rebase,

    Squash,
}

/// The original driver.approvalPending target, vendor request and tool call. The frame
/// header requestId identifies transport reports and acknowledgements separately.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorInvocation {
    pub kind: VendorInvocationKind,

    pub target: VendorRoundRef,

    pub tool_call_id: String,

    pub vendor_request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum VendorInvocationKind {
    Vendor,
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
pub struct RoleAddress {
    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,

    pub world_id: String,
}

/// Original authenticated session tool request. connectionId identifies the live session
/// connection, independently of the engine launch.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionInvocation {
    pub connection_id: String,

    pub kind: SessionInvocationKind,

    pub request_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionInvocationKind {
    Session,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RuleSet {
    pub rules: Vec<IrreversibleRule>,

    pub version: i64,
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
pub struct RuleListParams {
}

/// The owner challenge names approvals.rules:<worldId> and the rule-list version read by the
/// control. An unconfigured list has version zero.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetRulesParams {
    pub proof: SignedProof,

    pub rules: Vec<IrreversibleRule>,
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
    pub kind: Option<ChallengeKind>,

    pub request: ChallengeRequest,

    /// Display names for role IDs referenced in a settings challenge, supplied by the issuing
    /// world.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_names: Option<HashMap<String, String>>,

    pub world: WorldAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChallengeKind {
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
pub struct RegisteredReport {
    pub attempt_id: String,

    pub report_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RoundReportParams {
    pub operation: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parameters: Option<HashMap<String, Option<serde_json::Value>>>,

    pub report: String,

    pub target: ReportTarget,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReportTarget {
    pub kind: ApprovalTargetKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub object_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub strategy: Option<Strategy>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalTargetKind {
    Object,

    #[serde(rename = "pullRequestMerge")]
    PullRequestMerge,
}

/// Ordinary caller intent. Resolve the actual request, subject, rule, grant, digest and
/// target on the authenticated receiving side.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestApprovalParams {
    pub action_id: String,

    pub operation: String,

    /// Custom reply texts for the owner to send to this agent.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    pub parameters: HashMap<String, Option<serde_json::Value>>,

    /// Your verbatim report to the owner.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,

    pub target: ApprovalTarget,
}

/// headSha is exact. If baseSha is present, execution requires atomic enforcement of both
/// commits and branch protection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalTarget {
    pub kind: ApprovalTargetKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub object_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub head_sha: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pull_request: Option<PullRequestRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub strategy: Option<Strategy>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_branch: Option<String>,
}

/// Projection at the approval row version. Both UI entry points read the same action,
/// conditions, decision and measured coverage.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalCard {
    pub action: ManagedAction,

    pub approval: Approval,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumption: Option<ApprovalConsumption>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision: Option<ApprovalDecision>,

    /// Latest observed words from the original round when report is empty.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_speech: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub options: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    /// Empty when the agent supplied no report.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub report: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<ActionResult>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub round: Option<RoundRef>,

    pub version: i64,
}

/// bindingDigest is lowercase SHA-256 of the binding encoded with the canonical JSON
/// ordering used by the owner challenge.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedAction {
    pub binding: ActionBinding,

    pub binding_digest: String,

    pub coverage: Vec<CoverageObservation>,
}

/// Resolved by the receiver. The original source fixes the role, occupancy generation,
/// session, attempt and settings. A vendor invocation must belong to that same round. All
/// managed entry points resolve the same action.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionBinding {
    pub action_id: String,

    pub execution: InstanceAddress,

    pub expires_at_ms: i64,

    pub grant_version: i64,

    /// The approval message written to the original role’s chat in the same transaction that
    /// creates the approval. messageId opens that message.
    pub mailbox: MailboxRef,

    pub operation: String,

    pub original_action: OriginalSource,

    pub parameter_digest: String,

    pub request: LiveInvocation,

    pub rule_version: i64,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub target: ApprovalTarget,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

/// The approval message written to the original role’s chat in the same transaction that
/// creates the approval. messageId opens that message.
///
/// A message in a particular role mailbox. The stable role stays the addressee after its
/// occupant or session changes.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MailboxRef {
    pub conversation_id: String,

    pub message_id: String,

    pub role: RoleAddress,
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
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

/// The original driver.approvalPending target, vendor request and tool call. The frame
/// header requestId identifies transport reports and acknowledgements separately.
///
/// Original authenticated session tool request. connectionId identifies the live session
/// connection, independently of the engine launch.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveInvocation {
    pub kind: LiveInvocationKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<VendorRoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor_request_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub connection_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LiveInvocationKind {
    Session,

    Vendor,
}

/// One observed interception scope and the environment actually tested. An empty observation
/// list supplies no coverage claim.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CoverageObservation {
    pub auth_mode: String,

    pub evidence_ref: String,

    pub host_version: String,

    pub outcome: CoverageObservationOutcome,

    pub path: Path,

    pub program_version: String,

    pub scope: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdk_version: Option<String>,

    pub tested_at_ms: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CoverageObservationOutcome {
    Intercepted,

    #[serde(rename = "passedThrough")]
    PassedThrough,

    Unconfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Path {
    #[serde(rename = "canUseTool")]
    CanUseTool,

    #[serde(rename = "commandHook")]
    CommandHook,

    #[serde(rename = "managedTool")]
    ManagedTool,

    #[serde(rename = "preToolUse")]
    PreToolUse,
}

/// Both views resolve one owner-inbox item of kind approval with sourceId equal to actionId.
/// Approval and rejection challenges name approvalId and the observed approval row version.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Approval {
    pub action_id: String,

    pub approval_id: String,

    pub item_id: String,

    pub state: ApprovalState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ApprovalState {
    Approved,

    Expired,

    Pending,

    Rejected,

    #[serde(rename = "requestClosed")]
    RequestClosed,

    #[serde(rename = "targetChanged")]
    TargetChanged,
}

/// Immutable claim on exactly one approved action, committed before external dispatch or
/// releasing its original callback.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalConsumption {
    pub action_id: String,

    pub approval_id: String,

    pub command_id: String,

    pub consumed_at_ms: i64,

    pub consumption_id: String,

    pub decision_id: String,

    pub dispatch_state: DispatchState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DispatchState {
    #[serde(rename = "possiblySent")]
    PossiblySent,

    #[serde(rename = "releasedUnconfirmed")]
    ReleasedUnconfirmed,
}

/// decisionId references the committed single-use owner decision. Rejection retains the
/// owner’s verbatim reason for the source mailbox.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalDecision {
    pub action_id: String,

    pub approval_id: String,

    pub decision_id: String,

    pub outcome: ApprovalDecisionOutcome,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalDecisionOutcome {
    Approved,

    Rejected,
}

/// A refusal before dispatch may have no consumption. Only an observed remote merge result
/// supplies resultCommit. It may differ from the approved PR head.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub action_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumption_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub evidence_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub result_commit: Option<String>,

    pub state: ActionResultState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ActionResultState {
    Confirmed,

    #[serde(rename = "notApplied")]
    NotApplied,

    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadApprovalParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub action_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub approval_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApproveParams {
    pub action_id: String,

    pub approval_id: String,

    pub binding_digest: String,

    pub proof: SignedProof,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RejectParams {
    pub action_id: String,

    pub approval_id: String,

    pub binding_digest: String,

    pub proof: SignedProof,

    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ApprovalRequestInput {
    RequestApprovalParams(RequestApprovalParams),
    RoundReportParams(RoundReportParams),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ApprovalRequestResult {
    Approval(Approval),
    RegisteredReport(RegisteredReport),
}
