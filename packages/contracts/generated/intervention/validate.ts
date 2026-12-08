// Generated from packages/contracts/schema/intervention.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/intervention';

export const schemaFiles = ["approval.json","base.json","collaboration.json","devices.json","driver.json","harness.json","intervention.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('intervention.json', schemaFiles, ["Correction","MessageDelivery","DeliveryStatus","ProcessedMessage","PeerDeliveryLookup","PeerDeliveryEvidence","PeerSendStatus","PeerWaitingReason","PeerAttachmentEvidence","DeliveryLookup","CommandLookup","InterruptParams","RoundEnd","TreeControlEvidence","ProcessMemory","LiveControlReadings","ControlReadings","InterruptReceipt","AttemptLookup","InterruptStatusLookup"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
