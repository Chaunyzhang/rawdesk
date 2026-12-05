import { expect, it } from 'vitest';
import { catalog, sessionTarget } from '../../../src/tool.js';

it('F-09 routes both occupancy queries, carrying the session company around the instance query', () => {
  const instance = { deviceId: 'device', instanceId: 'instance' };
  const role = { ...instance, roleId: 'role', companyId: 'company' };
  for (const [method, target] of [['occupancy.capacity', instance], ['occupancy.capabilities', role]] as const) {
    expect(catalog[method].cli).toEqual(method.split('.'));
    expect(sessionTarget({ protocolMajor: 1, commandId: 'q', method, target, params: {} }, JSON.stringify(role)).companyId).toBe(role.companyId);
  }
});
