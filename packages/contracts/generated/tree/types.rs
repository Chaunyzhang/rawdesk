/// Generated from packages/contracts/schema/tree.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeChallenge {
    pub challenge: String,

    pub header: FrameHeader,

    pub kind: TreeChallengeKind,

    pub tree: TreeRef,
}

/// Every frame is bound to both authenticated endpoints and the engine launch registered by
/// the supervisor. A reply reverses the endpoints and echoes the request ID. A new handshake
/// changes the link, never the vendor request.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameHeader {
    pub connection_generation: i64,

    pub engine_launch_id: String,

    pub protocol_major: i64,

    pub receiver: InstanceAddress,

    pub request_id: String,

    pub sender: InstanceAddress,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeChallengeKind {
    #[serde(rename = "tree.challenge")]
    TreeChallenge,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeRef {
    pub launch_id: String,

    pub tree_generation: i64,

    pub tree_id: String,
}

/// The sender is the verifying execution device. agent is absent before the CLI starts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeIdentityReport {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub active_round: Option<RoundRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent: Option<ProcessIdentity>,

    pub boot_id: String,

    pub challenge: String,

    pub executable_digest: String,

    pub file_descriptor_limit: i64,

    pub header: FrameHeader,

    pub kind: TreeIdentityReportKind,

    pub positions: Vec<StreamPosition>,

    pub proxy: ProcessIdentity,

    pub tree: TreeRef,

    /// Bytes currently charged to the tree's shared raw output and MCP quota, including
    /// outstanding reservations.
    pub unconfirmed_bytes: i64,
}

/// Original RawDesk round attempt. The role address names the holding company. The execution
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
    pub company_id: String,

    pub device_id: String,

    pub instance_id: String,

    pub role_id: String,
}

/// Kernel process identity read on the running device. PID and start time together identify
/// this process.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub parent_pid: i64,

    pub pid: i64,

    pub process_group_id: i64,

    pub started_at_unix_micros: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeIdentityReportKind {
    #[serde(rename = "tree.identity")]
    TreeIdentity,
}

/// Only a durable contiguous prefix may be acknowledged. The enclosing frame fixes the tree
/// and connection generations.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StreamPosition {
    pub consumer: Consumer,

    pub contiguous_through: i64,

    pub gaps: Vec<SequenceGap>,

    pub stream: StreamPositionStream,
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
pub enum StreamPositionStream {
    #[serde(rename = "mcpRequest")]
    McpRequest,

    #[serde(rename = "rawOutput")]
    RawOutput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeStop {
    pub header: FrameHeader,

    pub kind: TreeStopKind,

    pub round: RoundRef,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeStopKind {
    #[serde(rename = "tree.stop")]
    TreeStop,
}

/// Write the interrupt record for this round to the CLI's stdin, using header.requestId as
/// its vendor request ID.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeInterrupt {
    pub header: FrameHeader,

    pub kind: TreeInterruptKind,

    pub round: RoundRef,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeInterruptKind {
    #[serde(rename = "tree.interrupt")]
    TreeInterrupt,
}

/// The OS control response and durable round termination are independent facts.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeControlReceipt {
    pub header: FrameHeader,

    pub kind: TreeControlReceiptKind,

    pub outcome: Outcome,

    pub persisted: bool,

    pub round: RoundRef,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeControlReceiptKind {
    #[serde(rename = "tree.controlReceipt")]
    TreeControlReceipt,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    #[serde(rename = "osAcknowledged")]
    OsAcknowledged,

    Unconfirmed,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeInput {
    pub bytes_base64: String,

    /// More bytes of this stdin record follow on the same input connection. Publish only the
    /// complete record.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continued: Option<bool>,

    pub header: FrameHeader,

    pub kind: TreeInputKind,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeInputKind {
    #[serde(rename = "tree.stdin")]
    TreeStdin,
}

/// Raw bytes. continued means another fragment follows. The tree assigns the sequence
/// independently of the consumer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TreeOutput {
    pub bytes_base64: String,

    pub continued: bool,

    pub header: FrameHeader,

    pub kind: TreeOutputKind,

    pub sequence: i64,

    pub stream: TreeOutputStream,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum TreeOutputKind {
    #[serde(rename = "tree.output")]
    TreeOutput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TreeOutputStream {
    Stderr,

    Stdout,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StreamAck {
    pub header: FrameHeader,

    pub kind: StreamAckKind,

    pub position: StreamPosition,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum StreamAckKind {
    #[serde(rename = "tree.ack")]
    TreeAck,
}

/// Opaque MCP bytes. The original command ID is derived from the proxy identity and request
/// sequence and is echoed in the reply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpRequest {
    pub bytes_base64: String,

    pub command_id: String,

    pub header: FrameHeader,

    pub kind: McpRequestKind,

    pub sequence: i64,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum McpRequestKind {
    #[serde(rename = "tree.mcpRequest")]
    TreeMcpRequest,
}

/// Opaque MCP bytes. The original command ID is derived from the proxy identity and request
/// sequence and is echoed in the reply.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpReply {
    pub bytes_base64: String,

    pub command_id: String,

    pub header: FrameHeader,

    pub kind: McpReplyKind,

    pub sequence: i64,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum McpReplyKind {
    #[serde(rename = "tree.mcpReply")]
    TreeMcpReply,
}

/// A session-scoped handle to a registered endpoint or file template. The trusted host
/// resolves its address, method and encoding.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedEndpoint {
    pub endpoint_id: String,

    pub transport: Transport,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Transport {
    #[serde(rename = "loopbackHttp")]
    LoopbackHttp,

    #[serde(rename = "namedPipe")]
    NamedPipe,

    #[serde(rename = "sdkCallback")]
    SdkCallback,

    #[serde(rename = "sessionFile")]
    SessionFile,

    Sse,

    Stdio,

    #[serde(rename = "unixSocket")]
    UnixSocket,
}

/// A received record from a registered callback, file or local protocol endpoint. The
/// archive reference and sequence identify its original contents.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointRecord {
    pub bytes_base64: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub continued: Option<bool>,

    pub endpoint_id: String,

    pub sequence: i64,

    pub source_ref: String,
}

/// Registered at tree launch. Legacy local launches have no ownership record. Local MCP
/// keeps its spool across an engine restart. Remote MCP requires a live route to the owning
/// company.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TreeOwnership {
    pub company: CompanyAddress,

    pub execution: InstanceAddress,

    pub route: Route,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompanyAddress {
    pub company_id: String,

    pub device_id: String,

    pub instance_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Route {
    Local,

    Remote,
}

/// Header for a sealed inclusive sequence interval. The authenticated data channel carries
/// exactly byteLength bytes with this SHA-256, independently of control traffic.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteStreamSegment {
    pub byte_length: i64,

    pub digest: String,

    pub first: i64,

    pub header: FrameHeader,

    pub kind: RemoteStreamSegmentKind,

    pub last: i64,

    pub origin: RemoteRoundRef,

    pub stream: RemoteStream,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RemoteStreamSegmentKind {
    #[serde(rename = "execution.segment")]
    ExecutionSegment,
}

/// Stable across reconnects. The role identifies the owning company, execution identifies
/// the running instance, and tree and round identify this occurrence.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoteRoundRef {
    pub execution: InstanceAddress,

    pub round: RoundRef,

    pub tree: TreeRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum RemoteStream {
    #[serde(rename = "mcpRequest")]
    McpRequest,

    Protocol,

    #[serde(rename = "rawOutput")]
    RawOutput,

    Usage,
}

/// Sent by the company after durable archive and domain commit. The same original tree and
/// round can be acknowledged on a new authenticated connection. Only whole segments ending
/// at or below every required reader's contiguous position can be reclaimed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteArchiveAck {
    pub commit_sequence: i64,

    pub contiguous_through: i64,

    pub gaps: Vec<SequenceGap>,

    pub header: FrameHeader,

    pub kind: RemoteArchiveAckKind,

    pub origin: RemoteRoundRef,

    pub stream: RemoteStream,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum RemoteArchiveAckKind {
    #[serde(rename = "execution.archiveAck")]
    ExecutionArchiveAck,
}
