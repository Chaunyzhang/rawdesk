// Generated from packages/contracts/schema/driver.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/driver';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json"] as const;
const validate = createGroupValidators('driver.json', schemaFiles, ["RoundInput","ResolvedWorkspace","VendorRoundRef","PendingVendorRequest","LiveRound","DriverHandshake","DriverCheckpoint","OpenRound","OpenRoundRejected","RoundOpened","VendorAccepted","InputConsumed","ApprovalPending","ApprovalAnswer","CancelReady","InterruptRound","ControlResponse","VendorReply","DriverHandshakeAck","ToolProgress","RoundActivity","ToolResult","DriverUsage","TerminalFailure","RoundTerminal","ReportAck","OccurrenceInput","HarnessInput","OpenRoundV2","HostSession","RuntimeIdentity","ResumeEvidence","SettingsEvidence","RoundOpenedV2","CapabilityEvidence","SubagentCapabilities","HarnessCapabilities","MeterReading","SubagentRef","SubagentReport","AccountState","AccountReport","LiveResource","UsageReport","HandoffStatus","CommandCapabilities","FormPending","RequestedField"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
