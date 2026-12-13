// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/original';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json","work.json"] as const;
const validate = createGroupValidators('original.json', schemaFiles, ["TimelineParams","TimelineSnapshot","TimelineEntry","TimelineRound","TimelineActivity","TimelineMessage","TimelineAction","TimelineCard","TimelineBlindReply","ReadRoundsParams","RoundActivityItem","RoundActivityView","VendorTurnCause","RoundActivitySnapshot","OriginalRecord","RelationKind","OriginalRelation","GraphParams","GraphResult"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
