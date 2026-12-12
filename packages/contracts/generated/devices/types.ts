// Generated from packages/contracts/schema/devices.json by scripts/gen-contracts.mjs. Do not edit.

type ID = string;

/**
 * Shown to people only. It never identifies the device.
 */
type DeviceName = string;

type Digest = string;

type Sequence = number;

type PositiveSequence = number;

type LocalProofBinding = unknown;

export type DeviceNameParams = {
}

export type RenameDeviceParams = {
    name: string;
}

/**
 * source is system until the owner renames the instance: the name then comes from the
 * computer name. revisions lists each rename, oldest first.
 */
export type DeviceNameStatus = {
    name:      string;
    revisions: Revision[];
    source:    Source;
    version:   number;
}

export type Revision = {
    name:        string;
    renamedAtMs: number;
    version:     number;
}

export type Source = "system" | "owner";

/**
 * Reply to a local role letter by ID. Routing, sender, thread and cause arguments are
 * ignored.
 */
export type ReplyMessageParams = {
    body:             string;
    causeId?:         string;
    causeKind?:       MessageCauseKind;
    conversationId?:  string;
    mentions?:        RoleAddress[];
    messageId:        string;
    recipients?:      RoleAddress[];
    replyToMessageId: string;
    sender?:          MessageAuthor;
    threadId?:        string;
}

/**
 * Meaning of causeId: a replied-to message, a related assignment, the original source being
 * corrected, or an action referenced by approval mail.
 */
export type MessageCauseKind = "message" | "assignment" | "correction" | "action";

export type RoleAddress = {
    deviceId:   string;
    instanceId: string;
    roleId:     string;
    worldId:    string;
}

/**
 * The owner, role or system that sent the message. For a role, subjectId is its stable
 * roleId.
 */
export type MessageAuthor = {
    deviceId:   string;
    instanceId: string;
    kind:       SenderKind;
    subjectId:  string;
    worldId:    string;
}

export type SenderKind = "owner" | "role" | "system";

/**
 * Local direct mail. The engine selects a dialogue from the participating roles.
 */
export type DirectMessageParams = {
    ask?:            boolean;
    body:            string;
    causeId?:        string;
    causeKind?:      MessageCauseKind;
    conversationId?: string;
    groupId?:        string;
    mentions?:       RoleAddress[];
    messageId:       string;
    recipients:      RoleAddress[];
    relationId?:     string;
    scope?:          ScopeKind;
    scopeId?:        string;
    workspace?:      WorkspaceRef;
    worldId?:        string;
}

export type ScopeKind = "world" | "node";

export type WorkspaceRef = {
    ownerDeviceId: string;
    /**
     * POSIX path under the registered root. Use . for the root itself.
     */
    relativePath: string;
    rootId:       string;
}

/**
 * The original directed outbox identity, independent of the current connection and the
 * cancellation command ID.
 */
export type CancelPeerMailParams = {
    commandId:        string;
    source:           WorldAddress;
    sourceGeneration: number;
    target:           WorldAddress;
}

export type WorldAddress = {
    deviceId:   string;
    instanceId: string;
    worldId:    string;
}

export type CancelPeerMailResult = {
    status: PeerSendStatus;
}

export type PeerSendStatus = "queued" | "possiblySent" | "needsReconciliation" | "cancelled" | "confirmed";

/**
 * Address this local role directly and use the two roles’ conversation for the original and
 * return mail.
 */
export type DirectDispatchParams = {
    body:        string;
    causeId?:    string;
    groupId?:    string;
    messageId:   string;
    offeredTo:   RoleAddress;
    relationId?: string;
    scope?:      ScopeKind;
    scopeId?:    string;
    workspace:   WorkspaceRef;
    worldId?:    string;
}

/**
 * Check the presented TLS key against the registered peer, selected target and current
 * trust before opening either channel. Reconnect keeps the source generation; the new
 * connection generation invalidates old frames.
 */
export type PeerHello = {
    channel: Channel;
    /**
     * Versions of the remote operations this install actually handles. Absence advertises no
     * remote operation.
     */
    commandVersions?:     { [key: string]: number };
    connectionGeneration: number;
    protocolMajors:       [number, ...number[]];
    source:               PeerIdentity;
    sourceGeneration:     number;
    target:               PeerIdentity;
}

export type Channel = "control" | "chunks";

/**
 * Fingerprint of the authenticated pairing public key (SHA-256 hex). A world holds its
 * named world. An executor serves the explicitly granted world addresses.
 */
export type PeerIdentity = {
    address:        InstanceAddress;
    allowedWorlds?: WorldAddress[];
    fingerprint:    string;
    mode:           InstanceMode;
    worldId?:       string;
}

export type InstanceAddress = {
    deviceId:   string;
    instanceId: string;
}

export type InstanceMode = "world" | "executor";

/**
 * pairingId refers to the one-time code exchange. The code itself is not part of a durable
 * command or audit record.
 */
export type WorldPairParams = {
    pairingId: string;
    proof:     SignedProof;
    subject:   TrustSubject;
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
    controlId:   string;
    expiresAtMs: number;
    kind?:       PurpleKind;
    request:     ChallengeRequest;
    /**
     * Display names for role IDs referenced in a settings challenge, supplied by the issuing
     * world.
     */
    roleNames?: { [key: string]: string };
    world:      WorldAddress;
}

export type PurpleKind = "settings";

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
     * credential grant use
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

/**
 * Bind this peer and its observed connection generation in the signed operation digest.
 * Offline revocation references the retained registration generation.
 */
export type TrustSubject = {
    connectionGeneration: number;
    peer:                 PeerIdentity;
}

export type DevicePairParams = {
    pairingId: string;
    proof:     DeviceSignedProof;
    subject:   TrustSubject;
}

export type DeviceSignedProof = {
    challenge: DeviceOwnerChallenge;
    signature: string;
}

/**
 * Issued and consumed on this instance without a world database. Sign the complete UTF-8
 * canonical JSON including kind and device. The registered local control supplies the
 * verification key.
 */
export type DeviceOwnerChallenge = {
    challengeId: string;
    controlId:   string;
    device:      InstanceAddress;
    expiresAtMs: number;
    kind:        FluffyKind;
    request:     DeviceChallengeRequest;
}

export type FluffyKind = "device";

/**
 * Digest the complete local instance command, excluding proof, exactly as for a world
 * challenge. The operation binds the peer identity, trust version and pairing session.
 *
 * Lowercase SHA-256 of the UTF-8 JSON object {method, target, params, expectedVersion} with
 * proof omitted from params. Sort object keys recursively by UTF-16 code unit, preserve
 * array order, use JSON.stringify escaping with no whitespace. Control identity comes from
 * the connection.
 */
export type DeviceChallengeRequest = {
    operation:       OperationEnum;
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
     * credential grant use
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

export type OperationEnum = "devices.pair" | "devices.unpair";

export type WorldUnpairParams = {
    proof:   SignedProof;
    subject: TrustSubject;
}

export type DeviceUnpairParams = {
    proof:   DeviceSignedProof;
    subject: TrustSubject;
}

export type StatusParams = {
    peer?: InstanceAddress;
}

export type DeviceSnapshot = {
    devices:  DeviceObservation[];
    position: SnapshotPosition;
}

/**
 * Omitted capacity and login observations are unavailable. An unknown connectivity
 * observation includes its reason. name is the name the peer last reported for itself;
 * peers that do not report one have none.
 */
export type DeviceObservation = {
    activeSessions?:       number;
    availableMemoryBytes?: number;
    connectionGeneration?: number;
    logins?:               LoginObservation[];
    name?:                 string;
    observedAtMs?:         number;
    peer:                  PeerIdentity;
    queuedLaunchIds?:      string[];
    reason?:               string;
    reservedBytes?:        number;
    state:                 DeviceObservationState;
    trustVersion:          number;
}

export type LoginObservation = {
    accountRef?:  string;
    driverId:     string;
    observedAtMs: number;
    reason?:      string;
    state:        LoginObservationState;
}

export type LoginObservationState = "loggedIn" | "invalid" | "unknown";

export type DeviceObservationState = "online" | "offline" | "unknown";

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
    deviceId:   string;
    instanceId: string;
    roleId?:    string;
    worldId?:   string;
}

export type DeviceCapabilities = {
    address:           InstanceAddress;
    commandVersions?:  { [key: string]: number };
    nativeVmEmbedding: boolean;
    observedAtMs:      number;
    reason?:           string;
}

export type VirtualMachineLocation = {
    address: string;
}

export type PeerAssignmentLookup = {
    original: RemoteAssignmentRef;
}

/**
 * The origin mailbox identifies the issuing world, role and group conversation. Keep this
 * ownership version and its participants when the origin is offline.
 */
export type RemoteAssignmentRef = {
    assignee:         RoleAddress;
    assignmentId:     string;
    origin:           MailboxRef;
    ownershipVersion: number;
    participants:     [RoleAddress, ...RoleAddress[]];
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

/**
 * The receiver checks both authenticated addresses and generations before reading content.
 * paramsDigest is SHA-256 of the UTF-8 canonical JSON of content. A sender cannot
 * acknowledge its own delivery.
 */
export type PeerMailEnvelope = {
    connectionGeneration: number;
    content:              PeerMailContent;
    mail:                 PeerMailRecord;
    protocolMajor:        number;
}

/**
 * The committed letter contains the original author, membership version and addresses. Each
 * attachment is only a scoped immutable reference with its transfer manifest.
 */
export type PeerMailContent = {
    attachments: ChunkManifest[];
    delivery?:   Delivery;
    kind:        PeerMailContentKind;
    message:     Message;
    original?:   RemoteAssignmentRef;
}

/**
 * One upload identifies this exact scope, immutable asset, total byte length and ordered
 * partition. Each block and the entire version have independent SHA-256 digests. A
 * zero-byte asset has no blocks.
 */
export type ChunkManifest = {
    asset:      ScopedArtifactRef;
    byteLength: number;
    chunks:     ChunkRef[];
    uploadId:   string;
}

/**
 * Open this immutable version on its holding device under the current authorization for
 * scope.
 */
export type ScopedArtifactRef = {
    scope:   ExecutionScope;
    version: ArtifactVersionRef;
}

/**
 * A workspace is selected separately. World work omits scopeId; node work identifies the
 * world and node.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type ExecutionScope = {
    scope:    ScopeKind;
    scopeId?: string;
    worldId:  string;
}

/**
 * One immutable version. digest is SHA-256 of the artifact bytes.
 */
export type ArtifactVersionRef = {
    artifactId: string;
    digest:     string;
    holder:     InstanceAddress;
    version:    number;
}

export type ChunkRef = {
    digest: string;
    length: number;
    offset: number;
}

/**
 * sender identifies the addressed role. initiator is the authenticated author of the
 * delivery message in the dispatching role’s original mailbox. The delivery and the mail
 * carry the assignment as their cause. An optional claimVersion refers to the recorded
 * claim. Resolve the original record by the mailbox’s holding instance and deliveryId.
 */
export type Delivery = {
    artifacts:     ArtifactVersionRef[];
    assignmentId:  string;
    claimVersion?: number;
    commandId:     string;
    deliveryId:    string;
    initiator:     MessageAuthor;
    mail:          MailboxRef;
    reported?:     ReportedWork;
    sender:        AssignmentParticipant;
    stateVersion?: number;
}

/**
 * References supplied by the delivery author. Holder-verified artifact versions are
 * returned in artifacts.
 */
export type ReportedWork = {
    commit?:      string;
    pullRequest?: PullRequestRef;
    tests?:       TestResult[];
}

/**
 * Canonical remote repository identity and the PR number within it.
 */
export type PullRequestRef = {
    number:     number;
    repository: string;
}

export type TestResult = {
    command: string;
    result:  string;
}

/**
 * The target role and its current occupancy generation. Include the original round only
 * when the role itself invokes the operation in that round.
 */
export type AssignmentParticipant = {
    occupancyGeneration: number;
    role:                RoleAddress;
    round?:              RoundRef;
}

/**
 * Original RawDesk round attempt. The role address names the holding world. The execution
 * endpoint is bound independently.
 */
export type RoundRef = {
    attemptId:           string;
    occupancyGeneration: number;
    role:                RoleAddress;
    roundId:             string;
    sessionId:           string;
}

export type PeerMailContentKind = "message" | "dispatch" | "delivery";

/**
 * Sender comes from the authenticated connection. Recipients and membership version are
 * fixed on commit.
 *
 * Every scoped record carries an explicit world or node scope in this world.
 */
export type Message = {
    askStatus?:     AskStatus;
    attachments?:   MessageAttachment[];
    body:           string;
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    commandId:      string;
    commitSequence: number;
    conversationId: string;
    groupId?:       string;
    memberVersion:  number;
    mentions?:      RoleAddress[];
    messageId:      string;
    /**
     * An empty list records a message for the world owner with no per-role delivery.
     */
    recipients: RoleAddress[];
    /**
     * This letter’s original record once collected.
     */
    recordId?:         string;
    relationId?:       string;
    replyToMessageId?: string;
    round?:            RoundRef;
    scope:             ScopeKind;
    scopeId?:          string;
    sender:            MessageAuthor;
    threadId?:         string;
    workspace?:        WorkspaceRef;
    worldId:           string;
}

export type AskStatus = "pending" | "answered" | "closed";

/**
 * A file the owner attached to a message. Read it with artifacts.read under the message's
 * visibility; byteLength and asset.version.digest cover the whole file.
 */
export type MessageAttachment = {
    asset:      AttachmentAsset;
    byteLength: number;
    mediaType:  string;
    name:       string;
}

/**
 * The same shape as work.json ScopedArtifactRef: one immutable version on its holder,
 * opened under the current authorization for scope.
 */
export type AttachmentAsset = {
    scope:   ExecutionScope;
    version: AttachmentVersion;
}

/**
 * The same shape as work.json ArtifactVersionRef. digest is SHA-256 of the whole file.
 */
export type AttachmentVersion = {
    artifactId: string;
    digest:     string;
    holder:     InstanceAddress;
    version:    number;
}

/**
 * Stable occurrence, reused across connections. A sequence starts at 1 for each directed
 * source generation and target. Sender and receiver commits belong to separate databases.
 * Absence of the target commit means unconfirmed.
 */
export type PeerMailRecord = {
    commandId:             string;
    paramsDigest:          string;
    source:                WorldAddress;
    sourceCommitSequence:  number;
    sourceGeneration:      number;
    sourceSequence:        number;
    target:                WorldAddress;
    targetCommitSequence?: number;
}

/**
 * Returned after the receiver commits. mail keeps the original forward addresses and
 * includes the receiver's own commit. confirmedThrough and gaps report the routed receipt
 * stream, not role consumption; confirmedThrough is contiguous and cannot cross a gap.
 * inFlight may carry role and attachment progress. processed carries the receiver world's
 * whole-letter completion position, not earlier than the target commit, without role
 * receipts; attachments are reported by their original asset references.
 */
export type PeerMailAcknowledgement = {
    attachments?:         PeerAttachmentEvidence[];
    completedPosition?:   FactPosition;
    confirmedThrough:     number;
    connectionGeneration: number;
    gaps:                 PeerSequenceGap[];
    mail:                 PeerMailAcknowledgementMail;
    protocolMajor:        number;
    roles?:               RecipientReceipt[];
    state:                ConversationMailState;
}

export type PeerAttachmentEvidence = {
    asset:         ScopedArtifactRef;
    progress?:     ProgressClass;
    readyReceipt?: ReceiptRef;
    state:         AttachmentState;
}

/**
 * Offsets and digests refer to the bound manifest. Only verified durable chunks count.
 * ready requires a verified, readable version on the receiver.
 */
export type ProgressClass = {
    asset:       ScopedArtifactRef;
    missing:     ChunkRef[];
    readableAs?: ScopedArtifactRef;
    ready:       boolean;
    received:    ChunkRef[];
    uploadId:    string;
}

/**
 * The original command receipt on this world writer.
 */
export type ReceiptRef = {
    commandId:      string;
    commitSequence: number;
}

export type AttachmentState = "pending" | "ready";

export type FactPosition = {
    commitSequence: number;
    ordinal:        number;
}

/**
 * Inclusive missing source sequence interval above the contiguous acknowledgement.
 */
export type PeerSequenceGap = {
    first: number;
    last:  number;
}

/**
 * Stable occurrence, reused across connections. A sequence starts at 1 for each directed
 * source generation and target. Sender and receiver commits belong to separate databases.
 * Absence of the target commit means unconfirmed.
 */
export type PeerMailAcknowledgementMail = {
    commandId:            string;
    paramsDigest:         string;
    source:               WorldAddress;
    sourceCommitSequence: number;
    sourceGeneration:     number;
    sourceSequence:       number;
    target:               WorldAddress;
    targetCommitSequence: number;
}

export type RecipientReceipt = {
    commitSequence: number;
    memberVersion:  number;
    messageId:      string;
    readMode?:      ReadMode;
    readRound?:     RoundRef;
    recipient:      RoleAddress;
    status:         Status;
}

export type ReadMode = "start" | "insert";

export type Status = "pending" | "received" | "consumed";

export type ConversationMailState = "inFlight" | "processed";

/**
 * Pieces go in order from offset 0, at most 256 KiB each. A piece already received is
 * accepted again unchanged. The last piece checks the whole-file digest and, for png, jpeg,
 * gif and webp, that the bytes really are that image.
 */
export type UploadAttachmentParams = {
    byteLength:  number;
    bytesBase64: string;
    digest:      string;
    mediaType:   string;
    name:        string;
    offset:      number;
    uploadId:    string;
}

/**
 * received counts the bytes kept so far. attachment is present once the whole file is
 * verified and stored; its asset is world-scoped until a message binds it.
 */
export type UploadAttachmentResult = {
    attachment?: MessageAttachment;
    received:    number;
    uploadId:    string;
}

/**
 * One binary payload of exactly chunk.length bytes follows this header on the authenticated
 * block channel.
 */
export type ChunkWriteHeader = {
    chunk:    ChunkRef;
    transfer: ChunkTransferRef;
}

/**
 * Reopen on an authenticated block channel with the same scope, holder, immutable version,
 * upload ID and whole-file length. The asset version contains the whole-file digest.
 */
export type ChunkTransferRef = {
    asset:      ScopedArtifactRef;
    byteLength: number;
    uploadId:   string;
}

export type DeviceChanged = {
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    commandId:      string;
    commitSequence: number;
    data:           DataClass;
    eventId:        string;
    /**
     * Shape version of data for this kind. Absent on rows written before versions and read as 1.
     */
    eventVersion?: number;
    kind:          DeviceChangedKind;
    ordinal?:      number;
    recordId?:     string;
    target:        TargetAddress;
    times?:        EventTimes;
}

/**
 * Omitted capacity and login observations are unavailable. An unknown connectivity
 * observation includes its reason. name is the name the peer last reported for itself;
 * peers that do not report one have none.
 */
export type DataClass = {
    activeSessions?:       number;
    availableMemoryBytes?: number;
    connectionGeneration?: number;
    logins?:               LoginObservation[];
    name?:                 string;
    observedAtMs?:         number;
    peer:                  PeerIdentity;
    queuedLaunchIds?:      string[];
    reason?:               string;
    reservedBytes?:        number;
    state:                 DeviceObservationState;
    trustVersion:          number;
}

export type DeviceChangedKind = "devices.changed";

/**
 * The three times an observed fact has. A time nobody measured is unknown and is never
 * filled from another clock.
 */
export type EventTimes = {
    committedAtMs:    KnownTime;
    hostReceivedAtMs: KnownTime;
    vendorAtMs:       KnownTime;
}

export type KnownTime = KnownTimeEnum | number;

export type KnownTimeEnum = "unknown";

export type DeliveryChanged = {
    causeId?:       string;
    causeKind?:     MessageCauseKind;
    commandId:      string;
    commitSequence: number;
    data:           PeerDeliveryEvidence;
    eventId:        string;
    /**
     * Shape version of data for this kind. Absent on rows written before versions and read as 1.
     */
    eventVersion?: number;
    kind:          DeliveryChangedKind;
    ordinal?:      number;
    recordId?:     string;
    target:        TargetAddress;
    times?:        EventTimes;
}

/**
 * The sender commit, target commit, contiguous acknowledgement, attachment availability and
 * role consumption are independent facts. An omitted report has not been observed. A
 * processed letter carries the receiver world's completion position and no role receipts.
 */
export type PeerDeliveryEvidence = {
    attachments?:       PeerAttachmentEvidence[];
    completedPosition?: FactPosition;
    confirmedThrough?:  number;
    gaps?:              GapElement[];
    mail:               DataMail;
    roles?:             RecipientReceipt[];
    sendStatus?:        PeerSendStatus;
    state:              ConversationMailState;
    waitingForPeer?:    boolean;
    waitingReason?:     PeerWaitingReason;
}

/**
 * Inclusive missing source sequence interval above the contiguous acknowledgement.
 */
export type GapElement = {
    first: number;
    last:  number;
}

/**
 * Stable occurrence, reused across connections. A sequence starts at 1 for each directed
 * source generation and target. Sender and receiver commits belong to separate databases.
 * Absence of the target commit means unconfirmed.
 */
export type DataMail = {
    commandId:             string;
    paramsDigest:          string;
    source:                WorldAddress;
    sourceCommitSequence:  number;
    sourceGeneration:      number;
    sourceSequence:        number;
    target:                WorldAddress;
    targetCommitSequence?: number;
}

/**
 * Latest evidence explaining the wait. A missing current connection observation does not
 * prove the peer offline.
 */
export type PeerWaitingReason = "peerOffline" | "trustRevoked" | "protocolUnsupported" | "connectionNotObserved" | "receiptPending";

export type DeliveryChangedKind = "devices.deliveryChanged";

/**
 * The destination returns its own verified workspace revision only after receiving the
 * selected content. Progress retains the original upload IDs and missing ranges.
 */
export type WorkspaceTransferReceipt = {
    chunks:      ChunkProgress[];
    commandId:   string;
    destination: WorkspaceLocation;
    reason?:     string;
    received?:   WorkspaceRevision;
    source:      WorkspaceRevision;
    state:       WorkspaceTransferReceiptState;
}

/**
 * Offsets and digests refer to the bound manifest. Only verified durable chunks count.
 * ready requires a verified, readable version on the receiver.
 */
export type ChunkProgress = {
    asset:       ScopedArtifactRef;
    missing:     ChunkRef[];
    readableAs?: ScopedArtifactRef;
    ready:       boolean;
    received:    ChunkRef[];
    uploadId:    string;
}

/**
 * A path under a registered root on exactly this holding instance. The holder resolves and
 * authorizes the actual object.
 */
export type WorkspaceLocation = {
    holder:       InstanceAddress;
    relativePath: string;
    rootId:       string;
}

/**
 * The holder pins the location and directory identity, records the exact verified commit
 * for a Git checkout, and assigns a holder-local, monotonically increasing version of at
 * least 1. The holder persists issued revisions and their pinned identities across
 * restarts. A revision records what the holder pinned at issuance. The directory contents
 * can change afterward.
 */
export type WorkspaceRevision = {
    commit?:  string;
    location: WorkspaceLocation;
    version:  number;
}

export type WorkspaceTransferReceiptState = "transferring" | "received" | "unknown";

export type ListPortsParams = {
}

/**
 * An empty list is an observation on the named connection. A device that could not be
 * observed returns a command error.
 */
export type ListenerSnapshot = {
    holder:       InstanceAddress;
    listeners:    ListenerEndpoint[];
    observedAtMs: number;
    position:     SnapshotPosition;
}

/**
 * The literal listening address and port are interpreted on the observed instance.
 */
export type ListenerEndpoint = {
    address: string;
    port:    number;
}

/**
 * A tunnel is live for this client, target and connection only. Closing the session,
 * revoking trust or losing the connection ends the tunnel.
 */
export type PortPreviewReceipt = {
    binding:   OpenPortPreviewParams;
    error?:    CommandError;
    holder:    InstanceAddress;
    state:     PortPreviewReceiptState;
    tunnelId?: string;
}

/**
 * Bind this client session to the observed target connection. The target resolves HTTP,
 * WebSocket and redirect traffic within the tunnel.
 */
export type OpenPortPreviewParams = {
    clientSessionId:      string;
    connectionGeneration: number;
    listener:             ListenerEndpoint;
}

export type CommandError = {
    code:          ErrorCode;
    correlationId: string;
    location:      string;
    retry:         Retry;
}

/**
 * Error codes returned in FailedReceipt. 【待产品定】CONSTRAINT_REJECTED：所属组织的约束插件拒绝了当前操作，携带插件 ID
 * 与原因；CONSTRAINT_UNAVAILABLE：所属组织的约束插件不可用或检查出错，操作未执行。
 */
export type ErrorCode = "HOST_OFFLINE" | "ACCOUNT_LOGIN_REQUIRED" | "PROTOCOL_UNSUPPORTED" | "WRITE_CONFLICT" | "EFFECT_UNKNOWN" | "INSTANCE_MISMATCH" | "INVALID_ARGUMENT" | "ACCESS_DENIED" | "EXTERNAL_UNAVAILABLE" | "NOT_FOUND" | "PEER_IDENTITY_MISMATCH" | "CONSTRAINT_REJECTED" | "CONSTRAINT_UNAVAILABLE" | "CONFIG_CORRUPT";

export type Retry = "sameCommand" | "reconcileFirst" | "loginAgain" | "correctInput" | "none";

export type PortPreviewReceiptState = "open" | "closed" | "failed";

export type DeviceQueryTarget = import("../base/types.js").WorldAddress | import("../base/types.js").InstanceAddress;

export type PairParams = WorldPairParams | DevicePairParams;

export type UnpairParams = WorldUnpairParams | DeviceUnpairParams;

export type SendMailParams = import("../collaboration/types.js").PeerSendParams | import("../collaboration/types.js").GroupPostParams | import("../collaboration/types.js").BlindReplyParams | import("../collaboration/types.js").RevealParams | import("../base/types.js").SendMessageParams | DirectMessageParams | ReplyMessageParams;

export type SendMailResult = PeerMailRecord | import("../collaboration/types.js").BlindReplyReceipt | import("../collaboration/types.js").RevealReceipt | import("../base/types.js").SentMessage;

export type MailDeliveryLookup = import("../intervention/types.js").PeerDeliveryLookup | import("../intervention/types.js").DeliveryLookup;

export type DispatchAssignmentParams = import("../work/types.js").PeerDispatchParams | import("../work/types.js").DispatchParams | DirectDispatchParams;

export type DeliverAssignmentParams = import("../work/types.js").PeerDeliverParams | import("../collaboration/types.js").VersionedDeliveryParams | import("../work/types.js").DeliverParams;

export type DeliverAssignmentResult = PeerMailRecord | import("../work/types.js").Delivery;

export type AssignmentReadTarget = import("../base/types.js").RoleAddress | import("../base/types.js").WorldAddress;

export type ReadAssignmentParams = PeerAssignmentLookup | import("../work/types.js").AssignmentKey;

export type RegisterAssetParams = import("../work/types.js").RegisterExecutionFileParams | import("../work/types.js").RegisterReceivedArtifactParams | import("../work/types.js").RegisterArtifactParams;

export type RegisterAssetResult = import("../work/types.js").ScopedArtifactRef | import("../work/types.js").ArtifactVersion;

export type ReadAssetParams = import("../work/types.js").ReadPeerArtifactParams | import("../work/types.js").ReadArtifactParams;

export type ReadAssetResult = import("../work/types.js").PeerArtifactChunk | import("../work/types.js").ArtifactChunk;

export type SpawnPlacementParams = import("../harness/types.js").PlacedSpawnWorkerParams | import("../work/types.js").SpawnWorkerParams;

export type StartPlacementParams = import("../harness/types.js").PlacedStartOccupancyParams | import("../harness/types.js").StartOccupancyParams;

export type ReplacePlacementParams = import("../harness/types.js").PlacedReplaceOccupancyParams | import("../harness/types.js").ReplaceOccupancyParams;

export type CompareWorkspaceParams = import("../work/types.js").FileComparison | import("../work/types.js").CommitComparison;
