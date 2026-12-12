// Generated from packages/contracts/schema/collaboration.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/collaboration';

export const schemaFiles = ["approval.json","base.json","collaboration.json","driver.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('collaboration.json', schemaFiles, ["PeerSendParams","OpenConversationParams","SetMembersParams","MembershipSnapshot","ListConversationsParams","ConversationMembersParams","ConversationSummary","ConversationList","GroupPostParams","BlindReplyParams","RevealParams","BlindReplyReceipt","RevealDelivery","RevealReceipt","TransferParams","WithdrawAssignmentParams","VersionedDeliveryParams","AskParams","RequestMaterialParams","ForwardItemParams","OpinionParams","AnswerItemParams","DecideItemParams","SkipItemParams","ReplyItemParams","WithdrawItemParams","WaitCondition","WaitParams","WaitRegistration","ScheduleRule","ScheduleRegistration","SourceDefinition","SourceCursor","SourceEvent","SourcePage","SourceRegistration","LoopRule","LoopRegistration","UpdateScheduleParams","UpdateSourceParams","UpdateLoopParams","UpdateWakeParams","WakeRegistration","RemoveWakeParams","WakeOccurrence","WakeStatusParams","WakeStatus","NotificationSettings","NotificationEvents","NotificationStatus","NotificationStatusParams","KeepAwakeSettings","KeepAwakeStatusParams","KeepAwakeStatus","NotificationIntent","RemoteDeliveryLink"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
