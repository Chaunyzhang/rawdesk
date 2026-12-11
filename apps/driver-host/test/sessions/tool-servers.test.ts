import { expect, it } from 'vitest';
import { launchableToolServers, type LaunchToolServer } from '@rawdesk/contracts/tool-servers';
import { claudeToolServers } from '@rawdesk/driver-claude/sdk';
import { codexToolServers } from '@rawdesk/driver-codex/app-server';
import { agyToolServers } from '@rawdesk/driver-agy/capabilities';
it('drops a server whose credential did not reach the process, and writes values the way each Agent takes them', () => {
  const servers: LaunchToolServer[] = [
    { name: 'github', transport: 'stdio', command: 'npx', args: ['-y'], env: [{ name: 'TOKEN', variable: 'RAWDESK_MCP_A' }, { name: 'HOST', text: 'h' }] },
    { name: 'figma', transport: 'http', url: 'https://x/mcp', headers: [{ name: 'Authorization', variable: 'RAWDESK_MCP_B', prefix: 'Bearer ' }] },
  ];
  const environment = { RAWDESK_MCP_A: 'ghp_secret' };
  expect(launchableToolServers(servers, environment)).toEqual({ ready: [servers[0]], missing: ['figma'] });
  // Claude takes --mcp-config in argv, so only the variable goes there.
  const claude = claudeToolServers(servers, { ...environment, RAWDESK_MCP_B: 'figd_secret' });
  expect(claude).toEqual({
    github: { type: 'stdio', command: 'npx', args: ['-y'], env: { TOKEN: '${RAWDESK_MCP_A}', HOST: 'h' } },
    figma: { type: 'http', url: 'https://x/mcp', headers: { Authorization: 'Bearer ${RAWDESK_MCP_B}' } },
  });
  expect(JSON.stringify(claude)).not.toContain('secret');
  // agy and Codex take their config on standard input, with the values.
  expect(agyToolServers(servers, environment)).toEqual([
    { name: 'github', command: 'npx', args: ['-y'], env: [{ name: 'TOKEN', value: 'ghp_secret' }, { name: 'HOST', value: 'h' }] }]);
  expect(agyToolServers(servers, { ...environment, RAWDESK_MCP_B: 'figd_secret' })[1]).toEqual(
    { name: 'figma', type: 'http', url: 'https://x/mcp', headers: [{ name: 'Authorization', value: 'Bearer figd_secret' }] });
  expect(codexToolServers(servers, { ...environment, RAWDESK_MCP_B: 'figd_secret' })).toEqual({
    'mcp_servers.github': { command: 'npx', args: ['-y'], env: { TOKEN: 'ghp_secret', HOST: 'h' }, enabled: true },
    'mcp_servers.figma': { url: 'https://x/mcp', http_headers: { Authorization: 'Bearer figd_secret' }, enabled: true },
  });
});
