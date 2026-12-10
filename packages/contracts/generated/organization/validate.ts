// Generated from packages/contracts/schema/organization.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/organization';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json"] as const;
const validate = createGroupValidators('organization.json', schemaFiles, ["OrganizationSubject","PluginSource","Org","ApplyRef","ApplyScopeRef","ApplyOrgStep","ApplyNodeStep","ApplyRoleStep","ApplyLinkStep","ApplyHelperStep","ApplyStep","OrganizationApplyParams","OrganizationApplyResult","CreateMemberParams","CreatedMember","OrganizationRelation","WorkspaceRoot","WorkspaceRoots","SkillRef","InstalledSkillVersion","NamedConfiguration","RoleSettings","NodeSettings","ObjectSettings","OrganizationChanges","UpdateOrganizationChanges","OrganizationObject","OrganizationStructure","UpdateOrganizationParams","RoleAvatarChange","RoleAvatarRef","ReadRoleAvatarParams","RoleAvatarImage","ReviseSettingsParams","SubjectParams","RevisionSummary","ReadRevisionParams","ListRevisionsParams","RevisionList","OrganizationRevision","InstallSkillParams","UpdateSkillParams","ShareSkillParams","SharedSkill","PluginKind","PluginSourceKind","PluginInfo","ListPluginsParams","PluginScanError","PluginListResult","InstallPluginParams","PluginRefParams","PluginMutationResult","UninstallPluginResult","PluginToolDef","ListToolsParams","PluginToolList","PluginToolTarget","CallPluginToolParams","CallPluginToolResult"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
