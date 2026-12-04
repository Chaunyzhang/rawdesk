import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { createSessionTools } from '../../../src/mcp/server.js';
import { publicGroups } from '../../../src/runtime/operation-groups.js';

it('publishes a self-contained MCP schema for nested wait conditions', () => {
  const tools = createSessionTools(publicGroups, new Map([['wakeups.wait', async () => undefined]]));
  const advertised = tools.tools.find(tool => tool.name === 'wakeups_wait')!;
  const Ajv = createRequire(import.meta.resolve('@rawdesk/contracts/base'))('ajv');
  const validate = new Ajv({ strict: false }).compile(advertised.inputSchema);
  const target = { deviceId: 'd', instanceId: 'i', companyId: 'c', roleId: 'ceo' };
  const wait = (atMs: unknown) => ({ target, params: { waitId: 'meeting', scope: { scope: 'company', companyId: 'c' },
    condition: { kind: 'allOf', conditions: [{ kind: 'anyOf', conditions: [{ kind: 'deadline', atMs }] }] } } });
  expect(validate(wait(10))).toBe(true);
  expect(validate(wait('tomorrow'))).toBe(false);
});
