// Generated from packages/contracts/schema/tree.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/tree';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('tree.json', schemaFiles, ["SequenceGap","StreamPosition","ProcessIdentity","TreeChallenge","TreeIdentityReport","TreeStop","TreeInterrupt","TreeControlReceipt","TreeInput","TreeOutput","StreamAck","McpRequest","McpReply","ManagedEndpoint","EndpointRecord","TreeOwnership","RemoteStream","RemoteStreamSegment","RemoteArchiveAck"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
