// Generated from packages/contracts/schema/driver.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/driver';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('driver.json', schemaFiles, ["PreparedImage","PreparedInputs","RoundInput","ResolvedWorkspace","VendorRoundRef","PendingVendorRequest","LiveRound","DriverHandshake","DriverCapabilities","DriverCheckpoint","OpenRoundRejected","VendorAccepted","InputConsumed","ApprovalOption","ApprovalPending","ApprovalAnswer","CancelReady","InterruptRound","ControlResponse","VendorReply","ToolProgress","RoundActivity","ToolResult","DriverUsage","TerminalFailure","RoundTerminal","ReportAck","OccurrenceInput","HarnessInput","OpenRoundV2","VendorTurnReport","AdoptVendorTurn","DeclineVendorTurn","HostSession","RuntimeIdentity","SettingsEvidence","RoundOpenedV2","McpConnection","CapabilityEvidence","SubagentCapabilities","HarnessCapabilities","MeterReading","SubagentRef","SubagentReport","AccountState","AccountReport","LiveResource","UsageReport","HandoffStatus","FormPending","RequestedField"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
