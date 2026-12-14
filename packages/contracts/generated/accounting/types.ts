// Generated from packages/contracts/schema/accounting.json by scripts/gen-contracts.mjs. Do not edit.

/**
 * A version identifies one table in the vendor and currency. sourceRef names the source
 * whose grant is checked at publication.
 */
export type PriceVersionRef = {
    currency:  string;
    sourceRef: string;
    vendor:    string;
    version:   string;
}

export type PublishPricesParams = {
    table: PublishedPriceTable;
}

/**
 * Rates are integer currency millionths per 1,000,000 tokens. priceUsage sums all component
 * products before rounding half up once. The original usage time selects [effectiveFromMs,
 * effectiveUntilMs) in Unix milliseconds. An omitted end is open.
 */
export type PublishedPriceTable = {
    currency:          string;
    effectiveFromMs:   number;
    effectiveUntilMs?: number;
    models:            [ModelPrice, ...ModelPrice[]];
    sourceRef:         string;
    tokensPerUnit:     number;
    vendor:            string;
    version:           string;
}

export type ModelPrice = {
    model: string;
    rates: TokenRates;
}

export type TokenRates = {
    cacheCreation: number;
    cacheRead:     number;
    input:         number;
    output:        number;
}

/**
 * Only an explicit consumptionId requests consumption detail. With accountRef,
 * includeAccountLimits requests the money balance and rule version. Other requests retain
 * the original snapshot shape.
 */
export type ReadAccountingParams = {
    accountRef?:           string;
    consumptionId?:        string;
    includeAccountLimits?: boolean;
    scope?:                ScopeKind;
    scopeId?:              string;
    worldId?:              string;
}

export type ScopeKind = "world" | "node";

export type SaveAccountingLimitParams = {
    desktop?: DesktopBudgetAuth;
    limit:    BudgetLimitEdit;
    proof?:   SignedProof;
}

/**
 * The desktop generates a private 32-byte random credential. During enrollment the owner
 * service endorses its SHA-256 digest for this installation. Present the credential and
 * that same endorsement on the authenticated local connection for budget saves.
 */
export type DesktopBudgetAuth = {
    credential:  string;
    endorsement: string;
}

export type BudgetLimitEdit = {
    limit: BudgetLimitValue;
    scope: LedgerScope;
}

/**
 * An amount in the scope unit. null and the explicit unlimited value both remove the limit.
 */
export type BudgetLimitValue = BudgetLimitValueEnum | number | null;

export type BudgetLimitValueEnum = "unlimited";

/**
 * scopeId is the node, world or verified account reference. All money uses millionths of
 * the world currency. Only subscription windows have a windowId and use basis points.
 */
export type LedgerScope = {
    currency?: string;
    kind:      LedgerScopeKind;
    scopeId:   string;
    windowId?: string;
}

export type LedgerScopeKind = "node" | "world" | "accountWindow" | "accountMoney";

/**
 * Base64 signature of the complete challenge serialized as UTF-8 JSON with the same
 * canonical ordering as the operation digest. Use the registered control key after this
 * operation’s presence confirmation.
 */
export type SignedProof = {
    challenge: OwnerChallenge;
    signature: string;
}

/**
 * challengeId is a fresh random nonce. The signature covers the complete challenge,
 * including the control, target, version, digest and expiry.
 */
export type OwnerChallenge = {
    challengeId: string;
    controlId:   string;
    expiresAtMs: number;
    kind?:       ChallengeKind;
    request:     ChallengeRequest;
    /**
     * Display names for role IDs referenced in a settings challenge, supplied by the issuing
     * world.
     */
    roleNames?: { [key: string]: string };
    world:      WorldAddress;
}

export type ChallengeKind = "settings";

/**
 * Lowercase SHA-256 of the UTF-8 JSON object {method, target, params, expectedVersion} with
 * proof omitted from params. Sort object keys recursively by UTF-16 code unit, preserve
 * array order, use JSON.stringify escaping with no whitespace. Control identity comes from
 * the connection.
 */
export type ChallengeRequest = {
    operation:       string;
    operationDigest: string;
    /**
     * Only for owner.applySettings. The entire canonical unsigned operation, shown by the
     * signer.
     */
    settingsBytes?: string;
    /**
     * For budget.setLimit use budget.limit:<kind>:<scopeId>, appending :<windowId> only for
     * accountWindow. accountMoney uses the accountRef as scopeId. The operation digest binds
     * the limit, unit and expectedVersion. For a credential grant use
     * privacy.grant:world:<worldId>:<deviceId>:<instanceId>:<credentialRef> or
     * privacy.grant:node:<worldId>:<scopeId>:<deviceId>:<instanceId>:<credentialRef>. For a
     * browser identity use privacy.browserIdentityGrant: followed by the compact JSON array
     * [scope,worldId,scopeIdOrNull,deviceId,instanceId,credentialRef]. Pairing and revocation
     * use devices.trust: followed by the compact JSON array [peerDeviceId,peerInstanceId].
     */
    targetId: string;
    /**
     * Use the target's limitVersion from budget.read or its grant version from
     * privacy.listGrants, zero before the first change. The signed command carries the same
     * expectedVersion.
     */
    targetVersion: number;
}

export type WorldAddress = {
    deviceId:   string;
    instanceId: string;
    worldId:    string;
}

/**
 * Account limits and consumption detail are returned only when requested. Each balance and
 * its rule version come from this commit sequence.
 */
export type AccountingSnapshot = {
    accountMoney?:  LedgerBalance;
    accountWindows: LedgerBalance[];
    commitSequence: number;
    consumption?:   ConsumptionDetail;
    node?:          LedgerBalance;
    world:          LedgerBalance;
}

/**
 * used includes the signed correction. reserved is still in flight. basis describes the
 * latest usage posting and is absent until there is one.
 */
export type LedgerBalance = {
    basis?:     UsageBasis;
    correction: number;
    limit?:     number;
    /**
     * Version of this scope's budget.limit row. Starts at zero and increments only on a
     * committed limit change. Use it for both budget.setLimit expectedVersion and the owner
     * challenge targetVersion.
     */
    limitVersion: number;
    reserved:     number;
    scope:        LedgerScope;
    used:         number;
}

/**
 * sourceRef identifies the original report or the estimation basis. Times are Unix
 * milliseconds.
 */
export type UsageBasis = {
    confidence?:  Confidence;
    kind:         BasisKind;
    observedAtMs: number;
    reason?:      string;
    sourceRef:    string;
}

export type Confidence = "low" | "medium" | "high";

export type BasisKind = "reported" | "estimated";

/**
 * All rows refer to the original consumption. The original estimate and per-source quotes
 * survive later postings. priceTables supplies the published versions used to reproduce the
 * estimate and corrections.
 */
export type ConsumptionDetail = {
    accountRef:       string;
    consumptionId:    string;
    currency:         string;
    model:            string;
    originalEstimate: UsageQuote;
    postings:         BudgetPosting[];
    priceTables:      PublishedPriceTable[];
    usage:            UsageEvidence[];
}

/**
 * Original amount in currency millionths and the basis used at the time, even when no
 * comparable price was available.
 */
export type UsageQuote = {
    amount:          number;
    basis:           UsageBasis;
    pricedModel?:    string;
    pricingVersion?: string;
    tokens?:         TokenUsage;
}

export type TokenUsage = {
    cacheCreation?: number;
    cacheRead?:     number;
    input?:         number;
    output?:        number;
}

/**
 * One posting per consumption, ledger and source. A correction is a signed delta. All
 * applicable token-priced ledgers (node, world and accountMoney) share the original
 * consumption ID.
 */
export type BudgetPosting = {
    amount:          number;
    basis:           UsageBasis;
    consumptionId:   string;
    kind:            PostingKind;
    pricedModel?:    string;
    pricingVersion?: string;
    reading?:        UsageReading;
    repricing?:      Repricing;
    scope:           LedgerScope;
    sourceId:        string;
}

export type PostingKind = "used" | "correction";

/**
 * The source ID survives replay. Missing token components remain absent. Pricing and
 * corrections refer back to this evidence.
 */
export type UsageReading = {
    accountWindows?: WindowReading[];
    basis:           UsageBasis;
    consumptionId:   string;
    model:           string;
    pricedModel?:    string;
    pricingVersion?: string;
    sourceId:        string;
    sourceSequence?: number;
    tokens:          TokenUsage;
}

export type WindowReading = {
    accountRef: string;
    basis:      UsageBasis;
    usedBps:    number;
    windowId:   string;
}

/**
 * previousNetMicros is the sum of all signed posting amounts for this consumption ID in
 * this ledger. The signed price correction equals recalculatedMicros minus
 * previousNetMicros. Each price version applies once to each applicable node, world or
 * accountMoney ledger. Subscription windows track basis points.
 */
export type Repricing = {
    previousNetMicros:  number;
    recalculatedMicros: number;
}

/**
 * The original budget.usage quote and model reading. A normalized meter delta also carries
 * the driver's raw source, watermark and parent evidence. When provided, rawTokens holds
 * the counters before driver normalization. Missing counters remain absent. A pending child
 * can carry its evidence without a charge.
 */
export type UsageEvidence = {
    amount?:          number;
    basis?:           UsageBasis;
    meterSequence?:   number;
    parentInclusion?: ParentInclusion;
    parentSourceId?:  string;
    pricedModel?:     string;
    pricingVersion?:  string;
    rawSourceId?:     string;
    rawTokens?:       TokenUsage;
    reading:          UsageReading;
}

export type ParentInclusion = "included" | "independent" | "unknown";

/**
 * Rounds whose startedAtMs falls in [fromMs, untilMs), in Unix milliseconds. An omitted
 * bound is open. Without dayBoundariesMs every selected round is returned.
 */
export type ReadUsageHistoryParams = {
    /**
     * Strictly increasing local midnights supplied by the caller. Replace details in each
     * half-open interval with daily totals per currency. Rounds outside these intervals retain
     * their details.
     */
    dayBoundariesMs?: [number, number, ...number[]];
    fromMs?:          number;
    untilMs?:         number;
}

/**
 * Rounds in start order, all from this commit sequence.
 */
export type UsageHistory = {
    commitSequence: number;
    days?:          UsageDay[];
    rounds:         UsageRound[];
}

/**
 * Totals of reconciled rounds starting in one requested interval, in one currency. Empty
 * intervals are omitted. Amounts are currency millionths.
 */
export type UsageDay = {
    amount:       number;
    cacheTokens:  number;
    currency:     string;
    inputTokens:  number;
    outputTokens: number;
    startedAtMs:  number;
    workMs:       number;
}

/**
 * One round's consumption. amount is in currency millionths: the settled net charge, or the
 * metered amount while the round is still running. startedAtMs is when the round reserved
 * its budget; endedAtMs is the latest usage or terminal reading, absent before any.
 * estimated is true when any part of the amount rests on an estimate rather than reported
 * usage.
 */
export type UsageRound = {
    accountRef:    string;
    amount:        number;
    consumptionId: string;
    currency:      string;
    endedAtMs?:    number;
    estimated:     boolean;
    model:         string;
    models:        ModelUsage[];
    roleId:        string;
    scope:         ScopeKind;
    scopeId?:      string;
    startedAtMs:   number;
    state:         State;
    vendor?:       string;
}

/**
 * Reconciled tokens and amount for one model in a round. independent marks a subagent the
 * vendor billed separately from its parent. unpriced is true when some of these tokens had
 * no comparable price. cacheSaved, in currency millionths, is what the cache-read tokens
 * would have cost more at the input rate of the price each reading was charged at; absent
 * when no counted reading has a price.
 */
export type ModelUsage = {
    amount:      number;
    cacheSaved?: number;
    independent: boolean;
    model:       string;
    tokens:      TokenUsage;
    unpriced:    boolean;
}

export type State = "reserved" | "settled" | "released";
