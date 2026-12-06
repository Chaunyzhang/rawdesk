import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it } from 'vitest';
import { cliInstanceAddress, managedToolEnvironment, sessionExecutionMode } from '../../../src/tool.js';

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
