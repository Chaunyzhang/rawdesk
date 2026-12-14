/// Generated from packages/contracts/schema/accounting.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

/// A version identifies one table in the vendor and currency. sourceRef names the source
/// whose grant is checked at publication.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PriceVersionRef {
    pub currency: String,

    pub source_ref: String,

    pub vendor: String,

    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PublishPricesParams {
    pub table: PublishedPriceTable,
}

/// Rates are integer currency millionths per 1,000,000 tokens. priceUsage sums all component
/// products before rounding half up once. The original usage time selects [effectiveFromMs,
/// effectiveUntilMs) in Unix milliseconds. An omitted end is open.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublishedPriceTable {
    pub currency: String,

    pub effective_from_ms: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub effective_until_ms: Option<i64>,

    pub models: Vec<ModelPrice>,

    pub source_ref: String,

    pub tokens_per_unit: i64,

    pub vendor: String,

    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ModelPrice {
    pub model: String,

    pub rates: TokenRates,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenRates {
    pub cache_creation: i64,

    pub cache_read: i64,

    pub input: i64,

    pub output: i64,
}

/// Only an explicit consumptionId requests consumption detail. With accountRef,
/// includeAccountLimits requests the money balance and rule version. Other requests retain
/// the original snapshot shape.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadAccountingParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_ref: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumption_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_account_limits: Option<bool>,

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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveAccountingLimitParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop: Option<DesktopBudgetAuth>,

    pub limit: BudgetLimitEdit,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub proof: Option<SignedProof>,
}

/// The desktop generates a private 32-byte random credential. During enrollment the owner
/// service endorses its SHA-256 digest for this installation. Present the credential and
/// that same endorsement on the authenticated local connection for budget saves.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DesktopBudgetAuth {
    pub credential: String,

    pub endorsement: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BudgetLimitEdit {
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
/// the world currency. Only subscription windows have a windowId and use basis points.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerScope {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currency: Option<String>,

    pub kind: LedgerScopeKind,

    pub scope_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LedgerScopeKind {
    #[serde(rename = "accountMoney")]
    AccountMoney,

    #[serde(rename = "accountWindow")]
    AccountWindow,

    Node,

    World,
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
    /// accountWindow. accountMoney uses the accountRef as scopeId. The operation digest binds
    /// the limit, unit and expectedVersion. For a credential grant use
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

/// Account limits and consumption detail are returned only when requested. Each balance and
/// its rule version come from this commit sequence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountingSnapshot {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_money: Option<LedgerBalance>,

    pub account_windows: Vec<LedgerBalance>,

    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub consumption: Option<ConsumptionDetail>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<LedgerBalance>,

    pub world: LedgerBalance,
}

/// used includes the signed correction. reserved is still in flight. basis describes the
/// latest usage posting and is absent until there is one.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerBalance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub basis: Option<UsageBasis>,

    pub correction: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub limit: Option<i64>,

    /// Version of this scope's budget.limit row. Starts at zero and increments only on a
    /// committed limit change. Use it for both budget.setLimit expectedVersion and the owner
    /// challenge targetVersion.
    pub limit_version: i64,

    pub reserved: i64,

    pub scope: LedgerScope,

    pub used: i64,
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

/// All rows refer to the original consumption. The original estimate and per-source quotes
/// survive later postings. priceTables supplies the published versions used to reproduce the
/// estimate and corrections.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConsumptionDetail {
    pub account_ref: String,

    pub consumption_id: String,

    pub currency: String,

    pub model: String,

    pub original_estimate: UsageQuote,

    pub postings: Vec<BudgetPosting>,

    pub price_tables: Vec<PublishedPriceTable>,

    pub usage: Vec<UsageEvidence>,
}

/// Original amount in currency millionths and the basis used at the time, even when no
/// comparable price was available.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageQuote {
    pub amount: i64,

    pub basis: UsageBasis,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priced_model: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub tokens: Option<TokenUsage>,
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

/// One posting per consumption, ledger and source. A correction is a signed delta. All
/// applicable token-priced ledgers (node, world and accountMoney) share the original
/// consumption ID.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetPosting {
    pub amount: i64,

    pub basis: UsageBasis,

    pub consumption_id: String,

    pub kind: PostingKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priced_model: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reading: Option<UsageReading>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub repricing: Option<Repricing>,

    pub scope: LedgerScope,

    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PostingKind {
    Correction,

    Used,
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

/// previousNetMicros is the sum of all signed posting amounts for this consumption ID in
/// this ledger. The signed price correction equals recalculatedMicros minus
/// previousNetMicros. Each price version applies once to each applicable node, world or
/// accountMoney ledger. Subscription windows track basis points.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repricing {
    pub previous_net_micros: i64,

    pub recalculated_micros: i64,
}

/// The original budget.usage quote and model reading. A normalized meter delta also carries
/// the driver's raw source, watermark and parent evidence. When provided, rawTokens holds
/// the counters before driver normalization. Missing counters remain absent. A pending child
/// can carry its evidence without a charge.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageEvidence {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub amount: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub basis: Option<UsageBasis>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub meter_sequence: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_inclusion: Option<ParentInclusion>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub priced_model: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_source_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_tokens: Option<TokenUsage>,

    pub reading: UsageReading,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ParentInclusion {
    Included,

    Independent,

    Unknown,
}

/// Rounds whose startedAtMs falls in [fromMs, untilMs), in Unix milliseconds. An omitted
/// bound is open. Without dayBoundariesMs every selected round is returned.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReadUsageHistoryParams {
    /// Strictly increasing local midnights supplied by the caller. Replace details in each
    /// half-open interval with daily totals per currency. Rounds outside these intervals retain
    /// their details.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub day_boundaries_ms: Option<Vec<i64>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_ms: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub until_ms: Option<i64>,
}

/// Rounds in start order, all from this commit sequence.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageHistory {
    pub commit_sequence: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub days: Option<Vec<UsageDay>>,

    pub rounds: Vec<UsageRound>,
}

/// Totals of reconciled rounds starting in one requested interval, in one currency. Empty
/// intervals are omitted. Amounts are currency millionths.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageDay {
    pub amount: i64,

    pub cache_tokens: i64,

    pub currency: String,

    pub input_tokens: i64,

    pub output_tokens: i64,

    pub started_at_ms: i64,

    pub work_ms: i64,
}

/// One round's consumption. amount is in currency millionths: the settled net charge, or the
/// metered amount while the round is still running. startedAtMs is when the round reserved
/// its budget; endedAtMs is the latest usage or terminal reading, absent before any.
/// estimated is true when any part of the amount rests on an estimate rather than reported
/// usage.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageRound {
    pub account_ref: String,

    pub amount: i64,

    pub consumption_id: String,

    pub currency: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub ended_at_ms: Option<i64>,

    pub estimated: bool,

    pub model: String,

    pub models: Vec<ModelUsage>,

    pub role_id: String,

    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub started_at_ms: i64,

    pub state: State,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub vendor: Option<String>,
}

/// Reconciled tokens and amount for one model in a round. independent marks a subagent the
/// vendor billed separately from its parent. unpriced is true when some of these tokens had
/// no comparable price. cacheSaved, in currency millionths, is what the cache-read tokens
/// would have cost more at the input rate of the price each reading was charged at; absent
/// when no counted reading has a price.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelUsage {
    pub amount: i64,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_saved: Option<i64>,

    pub independent: bool,

    pub model: String,

    pub tokens: TokenUsage,

    pub unpriced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Released,

    Reserved,

    Settled,
}
