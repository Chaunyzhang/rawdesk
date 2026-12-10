import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { getValidator as devicesValidator } from '@rawdesk/contracts/devices/validate';
import { getValidator as harnessValidator } from '@rawdesk/contracts/harness/validate';
import { catalog, cliInstanceAddress, managedToolEnvironment, runToolCli, sessionExecutionMode } from '../../src/tool.js';

it('uses only the holder-selected Windows search path for an unlisted tool', () => {
  const env = { Path: 'wrappers', pAtH: 'other wrappers', PATH: 'old', PATHEXT: '.EXE' };
  expect(managedToolEnvironment(env, 'real git', 'win32')).toEqual({ PATH: 'real git', PATHEXT: '.EXE' });
  expect(managedToolEnvironment(env, undefined, 'win32')).toEqual({ PATHEXT: '.EXE' });
  expect(managedToolEnvironment(env, undefined, 'linux')).toEqual({ Path: 'wrappers', pAtH: 'other wrappers', PATHEXT: '.EXE' });
  expect(env.PATH).toBe('old');
});

it('reports an offline instance to device queries and scoped commands when its local identity is missing', () => {
  const instanceRoot = mkdtempSync(join(tmpdir(), 'fxb-cli-'));
  const instanceId = basename(instanceRoot), endpoint = { instanceRoot, instanceId };
  const instance = { instanceId, deviceId: 'executor' };
  try {
    writeFileSync(join(instanceRoot, 'instance-config.json'), JSON.stringify({ address: instance, kind: 'test', mode: 'executor' }));
    expect(() => cliInstanceAddress(endpoint, 'query')).toThrow(expect.objectContaining({
      error: expect.objectContaining({ code: 'HOST_OFFLINE', correlationId: 'query' }),
    }));
    expect(() => sessionExecutionMode(endpoint)).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'HOST_OFFLINE' }) }));
    writeFileSync(join(instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: 'local-test' }));
    expect(sessionExecutionMode(endpoint)).toBe('executor');
    expect(cliInstanceAddress(endpoint)).toEqual(instance);
  } finally { rmSync(instanceRoot, { recursive: true, force: true }); }
});

it('validates and routes occupancy replace, select-agent and reset through the CLI tool catalog', async () => {
  const instance = { deviceId: 'mac', instanceId: 'i1' };
  const target = { ...instance, worldId: 'studio', roleId: 'editor' };
  const scope = { scope: 'world', worldId: 'studio' };
  const env = { RAWDESK_SESSION_TOKEN: 'secret-token' };
  const sent: Array<{ method: string; params: Record<string, unknown>; expectedVersion?: number }> = [];
  const connect = async () => ({
    instance,
    async call(command: { method: string; params: Record<string, unknown>; expectedVersion?: number }) {
      sent.push({ method: command.method, params: command.params, ...(command.expectedVersion !== undefined && { expectedVersion: command.expectedVersion }) });
      return { status: 'applied' };
    },
  });

  await runToolCli(connect, ['occupancy', 'replace', '--instance', 'i1', '--target', JSON.stringify(target),
    '--params', JSON.stringify({ occupancyGeneration: 1, selection: { accountRef: 'acc-b' }, carryContext: true })], env);
  await runToolCli(connect, ['occupancy', 'select-agent', '--instance', 'i1', '--target', JSON.stringify(target),
    '--expected-version', '2', '--params', JSON.stringify({ agent: { driverId: 'codex', execution: instance }, scope, occupancyGeneration: 2, carryContext: false })], env);
  await runToolCli(connect, ['occupancy', 'reset', '--instance', 'i1', '--target', JSON.stringify(target),
    '--params', JSON.stringify({ occupancyGeneration: 3 })], env);

  expect(sent).toEqual([
    { method: 'occupancy.replace', params: { occupancyGeneration: 1, selection: { accountRef: 'acc-b' }, carryContext: true } },
    { method: 'occupancy.selectAgent', expectedVersion: 2, params: { agent: { driverId: 'codex', execution: instance }, scope, occupancyGeneration: 2, carryContext: false } },
    { method: 'occupancy.reset', params: { occupancyGeneration: 3 } },
  ]);

  expect(catalog['occupancy.replace'].cli).toEqual(['occupancy', 'replace']);
  expect(catalog['occupancy.selectAgent'].cli).toEqual(['occupancy', 'select-agent']);
  expect(catalog['occupancy.reset'].cli).toEqual(['occupancy', 'reset']);

  const validateReplace = devicesValidator('#');
  const validateHarness = harnessValidator('#');
  expect(validateReplace({ protocolMajor: 1, commandId: 'r1', method: 'occupancy.replace', target, params: sent[0]!.params })).toBe(true);
  expect(validateReplace({ protocolMajor: 1, commandId: 'r-false', method: 'occupancy.replace', target, params: { ...sent[0]!.params, carryContext: false } })).toBe(true);
  expect(validateReplace({ protocolMajor: 1, commandId: 'r-miss', method: 'occupancy.replace', target, params: { occupancyGeneration: 1, selection: { accountRef: 'acc-b' } } })).toBe(false);
  expect(validateReplace({ protocolMajor: 1, commandId: 'r-str', method: 'occupancy.replace', target, params: { ...sent[0]!.params, carryContext: 'true' } })).toBe(false);
  expect(validateHarness({ protocolMajor: 1, commandId: 's1', method: 'occupancy.selectAgent', target, expectedVersion: 2, params: sent[1]!.params })).toBe(true);
  expect(validateHarness({ protocolMajor: 1, commandId: 's-keep', method: 'occupancy.selectAgent', target, expectedVersion: 2, params: { agent: { driverId: 'codex', execution: instance }, scope, occupancyGeneration: 2, model: 'm2' } })).toBe(true);
  expect(validateHarness({ protocolMajor: 1, commandId: 'x1', method: 'occupancy.reset', target, params: sent[2]!.params })).toBe(true);
  for (const oldMode of ['carry', 'summary', 'clear']) {
    expect(validateReplace({ protocolMajor: 1, commandId: 'r-old', method: 'occupancy.replace', target, params: { occupancyGeneration: 1, selection: { accountRef: 'acc-b' }, mode: oldMode } })).toBe(false);
    expect(validateHarness({ protocolMajor: 1, commandId: 's-old', method: 'occupancy.selectAgent', target, expectedVersion: 2, params: { agent: { driverId: 'codex', execution: instance }, scope, occupancyGeneration: 2, mode: oldMode } })).toBe(false);
  }
});
