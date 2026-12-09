/// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.

use serde::{Serialize, Deserialize};
use std::collections::HashMap;

/// Create at version zero. The receiver checks the scope against the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateMemberParams {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_root: Option<WorkspaceRef>,

    pub display_name: String,

    pub execution_scope: ExecutionScope,

    pub id: String,

    pub kind: CreateMemberParamsKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub permission_tags: Option<Vec<String>>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_role_key: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub roots: Option<WorkspaceRoots>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub selection: Option<HarnessSelection>,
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

/// Business rules on a node.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NodeSettings {
    pub business_rules: String,
}

/// The current objects of the world next to the Stage-1 role list and preferred workspace.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OrganizationStructure {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_presets: Option<Vec<InstalledPreset>>,

    pub objects: Vec<OrganizationObject>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_provenances: Option<Vec<RelationProvenance>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPreset {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest: Option<HashMap<String, Option<serde_json::Value>>>,

    pub preset_id: String,

    pub version: i64,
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
    pub provenance: Option<ObjectProvenance>,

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

/// Origin provenance recorded on the world, built-in RAW, preset, or custom member.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectProvenance {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub builtin_raw_role_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub installed_presets: Option<Vec<InstalledPresetSummary>>,

    pub kind: OrganizationSubjectKind,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_key: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub node_kind: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin: Option<ObjectProvenanceOrigin>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<Owner>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_version: Option<i64>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_overlay: Option<RawOverlayProvenance>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub role_key: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub world_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledPresetSummary {
    pub preset_id: String,

    pub version: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrganizationSubjectKind {
    Node,

    Role,

    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObjectProvenanceOrigin {
    Builtin,

    Custom,

    Preset,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Owner {
    World,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawOverlayProvenance {
    pub origin: RawOverlayProvenanceOrigin,

    pub preset_id: String,

    pub preset_version: i64,

    pub prompt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RawOverlayProvenanceOrigin {
    Preset,
}

/// Stored or revised object settings, narrowed by subject.kind to RoleSettings or
/// NodeSettings.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObjectSettings {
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

/// Stable object inside the addressed world.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct OrganizationSubject {
    pub id: String,

    pub kind: OrganizationSubjectKind,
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

    pub relation_id: String,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub responsibility: Option<String>,

    pub to: OrganizationSubject,
}

/// Origin provenance recorded on a world relation.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RelationProvenance {
    pub origin: RelationProvenanceOrigin,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_id: Option<String>,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub preset_version: Option<i64>,

    pub relation: OrganizationRelation,

    #[serde(skip_serializing_if = "Option::is_none")]
    pub relation_key: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RelationProvenanceOrigin {
    Custom,

    Preset,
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
