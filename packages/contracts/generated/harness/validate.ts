// Generated from packages/contracts/schema/harness.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/harness';

export const schemaFiles = ["approval.json","base.json","collaboration.json","devices.json","driver.json","harness.json","intervention.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('harness.json', schemaFiles, ["ClosePlacementParams","CloseOccupancyParams","CloseOccupancyResult","AccountRegistration","RegisteredAccount","StartOccupancyParams","ReplaceOccupancyParams","ResetOccupancyParams","PlacementReceipt","AccountBinding","StopSubagentParams","SubagentStopReceipt","ReconcileParams","Reconciliation","AccountLookup","RecoveryStatus","CapacityParams","CapacityStatus","CapabilityQuery","SubmitInputIntent","InterveneIntent","InterruptIntent","StopChildIntent","FormField","FormReplyIntent","PermissionReplyIntent","CloseIntent","ExecutionIntent","ExecutionFrame","PlacedSpawnWorkerParams","PlacedStartOccupancyParams","PlacedReplaceOccupancyParams","RemoteOpenRound","RemoteSessionRpc","RemoteSessionRpcLookup","RemoteRpcOutcome","RemoteSessionRpcReply","AgentRef","SelectAgentParams","AgentBinding","AgentSelectionReceipt","AgentLoginParams","AgentLoginResult","AgentLoginFlow","AgentResetCredits","AgentLoginLaunch","AgentLoginStatus","AgentStatus","AgentModel","AgentPermissionMode","AgentModelTableReason","AgentModelTable","AgentScanTime","LocalAgent","LocalAgentList","AgentListParams","AgentBindingsParams","RoleAgentBinding","AgentBindings"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
