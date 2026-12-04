// Generated from packages/contracts/schema/update.json by scripts/gen-contracts.mjs. Do not edit.
import { Ajv, type ValidateFunction } from 'ajv';
import approvalSchema from '../../schema/approval.json' with { type: 'json' };
import baseSchema from '../../schema/base.json' with { type: 'json' };
import driverSchema from '../../schema/driver.json' with { type: 'json' };
import organizationSchema from '../../schema/organization.json' with { type: 'json' };
import originalSchema from '../../schema/original.json' with { type: 'json' };
import ownerSchema from '../../schema/owner.json' with { type: 'json' };
import roundSchema from '../../schema/round.json' with { type: 'json' };
import treeSchema from '../../schema/tree.json' with { type: 'json' };
import updateSchema from '../../schema/update.json' with { type: 'json' };
import workSchema from '../../schema/work.json' with { type: 'json' };

const ajv = new Ajv({
  schemas: [approvalSchema, baseSchema, driverSchema, organizationSchema, originalSchema, ownerSchema, roundSchema, treeSchema, updateSchema, workSchema],
  keywords: ['x-error', 'x-kind', 'x-owner', 'x-callers', 'x-result', 'x-legacy'],
  strictTypes: false, // Operation branches inherit the envelope object constraints through allOf.
});

// Omit ref for a complete wire request or frame. Catalog entries also name individual schemas.
export function getValidator(ref = '#'): ValidateFunction {
  const id = ref.startsWith('#') ? updateSchema.$id + ref : ref;
  const validate = ajv.getSchema(id);
  if (!validate || '$async' in validate) throw new Error('Expected a synchronous schema at ' + id);
  return validate;
}
