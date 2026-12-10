// Generated from packages/contracts/schema/devices.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/devices';

export const schemaFiles = ["approval.json","base.json","collaboration.json","devices.json","driver.json","harness.json","intervention.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('devices.json', schemaFiles, ["Id","Sequence","PositiveSequence","SendMailParams","DirectMessageParams","SendMailResult","MailDeliveryLookup","CancelPeerMailParams","CancelPeerMailResult","DispatchAssignmentParams","DirectDispatchParams","DeliverAssignmentParams","DeliverAssignmentResult","AssignmentReadTarget","ReadAssignmentParams","RegisterAssetParams","RegisterAssetResult","ReadAssetParams","ReadAssetResult","DeviceQueryTarget","PeerIdentity","TrustSubject","PeerHello","PairParams","WorldPairParams","DevicePairParams","UnpairParams","WorldUnpairParams","DeviceUnpairParams","LocalProofBinding","StatusParams","LoginObservation","DeviceObservation","DeviceSnapshot","DeviceCapabilities","VirtualMachineLocation","PeerAssignmentLookup","PeerMailRecord","PeerMailContent","PeerMailEnvelope","PeerSequenceGap","PeerMailAcknowledgement","UploadAttachmentParams","UploadAttachmentResult","ChunkProgress","ChunkTransferRef","ChunkWriteHeader","DeviceChanged","DeliveryChanged","SpawnPlacementParams","StartPlacementParams","ReplacePlacementParams","CompareWorkspaceParams","WorkspaceTransferReceipt","ListPortsParams","ListenerEndpoint","ListenerSnapshot","OpenPortPreviewParams","PortPreviewReceipt"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
