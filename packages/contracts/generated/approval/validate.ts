// Generated from packages/contracts/schema/approval.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/approval';

export const schemaFiles = ["approval.json","base.json","collaboration.json","driver.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('approval.json', schemaFiles, ["ObjectTarget","MergeTarget","ApprovalTarget","VendorInvocation","SessionInvocation","LiveInvocation","ActionBinding","CoverageObservation","ManagedAction","IrreversibleRule","RuleSet","RuleListParams","SetRulesParams","ApprovalRequestInput","ApprovalRequestResult","RegisteredReport","RoundReportParams","ReportTarget","RequestApprovalParams","Approval","ApprovalDecision","ApprovalConsumption","ActionResult","ApprovalCard","ReadApprovalParams","ApproveParams","RejectParams"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
