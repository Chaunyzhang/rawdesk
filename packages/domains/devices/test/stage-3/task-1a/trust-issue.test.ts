import { expect, expectTypeOf, it } from 'vitest';
import { getValidator as companyValidator } from '@rawdesk/contracts/owner/validate';
import { getValidator as deviceValidator } from '@rawdesk/contracts/devices/validate';
import type { CompanyTrustPort, DeviceTrustPort } from '../../../src/ports.js';

it('requires the caller command ID when issuing either kind of local challenge', () => {
  const instance = { deviceId: 'd', instanceId: 'i' };
  const command = { protocolMajor: 1, method: 'owner.challenge', commandId: 'issue-1', target: instance,
    params: { operation: 'devices.pair', operationDigest: 'a'.repeat(64), targetId: 'peer', targetVersion: 0 } } as const;
  const companyCommand = { ...command, target: { ...instance, companyId: 'studio' } };
  type CompanyIssue = Parameters<CompanyTrustPort['issue']>[1];
  type DeviceIssue = Parameters<DeviceTrustPort['issue']>[1];
  expectTypeOf(companyCommand).toExtend<CompanyIssue>();
  expectTypeOf(command).toExtend<DeviceIssue>();
  expectTypeOf<Omit<typeof companyCommand, 'commandId'>>().not.toExtend<CompanyIssue>();
  expectTypeOf<Omit<typeof command, 'commandId'>>().not.toExtend<DeviceIssue>();
  for (const [validate, issued] of [[companyValidator(), companyCommand], [deviceValidator(), command]] as const) {
    expect(validate(issued)).toBe(true);
    const { commandId, ...withoutId } = issued;
    expect(validate(withoutId)).toBe(false);
  }
});
