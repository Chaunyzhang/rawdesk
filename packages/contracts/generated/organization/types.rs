/// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

pub type ToolServerName = String;

/// chosen is the role's settings.mcpServers now. connected and skipped come from the role's
/// latest launch and are absent before its first launch; connected is sorted. A connected
/// server whose credential value did not reach that computer is still left out when the
/// Agent starts.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleToolServerStatus {
    pub chosen: Vec<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub connected: Option<Vec<String>>,

    pub role_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped: Option<Vec<SkippedToolServer>>,
}

/// credentialNotGranted: the owner has not granted credentialRef for the role's scope on the
/// computer that runs it. noCredentials: the role's scope carries no credentials. executor:
/// the role runs on another computer, where MCP servers are not connected yet.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedToolServer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,

    pub name: String,

    pub reason: Reason,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Reason {
    #[serde(rename = "credentialNotGranted")]
    CredentialNotGranted,

    Executor,

    #[serde(rename = "noCredentials")]
    NoCredentials,
}

/// servers sorted by name.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolServerRegistry {
    pub servers: Vec<ToolServerEntry>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolServerEntry {
    pub server: ToolServer,

    pub version: i64,
}

/// stdio starts command with args on the computer that runs the role; http connects to url.
/// Each env or header name appears once.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolServer {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<Vec<ToolServerEnv>>,

    pub name: String,

    pub transport: Transport,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Vec<ToolServerHeader>>,

    /// No user name, password or secret-looking query parameter (key, token, secret, password,
    /// auth, signature); send secrets as headers by credentialRef.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// An environment variable of a local server: plain text for settings that are not secret,
/// or a credential by name.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolServerEnv {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,

    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

/// An HTTP header of a remote server: plain text for values that are not secret, or a
/// credential by name.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolServerHeader {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub credential_ref: Option<String>,

    pub name: String,

    /// Text sent before the credential value, such as "Bearer ". Only with credentialRef.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Transport {
    Http,

    Stdio,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListToolServersParams {
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SetToolServerParams {
    pub server: ToolServer,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemoveToolServerParams {
    pub name: String,
}

/// roles are the roles whose settings dropped the server, sorted.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RemovedToolServer {
    pub name: String,

    pub roles: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyOrgStep {
    pub display_name: String,

    pub key: String,

    pub op: ApplyOrgStepOp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyOrgStepOp {
    Org,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyNodeStep {
    pub carries_budget: bool,

    pub carries_credentials: bool,

    pub display_name: String,

    pub execution_scope: Option<ApplyScopeRefUnion>,

    pub key: String,

    pub kind: String,

    pub op: ApplyNodeStepOp,

    pub org: ApplyRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ApplyScopeRefUnion {
    ApplyScopeRefClass(ApplyScopeRefClass),

    Enum(ApplyScopeRefEnum),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyScopeRefClass {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyScopeRefEnum {
    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyNodeStepOp {
    Node,
}

/// Reference to a request-local key or an existing object ID.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyRef {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyRoleStep {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_helper_role: Option<ApplyRef>,

    pub display_name: String,

    pub execution_scope: ApplyScopeRef,

    pub key: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<ApplyRef>,

    pub op: ApplyRoleStepOp,

    pub org: ApplyRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    pub prompt: String,

    pub responsibility: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upfront_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ApplyScopeRef {
    ApplyScopeRefClass(ApplyScopeRefClass),

    Enum(ApplyScopeRefEnum),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyRoleStepOp {
    Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyLinkStep {
    pub from: ApplyRef,

    pub kind: String,

    pub op: ApplyLinkStepOp,

    pub org: ApplyRef,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    pub to: ApplyRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyLinkStepOp {
    Link,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ApplyHelperStep {
    pub helper: ApplyRef,

    pub op: ApplyHelperStepOp,

    pub role: ApplyRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyHelperStepOp {
    Helper,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationApplyParams {
    pub request_id: String,

    pub steps: Vec<ApplyStep>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyStep {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,

    pub op: ApplyStepOp,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_budget: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_credentials: Option<bool>,

    pub execution_scope: Option<ApplyScopeRefUnion>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub org: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_helper_role: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upfront_tools: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub to: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub helper: Option<ApplyRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role: Option<ApplyRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ApplyStepOp {
    Helper,

    Link,

    Node,

    Org,

    Role,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationApplyResult {
    pub keys: HashMap<String, String>,

    pub revision: i64,
}

/// Create at version zero. The receiver checks the scope against the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemberParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_budget: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_credentials: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_helper_role_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_root: Option<WorkspaceRef>,

    pub display_name: String,

    pub execution_scope: ExecutionScope,

    pub id: String,

    pub kind: CreateMemberParamsKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_type: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots: Option<WorkspaceRoots>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upfront_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRef {
    pub owner_device_id: String,

    /// POSIX path under the registered root. Use . for the root itself.
    pub relative_path: String,

    pub root_id: String,
}

/// A workspace is selected separately. World work omits scopeId; node work identifies the
/// world and node.
///
/// Every scoped record carries an explicit world or node scope in this world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionScope {
    pub scope: ScopeKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub scope_id: Option<String>,

    pub world_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Node,

    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateMemberParamsKind {
    Node,

    Role,
}

/// The organization transaction keeps the node workspace equal to preferredRoot.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRoots {
    pub preferred_root: WorkspaceRef,

    pub roots: Vec<WorkspaceRoot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceRoot {
    pub kind: WorkspaceRootKind,

    pub workspace: WorkspaceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceRootKind {
    Folder,

    Repository,
}

/// An omitted model preserves the previous selection, null selects the official default, and
/// a string explicitly selects a model.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSelection {
    pub account_ref: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub driver_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,

    /// The Agent's own permission mode, by the ID the Agent reports; null clears it, so the
    /// Agent starts in its usual setup and RawDesk answers its permission questions.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,

    /// Reasoning effort for the selected model; null selects the vendor default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
}

/// The stable ID and first committed version of the new node or role.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CreatedMember {
    pub id: String,

    pub kind: CreateMemberParamsKind,

    pub version: i64,
}

/// The immutable version directory on the holding instance, including the metadata used in a
/// work prompt.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledSkillVersion {
    pub digest: String,

    pub installed_path: String,

    pub name: String,

    pub package_id: String,

    pub purpose: String,

    pub role_ids: Vec<String>,

    pub source: WorkspaceRef,

    pub version: String,
}

/// Desired settings. The occupancy records their observed application independently.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configurations: Option<Vec<NamedConfiguration>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_helper_role_id: Option<String>,

    /// Names from the world's MCP list (mcp.list) selected for this role. Selection is stored
    /// only; drivers do not connect these servers yet. Left out or empty selects none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_configuration: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<SkillRef>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upfront_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedConfiguration {
    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_description: Option<String>,
}

/// An exact installed content version, independent of the current package pointer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillRef {
    pub package_id: String,

    pub version: String,
}

/// Rules attached to a node.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NodeSettings {
    pub rules: String,
}

/// The current organizations and objects of the world next to the Stage-1 role list and
/// preferred workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationStructure {
    pub objects: Vec<OrganizationObject>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub orgs: Option<Vec<Org>>,
}

/// Each object has one revision sequence. A relationship or settings change increments
/// version by one. settingsVersion is the object revision at which its settings last changed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationObject {
    pub archived: bool,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<RoleAvatarRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_budget: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub carries_credentials: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<ObjectSettings>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_version: Option<i64>,

    pub subject: OrganizationSubject,

    pub values: OrganizationChanges,

    pub version: i64,
}

/// Immutable reference interpreted within the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAvatarRef {
    pub byte_length: i32,

    pub digest: String,

    pub media_type: MediaType,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub enum MediaType {
    #[serde(rename = "image/jpeg")]
    ImageJpeg,

    #[serde(rename = "image/png")]
    ImagePng,

    #[serde(rename = "image/webp")]
    ImageWebp,
}

/// Stored or revised object settings, narrowed by subject.kind to RoleSettings or
/// NodeSettings.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub configurations: Option<Vec<NamedConfiguration>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_helper_role_id: Option<String>,

    /// Names from the world's MCP list (mcp.list) selected for this role. Selection is stored
    /// only; drivers do not connect these servers yet. Left out or empty selects none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mcp_servers: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub rules: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_configuration: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<SkillRef>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal: Option<bool>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub upfront_tools: Option<Vec<String>>,
}

/// Stable object inside the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationSubject {
    pub id: String,

    pub kind: OrganizationSubjectKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrganizationSubjectKind {
    Node,

    Org,

    Role,

    World,
}

/// Stored object values. A supplied roots or relations collection replaces the collection
/// for this object.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_root: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_scope: Option<ExecutionScope>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub office: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relations: Option<Vec<OrganizationRelation>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots: Option<WorkspaceRoots>,
}

/// A named, directed edge. Responsibility belongs to this relationship.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationRelation {
    pub from: OrganizationSubject,

    pub kind: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub org_id: Option<String>,

    pub relation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    pub to: OrganizationSubject,
}

/// Generic organization grouping record and origin attribution.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Org {
    pub archived: bool,

    pub display_name: String,

    pub id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin: Option<PluginSource>,

    pub revision: i64,
}

/// Plugin identity and version that created an organization.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginSource {
    pub id: String,

    pub version: String,
}

/// Update fields, the role avatar, or both in one revision. Alternatively restore a
/// historical version as a new version.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOrganizationParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<RoleAvatarChange>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<UpdateOrganizationChanges>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub restore_version: Option<i64>,

    pub subject: OrganizationSubject,
}

/// Set a role avatar from base64 image bytes or clear it to use the Agent icon.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAvatarChange {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes_base64: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub clear: Option<bool>,
}

/// Editable fields for organization.update. Passing null for office, roots, or defaultRoot
/// removes the field to inherit from the parent layer.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOrganizationChanges {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_root: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_scope: Option<ExecutionScope>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub office: Option<WorkspaceRef>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relations: Option<Vec<OrganizationRelation>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots: Option<WorkspaceRoots>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadRoleAvatarParams {
    #[serde(rename = "ref")]
    pub read_role_avatar_params_ref: RoleAvatarRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleAvatarImage {
    pub bytes_base64: String,

    #[serde(rename = "ref")]
    pub role_avatar_image_ref: RoleAvatarRef,
}

/// Apply settings or restore the settings recorded at restoreVersion. The envelope's
/// expectedVersion is the current object version. A restore creates the next object revision
/// and records it as settingsVersion.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviseSettingsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub restore_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<ObjectSettings>,

    pub subject: OrganizationSubject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SubjectParams {
    pub subject: OrganizationSubject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ReadRevisionParams {
    pub subject: OrganizationSubject,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ListRevisionsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,

    pub subject: OrganizationSubject,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RevisionList {
    pub position: SnapshotPosition,

    pub revisions: Vec<RevisionSummary>,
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

/// Relationship and settings changes share one revision sequence per object and each advance
/// it by one. For either restore operation, expectedVersion is the current object version
/// and restoreVersion selects a historical revision of that object. The previous revision
/// and originating owner item remain addressable.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevisionSummary {
    pub author: MessageAuthor,

    pub changed_fields: Vec<String>,

    pub item_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub original: Option<Original>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub previous_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub restored_from: Option<i64>,

    pub subject: OrganizationSubject,

    pub version: i64,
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
#[serde(rename_all = "camelCase")]
pub struct Original {
    pub holder: InstanceAddress,

    pub source_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstanceAddress {
    pub device_id: String,

    pub instance_id: String,
}

/// Full state at the requested revision.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationRevision {
    pub state: OrganizationObject,

    pub summary: RevisionSummary,
}

/// The prepared package manifest supplies its stable ID, version and digest.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallSkillParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_ids: Option<Vec<String>>,

    pub source: WorkspaceRef,
}

/// Install a new version from source for this package; existing version references remain
/// readable.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateSkillParams {
    pub package_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_ids: Option<Vec<String>>,

    pub source: WorkspaceRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ShareSkillParams {
    pub destination: WorkspaceRef,

    pub skill: SkillRef,
}

/// The exported package at the selected destination.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SharedSkill {
    pub destination: WorkspaceRef,

    pub digest: String,

    pub skill: SkillRef,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListPluginsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_uninstalled: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginListResult {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub errors: Option<Vec<PluginScanError>>,

    pub plugins: Vec<PluginInfo>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginScanError {
    pub location: String,

    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    pub available: bool,

    pub description: String,

    pub id: String,

    pub kind: PluginKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub location: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub missing_requires: Option<Vec<String>>,

    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub provides: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub requires: Option<Vec<String>>,

    pub source: PluginSourceKind,

    pub version: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginKind {
    Module,

    Template,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginSourceKind {
    Preinstalled,

    User,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstallPluginParams {
    pub path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginRefParams {
    pub id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginMutationResult {
    pub plugin: PluginInfo,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UninstallPluginResult {
    pub id: String,

    pub uninstalled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ListToolsParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PluginToolList {
    pub tools: Vec<PluginToolDef>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginToolDef {
    pub description: String,

    pub input_schema: HashMap<String, Option<serde_json::Value>>,

    pub mcp_name: String,

    pub name: String,

    pub plugin_id: String,

    pub plugin_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPluginToolParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<HashMap<String, Option<serde_json::Value>>>,

    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub plugin_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallPluginToolResult {
    pub name: String,

    pub output: HashMap<String, Option<serde_json::Value>>,

    pub plugin_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PluginToolTarget {
    WorldAddress(super::base::WorldAddress),
    InstanceAddress(super::base::InstanceAddress),
}
