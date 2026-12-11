// Generated from packages/contracts/schema/owner.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/owner';

export const schemaFiles = ["approval.json","base.json","collaboration.json","driver.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('owner.json', schemaFiles, ["ChallengeRequest","OwnerChallenge","DeviceChallengeRequest","DeviceOwnerChallenge","DeviceSignedProof","SignedProof","OwnerDecision","ScopeGrant","ListGrantsParams","VersionedGrant","GrantSnapshot","BudgetLimitEdit","BudgetLimitValue","DesktopBudgetAuth","BudgetSetting","PreviousBudgetSetting","RulesSetting","GrantSetting","CredentialSetting","ListCredentialsParams","RegisteredCredential","CredentialSnapshot","SettingsChange","ApplySettingsParams","SettingsReceipt","SetLimitParams","SetGrantParams","SetResourceGrantParams","OwnerChangeReceipt","OwnerAudit","PermissionRequestRef","InboxItem","ListInboxParams","ReadInboxParams","InboxSnapshot","MaterialRequest","ItemResponse","SystemMessageKind","SystemMessage","SystemMessagePage","SubscribeSystemParams","SystemMessageUpdate","InboxUpdate"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
