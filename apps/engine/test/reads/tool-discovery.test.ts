import { expect, it, vi } from 'vitest';
import { createSessionTools } from '../../src/mcp/server.js';
import { groups } from '../../src/runtime/readers.js';

function setup() {
  const plugin = { pluginId: 'p', name: 'check', mcpName: 'plugin_check', description: '插件核对',
    inputSchema: { type: 'object', description: '保留插件说明' } };
  const list = vi.fn(() => [plugin]);
  const tools = createSessionTools(groups, new Map(['assignments.read', 'artifacts.read',
    'assignments.claim', 'artifacts.register', 'assignments.deliver', 'tools.call'].map(method => [method, async () => ({})])),
  { list, findByMcpName: () => undefined });
  return { tools, list, plugin };
}

it('answers explicit built-in names in order without scanning plugins or descriptions for extra hits', () => {
  const { tools, list } = setup();
  const { tools: hits, totalMatches } = tools.search('assignments_read artifacts_read，assignments_read assignments_claim', 2);
  expect(hits.map(tool => tool.name)).toEqual(['assignments_read', 'artifacts_read']);
  expect(totalMatches).toBe(3);
  expect(hits[0]!.description).toContain('params.assignmentId');
  expect(hits[1]!.description).toContain('mode="path"');
  expect(tools.describeMany(['artifacts_read']).tools[0]!.inputSchema).toHaveProperty('properties.params');
  expect(list).not.toHaveBeenCalled();
  expect(tools.search('登记', 5).tools[0]!.name).toBe('artifacts_register');
  expect(tools.search('plugin_check assignments_read', 5).tools.map(t => t.name))
    .toEqual(expect.arrayContaining(['assignments_read', 'plugin_check']));
});

it('resolves missing names and plugins against one fresh inventory per description request', () => {
  const { tools, list, plugin } = setup();
  const names = ['plugin_check', 'missing', 'assignments_claim', 'other'];
  const first = tools.describeMany(names);
  expect(first.tools.map(t => t.name)).toEqual(['plugin_check', 'assignments_claim']);
  expect(first.tools[0]!.inputSchema).toEqual(plugin.inputSchema);
  expect(first.notFound).toEqual(['missing', 'other']);
  expect(list).toHaveBeenCalledTimes(1);
  list.mockReturnValue([]);
  expect(tools.describeMany(names).notFound).toEqual(['plugin_check', 'missing', 'other']);
  expect(list).toHaveBeenCalledTimes(2);
});

it('shows examples on demand, without bulk-loading schemas or adding to the frozen upfront catalog', () => {
  const { tools, list } = setup();
  expect(tools.search('assignments_read', 5).tools[0]?.tools_call)
    .toEqual({ name: 'assignments_read', params: { assignmentId: '<assignmentId>' } });
  expect(tools.search('assignments_read assignments_claim', 5).tools.every(t => !t.tools_call)).toBe(true);
  expect(tools.describe('assignments_claim')?.tools_call)
    .toEqual({ name: 'assignments_claim', params: { assignmentId: '<assignmentId>' }, expectedVersion: 1 });
  expect(tools.describe('artifacts_register')?.tools_call).toMatchObject({
    params: { assignmentId: '<assignmentId>', executionFile: { digest: '0'.repeat(64) } },
  });
  expect(tools.toolsForRole().every(t => !('tools_call' in t))).toBe(true);
  expect(list).not.toHaveBeenCalled();
});

it('never suggests an invalid plugin call, and uses the new schema after replacement', () => {
  const { tools, plugin } = setup();
  expect(tools.describe('plugin_check')?.tools_call).toEqual({ name: 'plugin_check', arguments: {} });
  plugin.inputSchema = { ...plugin.inputSchema, ...{
    required: ['key'], properties: { key: { type: 'string', pattern: '^fixed$' } },
  } };
  expect(tools.describe('plugin_check')).toMatchObject({ inputSchema: plugin.inputSchema });
  expect(tools.describe('plugin_check')?.tools_call).toBeUndefined();
});
