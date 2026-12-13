// Generated from packages/contracts/schema/round.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/round';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('round.json', schemaFiles, ["ToolProgressReading","ActivityDetail","FrameHeader","TreeRef","RoundRef","RoundBinding","RoundPermit","LedgerScope","UsageBasis","TokenUsage","UsageReading","WindowReading","BudgetReservation","PermitUse","WindowReservation","BudgetPosting","Repricing","BudgetLimit","LedgerBalance","RoundAttempt","OriginalSource","ReadBudgetParams","BudgetSnapshot","OccupancyStatusParams","OccupancyStatus","SummaryHandoffStatus","SummaryHandoffFailure","RemoteRoundRef","RemoteLaunchPermit","SpeechDraftReport"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
