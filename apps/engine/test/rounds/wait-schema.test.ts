import { createRequire } from 'node:module';
import { expect, it } from 'vitest';
import { createSessionTools } from '../../src/mcp/server.js';
import { publicGroups } from '../../src/runtime/operation-groups.js';

it('publishes a self-contained MCP schema for nested wait conditions', () => {
  const tools = createSessionTools(publicGroups, new Map([['wakeups.wait', async () => undefined]]));
  const advertised = tools.tools.find(tool => tool.name === 'wakeups_wait')!;
  const Ajv = createRequire(import.meta.resolve('@rawdesk/contracts/base'))('ajv');
  const validate = new Ajv({ strict: false }).compile(advertised.inputSchema);
  const wait = (atMs: unknown) => ({ params: { waitId: 'meeting', scope: { scope: 'world', worldId: 'c' },
    condition: { kind: 'allOf', conditions: [{ kind: 'anyOf', conditions: [{ kind: 'deadline', atMs }] }] } } });
  expect(validate(wait(10))).toBe(true);
  expect(validate(wait('tomorrow'))).toBe(false);
});

it('limits assignment filters to the appropriate wait leaves', () => {
  const tools = createSessionTools(publicGroups, new Map([['wakeups.wait', async () => undefined]]));
  const advertised = tools.tools.find(tool => tool.name === 'wakeups_wait')!;
  const Ajv = createRequire(import.meta.resolve('@rawdesk/contracts/base'))('ajv');
  const validate = new Ajv({ strict: false }).compile(advertised.inputSchema);
  const valid = (condition: object) => validate({ params: { waitId: 'work', scope: { scope: 'world', worldId: 'c' }, condition } });
  const work = { kind: 'delivery', assignmentId: 'a', afterCommitSequence: 1 };
  expect(valid(work)).toBe(true);
  expect(valid({ ...work, kind: 'acceptance', deliveryId: 'd' })).toBe(true);
  expect(valid({ ...work, deliveryId: 'd' })).toBe(false);
  expect(valid({ ...work, afterCommitSequence: -1 })).toBe(false);
  expect(valid({ kind: 'acceptance' })).toBe(false);
  expect(valid({ kind: 'deadline', atMs: 20, afterCommitSequence: 1 })).toBe(false);
});
