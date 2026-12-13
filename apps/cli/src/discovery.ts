import { localFailure } from '@rawdesk/device-transport/local';
import { exactBuiltins, oneLineSummary, rankTools, toolDescription, sessionTool, type MethodBranch } from '@rawdesk/device-transport/tool-schema';
import { catalog } from './tool.js';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as accounting } from '@rawdesk/contracts/accounting/validate';
import { getValidator as round } from '@rawdesk/contracts/round/validate';
import { getValidator as owner } from '@rawdesk/contracts/owner/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import { getValidator as intervention } from '@rawdesk/contracts/intervention/validate';
import { getValidator as original } from '@rawdesk/contracts/original/validate';
import { getValidator as approval } from '@rawdesk/contracts/approval/validate';
import { getValidator as collaboration } from '@rawdesk/contracts/collaboration/validate';
import { getValidator as organization } from '@rawdesk/contracts/organization/validate';
import { getValidator as harness } from '@rawdesk/contracts/harness/validate';

const validators = [devices, harness, base, accounting, round, owner, work, intervention, original, approval, collaboration, organization];

type Plugin = { name: string; pluginId: string; mcpName: string; description: string; inputSchema: unknown };

// This path is reached only after the authenticated tools.list query succeeds.
// Use the same role projection as MCP, including hidden owner-only fields.
function describe(method: string, fallback: string) {
  for (const get of validators) {
    const schema = get().schema as { $id: string; allOf: [unknown, { oneOf: MethodBranch[] }] };
    const branch = schema.allOf[1].oneOf.find(item => item.properties.method.const === method);
    if (!branch) continue;
    const { inputSchema, description, target } = sessionTool(branch, get, schema.$id, fallback);
    return { description, inputSchema, defaultTarget: target ?? null };
  }
  throw new Error('Missing role schema for ' + method);
}

export function discover(response: unknown, action: string, query: string | undefined, id: string) {
  if (!response || typeof response !== 'object' || !('tools' in response) || !Array.isArray(response.tools)) return response;
  const plugins = response.tools as Plugin[];
  const entries = Object.entries(catalog).flatMap(([method, op]) => {
    if (!(op.callers as readonly string[]).includes('role') || !op.cli || !op.mcp ||
        method === 'tools.list' || method === 'tools.call') return [];
    return [{ method, name: op.mcp, command: 'rawdesk ' + op.cli.join(' '), description: toolDescription(method, op.description) }];
  });
  if (action === 'list') return { ...response, builtins: entries.map(entry => entry.name) };
  const key = query!.trim().toLowerCase();
  const matches = (entry: { name: string; method: string; command: string }) =>
    [entry.name, entry.method, entry.command, entry.command.slice(8)].some(name => name.toLowerCase() === key);
  if (action === 'describe') {
    const entry = entries.find(matches);
    if (entry) return { ...entry, ...describe(entry.method, entry.description) };
    const plugin = plugins.find(tool => tool.mcpName.toLowerCase() === key);
    if (!plugin) throw localFailure('NOT_FOUND', id);
    return { ...plugin, command: 'rawdesk tools call', params: { pluginId: plugin.pluginId, name: plugin.name, input: {} } };
  }
  const exact = exactBuiltins(key, new Map(entries.map(tool => [tool.name, tool])));
  const hits = exact ?? rankTools([
    ...entries.map(tool => ({ tool, rawName: tool.method })),
    ...plugins.map(tool => ({ tool: { name: tool.mcpName, description: tool.description, command: 'rawdesk tools call' }, rawName: tool.name })),
  ], key).map(hit => hit.entry.tool);
  return { totalMatches: hits.length, tools: hits.slice(0, 5).map(tool =>
    ({ name: tool.name, command: tool.command, description: oneLineSummary(tool.description) })) };
}
