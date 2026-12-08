// Generated from packages/contracts/schema/base.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/base';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json"] as const;
const validate = createGroupValidators('base.json', schemaFiles, ["ScopeKind","HarnessSelection","ExecutionScope","ScopeOwnership","OrganizationCreateTarget","OrganizationCreateParams","OrganizationCreateResult","DeviceAddress","InstanceMode","InstanceKind","InstanceConfiguration","InstanceAddress","WorldAddress","RoleAddress","MessageAuthor","TargetAddress","WorkspaceRef","CommandEnvelope","ErrorCode","CommandError","CommittedReceipt","FailedReceipt","Receipt","RoleSummary","CreateOrganizationParams","CreatedOrganization","ReadOrganizationParams","OrganizationSnapshot","MessageCauseKind","SendMessageParams","Message","RecipientReceipt","RoundReply","SentMessage","ReadConversationParams","SubscribeConversationParams","SnapshotPosition","SpeechDraft","RoundChange","ConversationSnapshot","ConversationUpdate","FactPosition","CommitEndPosition","ExclusivePosition","QueryActivityParams","SubscribeActivityParams","ActivityEvent","ActivitySnapshot","ActivityUpdate","RuntimeStatusParams","WorldRuntimeStatus","RuntimeStatus","ReceiptRef","RecordSourceRef","BlindReplyView"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
