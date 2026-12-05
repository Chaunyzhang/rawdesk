// Generated from packages/contracts/schema/update.json by scripts/gen-contracts.mjs. Do not edit.

type ID = string;

type Digest = string;

type GitOID = string;

type Sequence = number;

type Generation = number;

/**
 * Only a confirmed merge of the running build's sourceRepository may register an update.
 * The target retains that canonical repository identity and the approved PR conditions.
 */
export type UpdateTicket = {
    bindingDigest: string;
    company:       CompanyAddress;
    consumption:   ApprovalConsumption;
    mergeReceipt:  ConfirmedMergeReceipt;
    target:        MergeTarget;
    updateId:      string;
}

export type CompanyAddress = {
    companyId:  string;
    deviceId:   string;
    instanceId: string;
}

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
 * The remote result of this consumed PR merge. resultCommit is the checkout commit.
 *
 * A refusal before dispatch may have no consumption. Only an observed remote merge result
 * supplies resultCommit. It may differ from the approved PR head.
 */
export type ConfirmedMergeReceipt = {
    actionId:      string;
    consumptionId: string;
    evidenceRef:   string;
    reason?:       string;
    resultCommit:  string;
    state:         State;
}

export type State = "confirmed";

/**
 * headSha is exact. If baseSha is present, execution requires atomic enforcement of both
 * commits and branch protection.
 */
export type MergeTarget = {
    baseSha?:     string;
    headSha:      string;
    kind:         TargetKind;
    pullRequest:  PullRequestRef;
    strategy:     Strategy;
    targetBranch: string;
}

export type TargetKind = "pullRequestMerge";

/**
 * Canonical remote repository identity and the PR number within it.
 */
export type PullRequestRef = {
    number:     number;
    repository: string;
}

export type Strategy = "merge" | "squash" | "rebase";

export type SignedBaseline = {
    manifest: BaselineManifest;
    proof:    ManifestSignature;
}

/**
 * The updater resolves the consumed ticket by updateId. At the instance root the baseline
 * directory is baselines/<lowercase hex SHA-256 of the UTF-8 updateId>/. Its company.sqlite
 * supplies commitSequence S and databaseDigest. Each references[].ref resolves relative to
 * that same directory.
 */
export type BaselineManifest = {
    commitSequence: number;
    databaseDigest: string;
    references:     BaselineReference[];
    updateId:       string;
}

/**
 * ref is the pinned file's POSIX path relative to this update's baseline directory, under
 * files/. Read the file at that path and verify digest against its bytes. Each component is
 * a name, including the source file/version identity as needed.
 */
export type BaselineReference = {
    digest: string;
    kind:   BaselineReferenceKind;
    ref:    string;
}

export type BaselineReferenceKind = "asset" | "segment" | "configuration";

/**
 * Both baseline and build manifests use ECDSA P-256 with SHA-256 over the canonical UTF-8
 * manifest JSON specified by owner.ChallengeRequest. Sign the message bytes using
 * ecdsaSignatureMessageX962SHA256. manifestDigest is lowercase hex SHA-256 of those bytes.
 * signature is the X9.62 DER SEQUENCE of INTEGER r and s, encoded with standard padded RFC
 * 4648 base64 and no whitespace. Read build-public-key.x963 at the instance root. Its 65
 * raw bytes are the ANSI X9.63 uncompressed P-256 public point: 0x04 followed by X and Y,
 * each 32 bytes big-endian. Match publicKeyRef to 'sha256:' plus lowercase hex SHA-256 of
 * those 65 bytes before verifying.
 */
export type ManifestSignature = {
    manifestDigest: string;
    publicKeyRef:   string;
    signature:      string;
}

/**
 * The installed Stage-2 Mac verifier understands the original digest only. An installer
 * that verifies the named formats reads SignedPlatformBuild.
 */
export type SignedBuild = {
    manifest: BuildManifest;
    proof:    ManifestSignature;
}

/**
 * Every build, including the initial install, names its canonical sourceRepository using
 * the identity in work.PullRequestRef.repository. For a self-update this equals the
 * ticket's target.pullRequest.repository and sourceCommit equals mergeReceipt.resultCommit.
 * sourceTree is that commit's Git tree OID. Packaging reads the ordered database read/write
 * compatibility version from the candidate source's engineVersion export in
 * @rawdesk/command-runtime/update-ports. The initial install omits update.
 */
export type BuildManifest = {
    arch:                  Arch;
    artifactDigestFormat?: ArtifactDigestFormat;
    build:                 BuildRef;
    engineVersion:         number;
    /**
     * Signed set of portable payload paths with executable bit 1. All other entries contribute
     * 0. Use the same set at packing and verification.
     */
    executablePaths?: string[];
    platform:         Platform;
    sourceCommit:     string;
    sourceRepository: string;
    sourceTree:       string;
    update?:          BuildUpdate;
}

export type Arch = "arm64" | "x64";

/**
 * Omission selects the original Darwin byte stream. portable-v2 uses NFC UTF-8 relative
 * paths with / separators, sorted by normalized UTF-8 bytes. Reject normalized-name
 * collisions. Exclude only root build-manifest.json. For each entry hash the 8-byte
 * big-endian length of the compact UTF-8 JSON header [path,kind,executableBit,length], the
 * header, then exactly length bytes. A directory contributes zero bytes, a file its
 * contents, a link its target bytes. Encode the signed executablePaths membership as 0 or 1.
 */
export type ArtifactDigestFormat = "darwin-v1" | "portable-v2";

/**
 * Installed under macOSLayout.versionDirectory(buildId, artifactDigest). artifactDigest is
 * SHA-256 of the platform artifact bytes before attaching build-manifest.json.
 * runtimeBuildId(build) returns the directory basename reported by base.RuntimeStatus.
 */
export type BuildRef = {
    artifactDigest: string;
    buildId:        string;
}

export type Platform = "darwin" | "win32" | "linux";

export type BuildUpdate = {
    firstBaselineDigest: string;
    updateId:            string;
}

/**
 * Same signed envelope and canonical manifest bytes as SignedBuild. Verify against the
 * locally anchored Mac build key, the installation target and the declared digest format
 * before publication.
 */
export type SignedPlatformBuild = {
    manifest: BuildManifest;
    proof:    ManifestSignature;
}

/**
 * schemaVersion is PRAGMA user_version. minimumEngineVersion is
 * company_state.minimum_engine_version. Additive migrations leave the minimum in place.
 */
export type DatabaseCompatibility = {
    minimumEngineVersion: number;
    schemaVersion:        number;
}

/**
 * Issued after stopping new claims. commitSequence and proxy watermarks are the handoff
 * cut, independent of the earlier backup S.
 */
export type HandoffTicket = {
    commitSequence:     number;
    expiresAtMs:        number;
    nextBuild:          BuildRef;
    nextEngineLaunchId: string;
    previousWriter:     WriterIdentity;
    proxyWatermarks:    ProxyWatermark[];
    ticketId:           string;
    updateId:           string;
}

/**
 * Engine endpoint and epoch of the single writer of the named company database.
 */
export type WriterIdentity = {
    build:          BuildRef;
    company:        CompanyAddress;
    engineLaunchId: string;
    writerEpoch:    number;
}

export type ProxyWatermark = {
    positions: StreamPosition[];
    tree:      TreeRef;
}

/**
 * Only a durable contiguous prefix may be acknowledged. The enclosing frame fixes the tree
 * and connection generations.
 */
export type StreamPosition = {
    consumer:          Consumer;
    contiguousThrough: number;
    gaps:              SequenceGap[];
    stream:            Stream;
}

export type Consumer = "engine" | "driverHost" | "archive";

/**
 * Inclusive missing sequence interval beyond the durable contiguous position.
 */
export type SequenceGap = {
    first: number;
    last:  number;
}

export type Stream = "rawOutput" | "mcpRequest";

export type TreeRef = {
    launchId:       string;
    treeGeneration: number;
    treeId:         string;
}

/**
 * Company writer's durable receipt for taking the lock under a new epoch. Existing requests
 * can complete before activation.
 */
export type WriterAcquired = {
    ticketId: string;
    updateId: string;
    writer:   WriterIdentity;
}

/**
 * Read the current writer and the latest committed activation for the requested update in
 * one company snapshot.
 */
export type ExecutionState = {
    activation?: Activation;
    updateId:    string;
    writer:      WriterIdentity;
}

/**
 * Committed in the current company database after matching the supervisor selection.
 * Rollback creates another epoch for the same update.
 */
export type Activation = {
    commitSequence: number;
    updateId:       string;
    writer:         WriterIdentity;
}

export type UpdateLookup = {
    updateId?: string;
}

export type WatchStatusParams = {
    desktopBuild?: string;
    updateId?:     string;
}

/**
 * Actual engine report, supervisor selection and current-database activation are
 * independently sourced. Compare running.buildId with runtimeBuildId(candidate) or
 * runtimeBuildId(selection.writer.build). The supervisor can answer while the engine is
 * offline.
 */
export type UpdateStatus = {
    activation?:  Activation;
    candidate?:   BuildRef;
    instance:     InstanceAddress;
    observation?: UpdateObservation;
    reason?:      string;
    running?:     RuntimeStatus;
    selection?:   VersionSelection;
    stage:        Stage;
    updateId?:    string;
    writer?:      WriterIdentity;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

export type UpdateObservation = {
    crashRef?:    string;
    observedAtMs: number;
    outcome:      Outcome;
    reason?:      string;
    updateId:     string;
    writer:       WriterIdentity;
}

export type Outcome = "observing" | "healthy" | "failed" | "rolledBack";

export type RuntimeStatus = {
    buildId:        string;
    companies:      CompanyRuntimeStatus[];
    engineLaunchId: string;
    instance:       InstanceAddress;
}

export type CompanyRuntimeStatus = {
    commitSequence: number;
    company:        CompanyAddress;
}

/**
 * Supervisor-owned durable selection. current points to the selected writer's version
 * directory for both RawDesk.app and bin/RawDeskUpdater.
 */
export type VersionSelection = {
    previousHealthyBuild: BuildRef;
    updateId:             string;
    writer:               WriterIdentity;
}

export type Stage = "idle" | "building" | "staged" | "prepared" | "handedOff" | "selected" | "activated" | "observing" | "healthy" | "failed" | "rolledBack";
