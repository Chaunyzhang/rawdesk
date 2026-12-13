import { expect, it, vi } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';
import { createSessionTools, sessionHttpReply } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';

const execution = { deviceId: 'host', instanceId: 'engine' };
const target = { ...execution, worldId: 'a'.repeat(64) };
const role = { ...target, roleId: 'raw' };
const session: SessionToken = { role, execution, sessionId: 's', occupancyGeneration: 1, scope: 'world',
  worldId: target.worldId, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest', revoked: false };
const asset = { scope: { scope: 'world', worldId: target.worldId },
  version: { holder: execution, artifactId: 'report.csv', version: 1, digest: 'b'.repeat(64) } };
const params = { assignmentId: 'job' };

function harness() {
  const run = vi.fn(async (wire: WireCommandEnvelope) => wire);
  const methods = ['assignments.read', 'assignments.claim', 'artifacts.read', 'occupancy.status', 'tools.call'];
  const tools = createSessionTools(groups, new Map(methods.map(method => [method, run])), {
    list: () => [],
    findByMcpName: name => name === 'plugin_echo' ? { pluginId: 'plugin', name: 'echo' } : undefined,
  });
  async function call(input: object) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'tools_call', arguments: input } });
    const bytesBase64 = Buffer.from('POST /fixture HTTP/1.1\r\n\r\n' + body).toString('base64');
    const response = await sessionHttpReply(tools, { bytesBase64, commandId: 'rpc' }, () => session);
    const reply = JSON.parse(Buffer.from(response, 'base64').toString().split('\r\n\r\n')[1]!);
    expect(reply.error).toBeUndefined();
    return { failed: reply.result.isError, value: JSON.parse(reply.result.content[0].text) };
  }
  return { call, run };
}

it('passes flat and legacy writes through the same command, including caller ID and version', async () => {
  const { call } = harness();
  const name = 'assignments_claim';
  const input = { params, expectedVersion: 1, commandId: 'claim' };
  const flat = await call({ name, ...input, fullResult: true });
  expect(flat).toEqual({ failed: false, value: { ...input, target: role, method: 'assignments.claim', protocolMajor: 1 } });
  expect(await call({ name, arguments: input })).toEqual(flat);
});

it('repairs only one misplaced read wrapper and preserves all addresses, path mode and full results', async () => {
  const { call } = harness();
  for (const mode of [undefined, 'path']) {
    const options = { name: 'artifacts_read', fullResult: !!mode };
    const args = { params: { asset, mode } };
    const flat = await call({ ...options, ...args });
    expect(flat).toMatchObject({ failed: false, value: { target, method: 'artifacts.read', params: { asset } } });
    expect(flat.value.params.mode).toBe(mode);
    expect(await call({ ...options, arguments: { target, arguments: args } })).toEqual(flat);
  }
  for (const address of [target, role]) {
    const options = { name: 'assignments_read', target: address, fullResult: true, waitMs: 0 };
    const flat = await call({ ...options, params });
    expect(flat).toEqual({ failed: false, value: { target: address, method: 'assignments.read', protocolMajor: 1, commandId: 'rpc', params } });
    expect(await call({ ...options, arguments: { params } })).toEqual(flat);
  }
});

it('never drops a forbidden, foreign or malformed target to use the session default', async () => {
  const { call, run } = harness();
  const read = (address: object) => call({ name: 'artifacts_read', arguments: { target: address, arguments: { params: { asset } } } });
  expect(await read(role)).toMatchObject({ failed: true, value: { error: { location: '/target/roleId' }, hint: expect.stringContaining('target.roleId') } });
  expect(await read({ ...target, worldId: 'other' })).toMatchObject({ failed: true, value: { error: { code: 'ACCESS_DENIED' } } });
  expect(await read({ ...target, instanceId: 'other' })).toMatchObject({ failed: true, value: { error: { code: 'INSTANCE_MISMATCH' } } });
  expect(await read({ ...target, deviceId: '' })).toMatchObject({ failed: true, value: { error: { location: '/target/deviceId' } } });
  expect(run).not.toHaveBeenCalled();
});

it('refuses ambiguous, recursive and unknown fields before dispatch and reports their JSON pointers', async () => {
  const { call, run } = harness();
  const name = 'assignments_read';
  for (const [input, location] of [
    [{ name, params, arguments: { params } }, '/params'],
    [{ name, target, arguments: { target: role, params } }, '/arguments/target'],
    [{ name, commandId: 'a', arguments: { commandId: 'b', params } }, '/arguments/commandId'],
    [{ name, arguments: { target, garbage: true, arguments: { params } } }, '/arguments/garbage'],
    [{ name, arguments: { target, arguments: { params, 'a/b~': true } } }, '/arguments/arguments/a~1b~0'],
    [{ name, arguments: { target, arguments: { arguments: { params } } } }, '/arguments/arguments/arguments'],
    [{ name, params, typo: true }, '/typo'],
    [{ name, target, arguments: { params: { ...params, typo: true } } }, '/params/typo'],
    [{ name, params, waitMs: 30001 }, '/waitMs'],
    [{ name: 'tools_call', arguments: { name, params } }, '/name'],
    [{ name: 'assignments_claim', target: role, arguments: { params, expectedVersion: 1 } }, '/arguments'],
    [{ name: 'assignments_claim', arguments: { target: role, arguments: { params, expectedVersion: 1 } } }, '/arguments/arguments'],
    [{ name: 'occupancy_status', target: role, arguments: { params: {} } }, '/arguments'],
  ] as const) {
    expect(await call(input)).toMatchObject({ failed: true, value: { error: { code: 'INVALID_ARGUMENT', location }, hint: expect.any(String) } });
  }
  expect(run).not.toHaveBeenCalled();
});

it('keeps plugin arguments opaque and rejects outer built-in fields on plugins', async () => {
  const { call, run } = harness();
  const name = 'plugin_echo';
  const input = { commandId: 'inner', target, arguments: { params }, fullResult: true };
  expect(await call({ name, commandId: 'outer', arguments: input })).toEqual({ failed: false, value: {
    method: 'tools.call', commandId: 'outer', protocolMajor: 1, target, params: { pluginId: 'plugin', name: 'echo', input },
  } });
  expect(await call({ name, target, arguments: input })).toMatchObject({ failed: true, value: { error: { location: '/target' } } });
  expect(run).toHaveBeenCalledTimes(1);
});
