import { expect, it, onTestFinished } from 'vitest';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { toolServerVariable } from '@rawdesk/contracts/tool-servers';
import { setServerRows } from '@rawdesk/extensions/mcp-servers';
import { grantRef } from '@rawdesk/privacy/grant';
import { launchToolServers, recordLaunchedToolServers, roleToolServerStatus } from '../../src/execution/mcp-launch.js';
import { put } from '../../src/execution/wake.js';
import { business, ceo, editor, fixture, host } from '../support/world.js';

const github: ToolServer = { name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
  env: [{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', credentialRef: 'github' }, { name: 'GITHUB_HOST', text: 'github.com' }] };
const figma: ToolServer = { name: 'figma', transport: 'http', url: 'https://mcp.figma.com/mcp',
  headers: [{ name: 'Authorization', credentialRef: 'figma', prefix: 'Bearer ' }] };
const files: ToolServer = { name: 'files', transport: 'stdio', command: 'files-mcp' };

it('gives a launch only the chosen servers whose credentials the owner granted to the role there, named by variable', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const scope = business('a');
  f.write(tx => tx.apply({ rows: [github, figma, files].flatMap(server => setServerRows(tx, server)) }));
  const grant = (credentialRef: string, granted: boolean) => f.write(tx => put(tx, grantRef({ ...scope, execution: host, credentialRef }),
    { ...scope, execution: host, credentialRef, granted }));
  const chosen = ['figma', 'files', 'github', 'gone'];
  const launch = (carries = true, credentials: Record<string, string> = { github: 'GITHUB_TOKEN' }) =>
    f.write(tx => launchToolServers(tx, chosen, scope, host, carries, credentials));

  grant('github', true);
  grant('figma', false);
  const first = launch();
  // A name no longer in the list is not connected; the settings drop it when the server is removed.
  expect(first.servers).toEqual([
    { name: 'files', transport: 'stdio', command: 'files-mcp', args: [], env: [] },
    { name: 'github', transport: 'stdio', command: 'npx', args: github.args,
      env: [{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', variable: 'GITHUB_TOKEN' }, { name: 'GITHUB_HOST', text: 'github.com' }] },
  ]);
  expect(first.skipped).toEqual([{ name: 'figma', reason: 'credentialNotGranted', credentialRef: 'figma' }]);
  expect(first.credentials).toEqual({ github: 'GITHUB_TOKEN' });

  grant('figma', true);
  const second = launch();
  const variable = toolServerVariable('figma');
  expect(variable).toMatch(/^RAWDESK_MCP_[0-9A-F]{16}$/);
  expect(second.servers[0]).toEqual({ name: 'figma', transport: 'http', url: figma.url,
    headers: [{ name: 'Authorization', variable, prefix: 'Bearer ' }] });
  expect(second.credentials).toEqual({ github: 'GITHUB_TOKEN', figma: variable });
  expect(launch(false).skipped.map(row => [row.name, row.reason])).toEqual([['figma', 'noCredentials'], ['github', 'noCredentials']]);

  expect(f.write(tx => roleToolServerStatus(tx, 'editor', chosen))).toEqual({ roleId: 'editor', chosen });
  f.write(tx => tx.apply({ rows: recordLaunchedToolServers(tx, editor, first.servers, first.skipped) }));
  expect(f.write(tx => recordLaunchedToolServers(tx, editor, first.servers, first.skipped))).toEqual([]);
  // A role that never chose a server gets no record; one that drops all its servers gets an empty one.
  expect(f.write(tx => recordLaunchedToolServers(tx, ceo, [], []))).toEqual([]);
  expect(f.write(tx => recordLaunchedToolServers(tx, editor, [], []))).toHaveLength(1);
  expect(f.write(tx => roleToolServerStatus(tx, 'editor', ['files']))).toEqual({ roleId: 'editor', chosen: ['files'],
    connected: ['files', 'github'], skipped: [{ name: 'figma', reason: 'credentialNotGranted', credentialRef: 'figma' }] });
});
