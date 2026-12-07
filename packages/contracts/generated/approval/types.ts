// Generated from packages/contracts/schema/approval.json by scripts/gen-contracts.mjs. Do not edit.

export type ObjectTarget = {
    kind:     ObjectTargetKind;
    objectId: string;
    version:  string;
}

export type ObjectTargetKind = "object";

/**
 * headSha is exact. If baseSha is present, execution requires atomic enforcement of both
 * commits and branch protection.
 */
export type MergeTarget = {
    baseSha?:     string;
    headSha:      string;
    kind:         MergeTargetKind;
    pullRequest:  PullRequestRef;
    strategy:     Strategy;
    targetBranch: string;
}

export type MergeTargetKind = "pullRequestMerge";

/**
 * Canonical remote repository identity and the PR number within it.
 */
export type PullRequestRef = {
    number:     number;
    repository: string;
}

export type Strategy = "merge" | "squash" | "rebase";

/**
 * The original driver.approvalPending target, vendor request and tool call. The frame
 * header requestId identifies transport reports and acknowledgements separately.
 */
export type VendorInvocation = {
    kind:            VendorInvocationKind;
    target:          VendorRoundRef;
    toolCallId:      string;
    vendorRequestId: string;
}

export type VendorInvocationKind = "vendor";

/**
 * The vendor connection has its own lifetime across engine re-handshakes. Keep the original
 * vendor round ID when observed.
 */
export type VendorRoundRef = {
    round:                      RoundRef;
    vendorConnectionGeneration: number;
    vendorRoundId?:             string;
    vendorSessionId:            string;
}

/**
 * Original RawDesk round attempt. The role address names the holding company. The execution
 * endpoint is bound independently.
 */
export type RoundRef = {
    attemptId:           string;
    occupancyGeneration: number;
    role:                RoleAddress;
    roundId:             string;
    sessionId:           string;
}

export type RoleAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
    roleId:     string;
}

/**
 * Original authenticated session tool request. connectionId identifies the live session
 * connection, independently of the engine launch.
 */
export type SessionInvocation = {
    connectionId: string;
    kind:         SessionInvocationKind;
    requestId:    string;
}

export type SessionInvocationKind = "session";

export type RuleSet = {
    rules:   IrreversibleRule[];
    version: number;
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

export type RuleListParams = {
}

/**
 * The owner challenge names approvals.rules:<companyId> and the rule-list version read by
 * the control. An unconfigured list has version zero.
 */
export type SetRulesParams = {
    proof: SignedProof;
    rules: IrreversibleRule[];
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
    kind?:       ChallengeKind;
    request:     ChallengeRequest;
}

export type CompanyAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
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

export type RegisteredReport = {
    attemptId: string;
    reportId:  string;
}

export type RoundReportParams = {
    operation:   string;
    options?:    string[];
    parameters?: { [key: string]: unknown };
    report:      string;
    target:      ReportTarget;
}

export type ReportTarget = {
    kind:          ApprovalTargetKind;
    objectId?:     string;
    version?:      string;
    baseSha?:      string;
    headSha?:      string;
    pullRequest?:  PullRequestRef;
    strategy?:     Strategy;
    targetBranch?: string;
}

export type ApprovalTargetKind = "object" | "pullRequestMerge";

/**
 * Ordinary caller intent. Resolve the actual request, subject, rule, grant, digest and
 * target on the authenticated receiving side.
 */
export type RequestApprovalParams = {
    actionId:  string;
    operation: string;
    /**
     * Custom reply texts for the owner to send to this agent.
     */
    options?:   string[];
    parameters: { [key: string]: unknown };
    /**
     * Your verbatim report to the owner.
     */
    report?: string;
    target:  ApprovalTarget;
}

/**
 * headSha is exact. If baseSha is present, execution requires atomic enforcement of both
 * commits and branch protection.
 */
export type ApprovalTarget = {
    kind:          ApprovalTargetKind;
    objectId?:     string;
    version?:      string;
    baseSha?:      string;
    headSha?:      string;
    pullRequest?:  PullRequestRef;
    strategy?:     Strategy;
    targetBranch?: string;
}

/**
 * Projection at the approval row version. Both UI entry points read the same action,
 * conditions, decision and measured coverage.
 */
export type ApprovalCard<View extends "legacy" | "wire" = "legacy"> = {
    action:       ManagedAction<View>;
    approval:     Approval;
    consumption?: ApprovalConsumption;
    decision?:    ApprovalDecision;
    /**
     * Latest observed words from the original round when report is empty.
     */
    latestSpeech?: string;
    options?:      string[];
    reason?:       string;
    /**
     * Empty when the agent supplied no report.
     */
    report?: string;
    result?: ActionResult;
    round?:  RoundRef;
    version: number;
}

/**
 * bindingDigest is lowercase SHA-256 of the binding encoded with the canonical JSON
 * ordering used by the owner challenge.
 */
export type ManagedAction<View extends "legacy" | "wire" = "legacy"> = {
    binding:       ActionBinding<View>;
    bindingDigest: string;
    coverage:      CoverageObservation[];
}

/**
 * Resolved by the receiver. The original source fixes the role, occupancy generation,
 * session, attempt and settings. A vendor invocation must belong to that same round. All
 * managed entry points resolve the same action.
 *
 * Existing business records may omit scope and companyId together. An explicit scope always
 * identifies its company.
 */
export type ActionBinding<View extends "legacy" | "wire" = "legacy"> = {
    actionId:     string;
    businessId?:  string;
    companyId?:   string;
    execution:    InstanceAddress;
    expiresAtMs:  number;
    grantVersion: number;
    /**
     * The approval message written to the original role’s chat in the same transaction that
     * creates the approval. messageId opens that message.
     */
    mailbox:         MailboxRef;
    operation:       string;
    originalAction:  OriginalSource<View>;
    parameterDigest: string;
    request:         LiveInvocation;
    ruleVersion:     number;
    scope?:          ScopeKind;
    target:          ApprovalTarget;
} & (View extends "legacy" ? { businessId: string; scope?: "business" } : {})

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

/**
 * The approval message written to the original role’s chat in the same transaction that
 * creates the approval. messageId opens that message.
 *
 * A message in a particular role mailbox. The stable role stays the addressee after its
 * occupant or session changes.
 */
export type MailboxRef = {
    conversationId: string;
    messageId:      string;
    role:           RoleAddress;
}

/**
 * The immutable original or its durable content reference, the holder and the settings
 * actually in force.
 *
 * Some Stage-1 messages and original source references had no ownership fields at all.
 */
export type OriginalSource<View extends "legacy" | "wire" = "legacy"> = {
    businessId?:     string;
    causeId:         string;
    commandId:       string;
    companyId?:      string;
    holder:          InstanceAddress;
    originalRef:     string;
    round:           RoundRef;
    scope?:          ScopeKind;
    settingsVersion: string;
    sourceId:        string;
} & (View extends "legacy" ? { scope?: "business" } : {})

export type ScopeKind = "company" | "business";

/**
 * The original driver.approvalPending target, vendor request and tool call. The frame
 * header requestId identifies transport reports and acknowledgements separately.
 *
 * Original authenticated session tool request. connectionId identifies the live session
 * connection, independently of the engine launch.
 */
export type LiveInvocation = {
    kind:             LiveInvocationKind;
    target?:          VendorRoundRef;
    toolCallId?:      string;
    vendorRequestId?: string;
    connectionId?:    string;
    requestId?:       string;
}

export type LiveInvocationKind = "vendor" | "session";

/**
 * One observed interception scope and the environment actually tested. An empty observation
 * list supplies no coverage claim.
 */
export type CoverageObservation = {
    authMode:       string;
    evidenceRef:    string;
    hostVersion:    string;
    outcome:        CoverageObservationOutcome;
    path:           Path;
    programVersion: string;
    scope:          string;
    sdkVersion?:    string;
    testedAtMs:     number;
}

export type CoverageObservationOutcome = "intercepted" | "passedThrough" | "unconfirmed";

export type Path = "managedTool" | "preToolUse" | "canUseTool" | "commandHook";

/**
 * Both views resolve one owner-inbox item of kind approval with sourceId equal to actionId.
 * Approval and rejection challenges name approvalId and the observed approval row version.
 */
export type Approval = {
    actionId:   string;
    approvalId: string;
    itemId:     string;
    state:      ApprovalState;
}

export type ApprovalState = "pending" | "approved" | "rejected" | "expired" | "targetChanged" | "requestClosed";

/**
 * Immutable claim on exactly one approved action, committed before external dispatch or
 * releasing its original callback.
 */
export type ApprovalConsumption = {
    actionId:      string;
    approvalId:    string;
    commandId:     string;
    consumedAtMs:  number;
    consumptionId: string;
    decisionId:    string;
    dispatchState: DispatchState;
}

export type DispatchState = "possiblySent" | "releasedUnconfirmed";

/**
 * decisionId references the committed single-use owner decision. Rejection retains the
 * owner’s verbatim reason for the source mailbox.
 */
export type ApprovalDecision = {
    actionId:   string;
    approvalId: string;
    decisionId: string;
    outcome:    ApprovalDecisionOutcome;
    reason?:    string;
}

export type ApprovalDecisionOutcome = "approved" | "rejected";

/**
 * A refusal before dispatch may have no consumption. Only an observed remote merge result
 * supplies resultCommit. It may differ from the approved PR head.
 */
export type ActionResult = {
    actionId:       string;
    consumptionId?: string;
    evidenceRef?:   string;
    reason?:        string;
    resultCommit?:  string;
    state:          ActionResultState;
}

export type ActionResultState = "confirmed" | "notApplied" | "unknown";

export type ReadApprovalParams = {
    actionId?:   string;
    approvalId?: string;
    itemId?:     string;
}

export type ApproveParams = {
    actionId:      string;
    approvalId:    string;
    bindingDigest: string;
    proof:         SignedProof;
}

export type RejectParams = {
    actionId:      string;
    approvalId:    string;
    bindingDigest: string;
    proof:         SignedProof;
    reason:        string;
}

export type ApprovalRequestInput = RequestApprovalParams | RoundReportParams;

export type ApprovalRequestResult = Approval | RegisteredReport;
