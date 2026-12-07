// Generated from packages/contracts/schema/accounting.json by scripts/gen-contracts.mjs. Do not edit.
import type { ValidateFunction } from 'ajv';
import { createValidators } from '../../src/validation.js';
import accountingSchema from '../../schema/accounting.json' with { type: 'json' };
import approvalSchema from '../../schema/approval.json' with { type: 'json' };
import baseSchema from '../../schema/base.json' with { type: 'json' };
import collaborationSchema from '../../schema/collaboration.json' with { type: 'json' };
import devicesSchema from '../../schema/devices.json' with { type: 'json' };
import driverSchema from '../../schema/driver.json' with { type: 'json' };
import harnessSchema from '../../schema/harness.json' with { type: 'json' };
import interventionSchema from '../../schema/intervention.json' with { type: 'json' };
import organizationSchema from '../../schema/organization.json' with { type: 'json' };
import originalSchema from '../../schema/original.json' with { type: 'json' };
import ownerSchema from '../../schema/owner.json' with { type: 'json' };
import roundSchema from '../../schema/round.json' with { type: 'json' };
import treeSchema from '../../schema/tree.json' with { type: 'json' };
import workSchema from '../../schema/work.json' with { type: 'json' };

const validator = createValidators(accountingSchema.$id, [accountingSchema, approvalSchema, baseSchema, collaborationSchema, devicesSchema, driverSchema, harnessSchema, interventionSchema, organizationSchema, originalSchema, ownerSchema, roundSchema, treeSchema, workSchema]);

// Omit ref for a complete wire request or frame. Catalog entries also name individual schemas.
export function getValidator(ref = '#'): ValidateFunction {
  return validator(ref);
}
