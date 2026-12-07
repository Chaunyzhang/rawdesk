// Generated from packages/contracts/schema/update.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/update';

export const schemaFiles = ["approval.json","base.json","collaboration.json","driver.json","organization.json","original.json","owner.json","round.json","tree.json","update.json","work.json"] as const;
const validate = createGroupValidators('update.json', schemaFiles, ["Id","Digest","Generation","ConfirmedMergeReceipt","UpdateTicket","BaselineReference","BaselineManifest","ManifestSignature","SignedBaseline","BuildRef","BuildUpdate","BuildManifest","Platform","Arch","ArtifactDigestFormat","SignedBuild","SignedPlatformBuild","DatabaseCompatibility","WriterIdentity","ProxyWatermark","HandoffTicket","WriterAcquired","VersionSelection","Activation","ExecutionState","UpdateObservation","UpdateLookup","WatchStatusParams","UpdateStatus"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
