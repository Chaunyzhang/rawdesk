/// Generated from packages/contracts/schema/update.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};

pub type Id = String;
pub type Digest = String;
pub type GitOid = String;
pub type Sequence = i64;
pub type Generation = i64;

/// Only a confirmed merge of the running build's sourceRepository may register an update.
/// The target retains that canonical repository identity and the approved PR conditions.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateTicket {
    pub binding_digest: String,

    pub company: CompanyAddress,

    pub consumption: ApprovalConsumption,

    pub merge_receipt: ConfirmedMergeReceipt,

    pub target: MergeTarget,

    pub update_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanyAddress {
    pub company_id: String,

    pub device_id: String,

    pub instance_id: String,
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

/// The remote result of this consumed PR merge. resultCommit is the checkout commit.
///
/// A refusal before dispatch may have no consumption. Only an observed remote merge result
/// supplies resultCommit. It may differ from the approved PR head.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmedMergeReceipt {
    pub action_id: String,

    pub consumption_id: String,

    pub evidence_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub result_commit: String,

    pub state: State,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Confirmed,
}

/// headSha is exact. If baseSha is present, execution requires atomic enforcement of both
/// commits and branch protection.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeTarget {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_sha: Option<String>,

    pub head_sha: String,

    pub kind: TargetKind,

    pub pull_request: PullRequestRef,

    pub strategy: Strategy,

    pub target_branch: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TargetKind {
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

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedBaseline {
    pub manifest: BaselineManifest,

    pub proof: ManifestSignature,
}

/// The updater resolves the consumed ticket by updateId. At the instance root the baseline
/// directory is baselines/<lowercase hex SHA-256 of the UTF-8 updateId>/. Its company.sqlite
/// supplies commitSequence S and databaseDigest. Each references[].ref resolves relative to
/// that same directory.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BaselineManifest {
    pub commit_sequence: i64,

    pub database_digest: String,

    pub references: Vec<BaselineReference>,

    pub update_id: String,
}

/// ref is the pinned file's POSIX path relative to this update's baseline directory, under
/// files/. Read the file at that path and verify digest against its bytes. Each component is
/// a name, including the source file/version identity as needed.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BaselineReference {
    pub digest: String,

    pub kind: BaselineReferenceKind,

    #[serde(rename = "ref")]
    pub baseline_reference_ref: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BaselineReferenceKind {
    Asset,

    Configuration,

    Segment,
}

/// Both baseline and build manifests use ECDSA P-256 with SHA-256 over the canonical UTF-8
/// manifest JSON specified by owner.ChallengeRequest. Sign the message bytes using
/// ecdsaSignatureMessageX962SHA256. manifestDigest is lowercase hex SHA-256 of those bytes.
/// signature is the X9.62 DER SEQUENCE of INTEGER r and s, encoded with standard padded RFC
/// 4648 base64 and no whitespace. Read build-public-key.x963 at the instance root. Its 65
/// raw bytes are the ANSI X9.63 uncompressed P-256 public point: 0x04 followed by X and Y,
/// each 32 bytes big-endian. Match publicKeyRef to 'sha256:' plus lowercase hex SHA-256 of
/// those 65 bytes before verifying.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManifestSignature {
    pub manifest_digest: String,

    pub public_key_ref: String,

    pub signature: String,
}

/// The installed Stage-2 Mac verifier understands the original digest only. An installer
/// that verifies the named formats reads SignedPlatformBuild.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedBuild {
    pub manifest: BuildManifest,

    pub proof: ManifestSignature,
}

/// Every build, including the initial install, names its canonical sourceRepository using
/// the identity in work.PullRequestRef.repository. For a self-update this equals the
/// ticket's target.pullRequest.repository and sourceCommit equals mergeReceipt.resultCommit.
/// sourceTree is that commit's Git tree OID. Packaging reads the ordered database read/write
/// compatibility version from the candidate source's engineVersion export in
/// @rawdesk/command-runtime/update-ports. The initial install omits update.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildManifest {
    pub arch: Arch,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub artifact_digest_format: Option<ArtifactDigestFormat>,

    pub build: BuildRef,

    pub engine_version: i64,

    /// Signed set of portable payload paths with executable bit 1. All other entries contribute
    /// 0. Use the same set at packing and verification.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub executable_paths: Option<Vec<String>>,

    pub platform: Platform,

    pub source_commit: String,

    pub source_repository: String,

    pub source_tree: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub update: Option<BuildUpdate>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Arch {
    Arm64,

    X64,
}

/// Omission selects the original Darwin byte stream. portable-v2 uses NFC UTF-8 relative
/// paths with / separators, sorted by normalized UTF-8 bytes. Reject normalized-name
/// collisions. Exclude only root build-manifest.json. For each entry hash the 8-byte
/// big-endian length of the compact UTF-8 JSON header [path,kind,executableBit,length], the
/// header, then exactly length bytes. A directory contributes zero bytes, a file its
/// contents, a link its target bytes. Encode the signed executablePaths membership as 0 or 1.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ArtifactDigestFormat {
    #[serde(rename = "darwin-v1")]
    DarwinV1,

    #[serde(rename = "portable-v2")]
    PortableV2,
}

/// Installed under macOSLayout.versionDirectory(buildId, artifactDigest). artifactDigest is
/// SHA-256 of the platform artifact bytes before attaching build-manifest.json.
/// runtimeBuildId(build) returns the directory basename reported by base.RuntimeStatus.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildRef {
    pub artifact_digest: String,

    pub build_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Platform {
    Darwin,

    Linux,

    Win32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BuildUpdate {
    pub first_baseline_digest: String,

    pub update_id: String,
}

/// Same signed envelope and canonical manifest bytes as SignedBuild. Verify against the
/// locally anchored Mac build key, the installation target and the declared digest format
/// before publication.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignedPlatformBuild {
    pub manifest: BuildManifest,

    pub proof: ManifestSignature,
}

/// schemaVersion is PRAGMA user_version. minimumEngineVersion is
/// company_state.minimum_engine_version. Additive migrations leave the minimum in place.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DatabaseCompatibility {
    pub minimum_engine_version: i64,

    pub schema_version: i64,
}

/// Issued after stopping new claims. commitSequence and proxy watermarks are the handoff
/// cut, independent of the earlier backup S.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HandoffTicket {
    pub commit_sequence: i64,

    pub expires_at_ms: i64,

    pub next_build: BuildRef,

    pub next_engine_launch_id: String,

    pub previous_writer: WriterIdentity,

    pub proxy_watermarks: Vec<ProxyWatermark>,

    pub ticket_id: String,

    pub update_id: String,
}

/// Engine endpoint and epoch of the single writer of the named company database.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriterIdentity {
    pub build: BuildRef,

    pub company: CompanyAddress,

    pub engine_launch_id: String,

    pub writer_epoch: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ProxyWatermark {
    pub positions: Vec<StreamPosition>,

    pub tree: TreeRef,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRef {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

/// Company writer's durable receipt for taking the lock under a new epoch. Existing requests
/// can complete before activation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WriterAcquired {
    pub ticket_id: String,

    pub update_id: String,

    pub writer: WriterIdentity,
}

/// Read the current writer and the latest committed activation for the requested update in
/// one company snapshot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activation: Option<Activation>,

    pub update_id: String,

    pub writer: WriterIdentity,
}

/// Committed in the current company database after matching the supervisor selection.
/// Rollback creates another epoch for the same update.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activation {
    pub commit_sequence: i64,

    pub update_id: String,

    pub writer: WriterIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLookup {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchStatusParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub desktop_build: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_id: Option<String>,
}

/// Actual engine report, supervisor selection and current-database activation are
/// independently sourced. Compare running.buildId with runtimeBuildId(candidate) or
/// runtimeBuildId(selection.writer.build). The supervisor can answer while the engine is
/// offline.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub activation: Option<Activation>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub candidate: Option<BuildRef>,

    pub instance: InstanceAddress,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub observation: Option<UpdateObservation>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<RuntimeStatus>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<VersionSelection>,

    pub stage: Stage,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub update_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub writer: Option<WriterIdentity>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateObservation {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crash_ref: Option<String>,

    pub observed_at_ms: i64,

    pub outcome: Outcome,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    pub update_id: String,

    pub writer: WriterIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    Failed,

    Healthy,

    Observing,

    #[serde(rename = "rolledBack")]
    RolledBack,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStatus {
    pub build_id: String,

    pub companies: Vec<CompanyRuntimeStatus>,

    pub engine_launch_id: String,

    pub instance: InstanceAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanyRuntimeStatus {
    pub commit_sequence: i64,

    pub company: CompanyAddress,
}

/// Supervisor-owned durable selection. current points to the selected writer's version
/// directory for both RawDesk.app and bin/RawDeskUpdater.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VersionSelection {
    pub previous_healthy_build: BuildRef,

    pub update_id: String,

    pub writer: WriterIdentity,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Stage {
    Activated,

    Building,

    Failed,

    #[serde(rename = "handedOff")]
    HandedOff,

    Healthy,

    Idle,

    Observing,

    Prepared,

    #[serde(rename = "rolledBack")]
    RolledBack,

    Selected,

    Staged,
}
