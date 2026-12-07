// Generated from packages/contracts/schema/original.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createGroupValidators } from '#validator-group/original';

export const schemaFiles = ["base.json","driver.json","organization.json","original.json","round.json","tree.json"] as const;
const validate = createGroupValidators('original.json', schemaFiles, ["ReadRoundsParams","RoundActivityItem","RoundActivityView","RoundActivitySnapshot","OriginalRecord","RelationKind","OriginalRelation","CollectionPosition","GraphParams","GraphResult","MailContext"]);
export function getValidator(ref = '#'): ValidateFunction {
  return validate(ref);
}
