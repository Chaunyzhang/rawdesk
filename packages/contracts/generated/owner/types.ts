// Generated from packages/contracts/schema/owner.json by scripts/gen-contracts.mjs. Do not edit.

export type DeviceSignedProof = {
    challenge: DeviceOwnerChallenge;
    signature: string;
}

/**
 * Issued and consumed on this instance without a company database. Sign the complete UTF-8
 * canonical JSON including kind and device. The registered local control supplies the
 * verification key.
 */
export type DeviceOwnerChallenge = {
    challengeId: string;
    controlId:   string;
    device:      InstanceAddress;
    expiresAtMs: number;
    kind:        DeviceOwnerChallengeKind;
    request:     DeviceChallengeRequest;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

export type DeviceOwnerChallengeKind = "device";

/**
 * Digest the complete local instance command, excluding proof, exactly as for a company
 * challenge. The operation binds the peer identity, trust version and pairing session.
 *
 * Lowercase SHA-256 of the UTF-8 JSON object {method, target, params, expectedVersion} with
 * proof omitted from params. Sort object keys recursively by UTF-16 code unit, preserve
 * array order, use JSON.stringify escaping with no whitespace. Control identity comes from
 * the connection.
 */
export type DeviceChallengeRequest = {
    operation:       Operation;
    operationDigest: string;
    /**
     * Only for owner.applySettings. The entire canonical unsigned operation, shown by the
     * signer.
     */
    settingsBytes?: string;
    /**
     * For budget.setLimit use budget.limit:<kind>:<scopeId>, appending :<windowId> only for
     * accountWindow. accountMoney and accountCredits each use the accountRef as scopeId. The
     * operation digest binds the limit, unit, creditsEnabled and expectedVersion. For a
     * credential grant use privacy.grant:<businessId>:<deviceId>:<instanceId>:<credentialRef>.
     * For a browser identity use privacy.browserIdentityGrant: followed by the compact JSON
     * array of the same four strings. Pairing and revocation use devices.trust: followed by the
     * compact JSON array [peerDeviceId,peerInstanceId].
     */
    targetId: string;
    /**
     * Use the target's limitVersion from budget.read or its grant version from
     * privacy.listGrants, zero before the first change. The signed command carries the same
     * expectedVersion.
     */
    targetVersion: number;
}

export type Operation = "devices.pair" | "devices.unpair";

/**
 * The committed, single consumption of the verified challenge.
 */
export type OwnerDecision = {
    challengeId:     string;
    commandId:       string;
    controlId:       string;
    decidedAtMs:     number;
    decisionId:      string;
    operation:       string;
    operationDigest: string;
    targetId:        string;
    targetVersion:   number;
}

export type ListGrantsParams = {
    businessId: string;
    cursor?:    string;
}

/**
 * Grants for one business, ordered by execution device, instance and credential reference.
 * Include revoked grants with their current version. A target absent from the complete
 * snapshot has granted=false and version zero.
 */
export type GrantSnapshot = {
    grants:   VersionedGrant[];
    position: SnapshotPosition;
}

export type VersionedGrant = {
    grant: ScopeGrant;
    /**
     * Observed browser identity runtime availability on the execution device. Omit when
     * unreported.
     */
    runtimeAvailability?: RuntimeAvailability;
    /**
     * Committed privacy.grant row version for this exact business, device, instance and
     * credential reference. Each committed grant change increments it by one.
     */
    version: number;
}

/**
 * credentialRef names one resource in the selected kind on this business and execution
 * instance. An absent kind means credential and retains the original row, target and signed
 * bytes. A browser identity has its own row and challenge target. Only references travel in
 * this command.
 */
export type ScopeGrant = {
    businessId:    string;
    credentialRef: string;
    execution:     InstanceAddress;
    granted:       boolean;
    resourceKind?: ResourceKind;
}

export type ResourceKind = "credential" | "browserIdentity";

/**
 * Observed browser identity runtime availability on the execution device. Omit when
 * unreported.
 */
export type RuntimeAvailability = {
    available: boolean;
    reason?:   string;
}

export type SnapshotPosition = {
    complete:             boolean;
    connectionGeneration: number;
    filter:               { [key: string]: unknown };
    nextCursor?:          string;
    snapshotId:           string;
    target:               TargetAddress;
    watermark:            number;
}

/**
 * Each operation specifies the address at which its owner accepts the request.
 */
export type TargetAddress = {
    companyId?: string;
    deviceId:   string;
    instanceId: string;
    roleId?:    string;
}

export type BudgetSetting = {
    limit: BudgetLimitEdit;
}

export type BudgetLimitEdit = {
    creditsEnabled?: boolean;
    limit:           BudgetLimitValue;
    scope:           LedgerScope;
}

/**
 * An amount in the scope unit. null and the explicit unlimited value both remove the limit.
 */
export type BudgetLimitValue = BudgetLimitValueEnum | number | null;

export type BudgetLimitValueEnum = "unlimited";

/**
 * scopeId is the business, company or verified account reference. All money uses millionths
 * of the company currency. Account credits use millionths of the official balance unit
 * (CREDIT for pure credits). Only subscription windows have a windowId and use basis points.
 */
export type LedgerScope = {
    currency?: string;
    kind:      Kind;
    scopeId:   string;
    windowId?: string;
}

export type Kind = "business" | "company" | "accountWindow" | "accountMoney" | "accountCredits";

export type PreviousBudgetSetting = {
    limit: Limit;
}

export type Limit = {
    creditsEnabled?: boolean;
    limit:           BudgetLimitValue;
    scope:           LedgerScope;
}

export type RulesSetting = {
    rules: IrreversibleRule[];
}

/**
 * Match the resolved operation and any specified repository, target branch and canonical
 * parameter fields.
 */
export type IrreversibleRule = {
    operation:     string;
    parameters?:   { [key: string]: unknown };
    repository?:   string;
    ruleId:        string;
    targetBranch?: string;
}

export type GrantSetting = {
    grant: ScopeGrant;
}

export type ApplySettingsParams = {
    changes:  [SettingsChange, ...SettingsChange[]];
    desktop?: DesktopBudgetAuth;
    proof?:   SignedProof;
}

/**
 * before and params are settings in the same domain format for the same target. The writer
 * checks before against the committed values.
 */
export type SettingsChange = {
    before:          BeforeClass;
    expectedVersion: number;
    method:          Method;
    params:          ParamsClass;
}

export type BeforeClass = {
    limit?:   Limit;
    rules?:   IrreversibleRule[];
    grant?:   ScopeGrant;
    enabled?: boolean;
    sound?:   boolean;
}

export type Method = "budget.setLimit" | "approvals.setRules" | "privacy.setGrant" | "notifications.configure";

export type ParamsClass = {
    limit?:   BudgetLimitEdit;
    rules?:   IrreversibleRule[];
    grant?:   ScopeGrant;
    enabled?: boolean;
    sound?:   boolean;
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
    company:     CompanyAddress;
    controlId:   string;
    expiresAtMs: number;
    kind?:       OwnerChallengeKind;
    request:     ChallengeRequest;
}

export type CompanyAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
}

export type OwnerChallengeKind = "settings";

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
     * accountWindow. accountMoney and accountCredits each use the accountRef as scopeId. The
     * operation digest binds the limit, unit, creditsEnabled and expectedVersion. For a
     * credential grant use privacy.grant:<businessId>:<deviceId>:<instanceId>:<credentialRef>.
     * For a browser identity use privacy.browserIdentityGrant: followed by the compact JSON
     * array of the same four strings. Pairing and revocation use devices.trust: followed by the
     * compact JSON array [peerDeviceId,peerInstanceId].
     */
    targetId: string;
    /**
     * Use the target's limitVersion from budget.read or its grant version from
     * privacy.listGrants, zero before the first change. The signed command carries the same
     * expectedVersion.
     */
    targetVersion: number;
}

export type SettingsReceipt = {
    decisionId?: string;
    /**
     * Committed version for each change, in request order.
     */
    versions: number[];
}

/**
 * Original handler for business, company and subscription window rules. The accounting
 * handler also checks the established unit of account money and credits.
 */
export type SetLimitParams = {
    limit: BudgetLimit;
    proof: SignedProof;
}

export type BudgetLimit = {
    /**
     * Only on the accountCredits rule. Absent means disabled. Its limit is independent of the
     * account money limit.
     */
    creditsEnabled?: boolean;
    limit:           number;
    scope:           LedgerScope;
}

/**
 * The installed credential writer only accepts absent or credential resourceKind. Register
 * the resource-aware operation with its writer.
 */
export type SetGrantParams = {
    grant: ScopeGrant;
    proof: SignedProof;
}

/**
 * The resource writer compares the exact kind-specific challenge target and version before
 * consuming a decision.
 */
export type SetResourceGrantParams = {
    grant: ScopeGrant;
    proof: SignedProof;
}

/**
 * version is the target's committed limit or grant version after consuming the challenge.
 */
export type OwnerChangeReceipt = {
    decisionId: string;
    version:    number;
}

/**
 * Keep actor and authorization references even on denial. Do not store credential bytes or
 * signatures.
 */
export type OwnerAudit = {
    auditId:              string;
    authorizationVersion: number;
    commandId:            string;
    controlId?:           string;
    decisionId?:          string;
    identityKind:         IdentityKind;
    operation:            string;
    result:               Result;
    subjectId:            string;
    targetRef:            string;
}

export type IdentityKind = "owner" | "role";

export type Result = "applied" | "denied";

/**
 * Some Stage-1 messages and original source references had no ownership fields at all.
 */
export type ListInboxParams<View extends "legacy" | "wire" = "legacy"> = {
    businessId?: string;
    companyId?:  string;
    cursor?:     string;
    scope?:      ScopeKind;
} & (View extends "legacy" ? { scope?: "business" } : {})

export type ScopeKind = "company" | "business";

export type ReadInboxParams = {
    itemId: string;
}

export type InboxSnapshot<View extends "legacy" | "wire" = "legacy"> = {
    items:    InboxItem<View>[];
    position: SnapshotPosition;
}

/**
 * The role chat and the unified inbox display this same item ID. Owner-private items
 * require the trusted control connection.
 *
 * Existing business records may omit scope and companyId together. An explicit scope always
 * identifies its company.
 */
export type InboxItem<View extends "legacy" | "wire" = "legacy"> = {
    body:           string;
    businessId?:    string;
    companyId?:     string;
    conversationId: string;
    /**
     * Unix time in milliseconds at the engine write. Zero means the legacy item has no recorded
     * creation time.
     */
    createdAtMs?: number;
    itemId:       string;
    /**
     * Kinds produced by RawDesk are listed in examples. Readers preserve other nonempty values
     * for compatibility.
     */
    kind:        string;
    materials?:  MaterialRequest[];
    options?:    string[];
    origin?:     MailboxRef;
    receipt?:    ReceiptRef;
    recipient?:  MessageAuthor;
    recordId?:   string;
    resolution?: Resolution;
    responses?:  ItemResponse[];
    scope?:      ScopeKind;
    /**
     * For organization.changed this is the activity event ID. Its data.revisions lists the
     * changed subjects, their new and previous versions and the author. Use revisions.read for
     * the full before and after states.
     */
    sourceId:   string;
    sourceRole: RoleAddress;
    status:     Status;
    /**
     * Unix time in milliseconds of the latest committed content or status change, when recorded.
     */
    updatedAtMs?: number;
    version?:     number;
    visibility:   Visibility;
} & (View extends "legacy" ? { businessId: string; scope?: "business" } : {})

export type MaterialRequest = {
    content: string;
    reason:  string;
}

/**
 * A message in a particular role mailbox. The stable role stays the addressee after its
 * occupant or session changes.
 */
export type MailboxRef = {
    conversationId: string;
    messageId:      string;
    role:           RoleAddress;
}

export type RoleAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
    roleId:     string;
}

/**
 * The original command receipt on this company writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

/**
 * The owner, role or system that sent the message. For a role, subjectId is its stable
 * roleId.
 */
export type MessageAuthor = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
    kind:       RecipientKind;
    subjectId:  string;
}

export type RecipientKind = "owner" | "role" | "system";

export type Resolution = "answered" | "withdrawn";

/**
 * Each response belongs to the original item. A forwarded opinion is distinct from the
 * authenticated owner’s final decision.
 */
export type ItemResponse = {
    author:    MessageAuthor;
    body?:     string;
    causeId:   string;
    causeKind: MessageCauseKind;
    invitee?:  RoleAddress;
    kind:      ItemResponseKind;
    mail:      MailboxRef;
    option?:   string;
    receipt:   ReceiptRef;
    recordId?: string;
}

/**
 * Meaning of causeId: a replied-to message, a related assignment, the original source being
 * corrected, or an action referenced by approval mail.
 */
export type MessageCauseKind = "message" | "assignment" | "correction" | "action";

export type ItemResponseKind = "forward" | "opinion" | "answer" | "decision" | "withdraw";

export type Status = "open" | "resolved";

export type Visibility = "business" | "company" | "owner";

export type SystemMessagePage = {
    messages: SystemMessage[];
    position: SnapshotPosition;
}

export type SystemMessage = {
    body:        string;
    businessId?: string;
    category:    Category;
    createdAtMs: number;
    details:     { [key: string]: unknown };
    itemId:      string;
    kind:        SystemMessageKind;
    sourceRole?: RoleAddress;
    state?:      State;
    updatedAtMs: number;
}

export type Category = "error" | "reminder" | "notification";

export type SystemMessageKind = "runtime.failed" | "runtime.buildFailed" | "execution.VENDOR_ERROR" | "execution.invalidReport" | "execution.accountMissing" | "execution.ACCOUNT_LOGIN_REQUIRED" | "execution.ACCOUNT_QUOTA_EXHAUSTED" | "budget.alert" | "organization.changed";

export type State = "active" | "cleared";

/**
 * Some Stage-1 messages and original source references had no ownership fields at all.
 */
export type SubscribeSystemParams<View extends "legacy" | "wire" = "legacy"> = {
    afterSequence: number;
    businessId?:   string;
    companyId?:    string;
    scope?:        ScopeKind;
} & (View extends "legacy" ? { scope?: "business" } : {})

export type SystemMessageUpdate = {
    commitSequence: number;
    messages:       SystemMessage[];
}

export type InboxUpdate<View extends "legacy" | "wire" = "legacy"> = {
    commitSequence: number;
    items:          InboxItem<View>[];
}
