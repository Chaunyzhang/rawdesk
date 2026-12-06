/// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

/// Create at version zero. The receiver checks the scope against the addressed company.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemberParams {
    pub display_name: String,

    pub execution_scope: ExecutionScope,

    pub id: String,

    pub kind: CreateMemberParamsKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,
}

/// A workspace is selected separately. Company work omits businessId, business work
/// identifies both owners.
///
/// Existing business records may omit scope and companyId together. An explicit scope always
/// identifies its company.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecutionScope {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub business_id: Option<String>,

    pub company_id: String,

    pub scope: ScopeKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScopeKind {
    Business,

    Company,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CreateMemberParamsKind {
    Node,

    Role,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceRef {
    pub owner_device_id: String,

    /// POSIX path under the registered root. Use . for the root itself.
    pub relative_path: String,

    pub root_id: String,
}

/// The current objects of the company next to the Stage-1 role list and preferred workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationStructure {
    pub objects: Vec<OrganizationObject>,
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
    pub settings: Option<RoleSettings>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings_version: Option<i64>,

    pub subject: OrganizationSubject,

    pub values: OrganizationChanges,

    pub version: i64,
}

/// Immutable reference interpreted within the addressed company.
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

/// Desired settings. The occupancy records their observed application independently.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RoleSettings {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub business_rules: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub configurations: Option<Vec<NamedConfiguration>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_configuration: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<SkillRef>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub soul: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NamedConfiguration {
    pub harness: String,

    pub model: String,

    pub name: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,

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

/// Stable object inside the addressed company.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationSubject {
    pub id: String,

    pub kind: OrganizationSubjectKind,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrganizationSubjectKind {
    Company,

    Node,

    Role,
}

/// Editable fields. A supplied roots or relations collection replaces the collection for
/// this object.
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

    pub relation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    pub to: OrganizationSubject,
}

/// The organization transaction keeps the legacy business.workspace equal to preferredRoot.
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

/// Update fields, the role avatar, or both in one revision. Alternatively restore a
/// historical version as a new version.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateOrganizationParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar: Option<RoleAvatarChange>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<OrganizationChanges>,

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
    pub settings: Option<RoleSettings>,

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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub company_id: Option<String>,

    pub device_id: String,

    pub instance_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,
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
    pub company_id: String,

    pub device_id: String,

    pub instance_id: String,

    pub kind: AuthorKind,

    pub subject_id: String,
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
