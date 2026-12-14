// Generated from packages/contracts/schema/accounting.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/accounting';

export const schemaFiles = ["accounting.json","approval.json","base.json","collaboration.json","driver.json","organization.json","original.json","owner.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('accounting.json', schemaFiles, ["PriceVersionRef","PublishedPriceTable","ModelPrice","TokenRates","PublishPricesParams","ReadAccountingParams","SaveAccountingLimitParams","AccountingSnapshot","UsageQuote","UsageEvidence","ConsumptionDetail","ReadUsageHistoryParams","UsageHistory","UsageDay","UsageRound","ModelUsage"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
