import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { operations } from '@rawdesk/contracts/organization/operations';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { toolServerVariable } from '@rawdesk/contracts/tool-servers';
import { grantRef } from '@rawdesk/privacy/grant';
import { launchToolServers, mcpHandlers, mcpRegistry, recordLaunchedToolServers } from '../../src/execution/mcp-servers.js';
import { put } from '../../src/execution/wake.js';
import { readWorldView } from '../../src/runtime/world-views.js';
import { business, ceo, editor, fixture, host, owner, world } from '../support/world.js';

const github: ToolServer = { name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
  env: [{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', credentialRef: 'github' }, { name: 'GITHUB_HOST', text: 'github.com' }] };
const figma: ToolServer = { name: 'figma', transport: 'http', url: 'https://mcp.figma.com/mcp',
  headers: [{ name: 'Authorization', credentialRef: 'figma' }] };
const asRole = (role: RoleAddress): AuthenticatedCaller => ({ source: owner.source, principal: 'role', subjectId: role.roleId, sourceGeneration: 1 });

function registry() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  const handlers = mcpHandlers(f.db);
  const run = (method: keyof typeof handlers, params: Record<string, unknown>, target: object = world, caller: AuthenticatedCaller = owner) =>
    execute(f.writer, { protocolMajor: 1, commandId: randomUUID(), method, target, params } as never, caller, handlers[method] as never) as any;
  const list = () => f.write(tx => mcpRegistry(f.db, tx));
  return { f, run, list };
}

it('registers servers with secrets by credential name, and lets the owner and roles change and remove them', () => {
  const { f, run, list } = registry();
  expect(list()).toEqual({ servers: [], roles: [] });
  expect(run('mcp.setServer', { server: github, expectedVersion: 0 })).toMatchObject({ status: 'applied', result: { server: github, version: 1 } });
  expect(run('mcp.setServer', { server: figma, expectedVersion: 0 }, world, asRole(editor))).toMatchObject({ result: { version: 1 } });
  expect(run('mcp.setServer', { server: github, expectedVersion: 0 })).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'params.expectedVersion' } });
  const changed = { ...github, args: ['-y', '@modelcontextprotocol/server-github@1'] };
  expect(run('mcp.setServer', { server: changed, expectedVersion: 1 }, world, asRole(ceo))).toMatchObject({ result: { server: changed, version: 2 } });
  expect(list().servers).toEqual([{ server: figma, version: 1 }, { server: changed, version: 2 }]);
  expect(f.write(tx => readWorldView(f.db, tx, { request: { protocolMajor: 1, commandId: 'list', method: 'mcp.list', target: world, params: {} }, caller: owner } as never))).toEqual(list());

  expect(run('mcp.removeServer', { name: 'figma', expectedVersion: 2 })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(run('mcp.removeServer', { name: 'figma', expectedVersion: 1 })).toMatchObject({ result: { name: 'figma', roles: [] } });
  expect(run('mcp.removeServer', { name: 'figma', expectedVersion: 1 })).toMatchObject({ error: { code: 'NOT_FOUND', location: 'params.name' } });
  expect(list().servers.map(entry => entry.server.name)).toEqual(['github']);
  // A removed name registers again from expectedVersion 0, and its version keeps counting.
  expect(run('mcp.setServer', { server: figma, expectedVersion: 0 })).toMatchObject({ result: { version: 3 } });
});

it('lets each role choose servers from the registry, and drops a removed server from every role that used it', () => {
  const { f, run, list } = registry();
  run('mcp.setServer', { server: github, expectedVersion: 0 });
  run('mcp.setServer', { server: figma, expectedVersion: 0 });
  expect(run('mcp.select', { servers: ['github', 'figma'], expectedVersion: 0 }, editor, asRole(ceo)))
    .toMatchObject({ result: { roleId: 'editor', servers: ['figma', 'github'], version: 1 } });
  expect(run('mcp.select', { servers: ['github'], expectedVersion: 0 }, ceo)).toMatchObject({ result: { servers: ['github'], version: 1 } });
  expect(run('mcp.select', { servers: ['figma', 'github'], expectedVersion: 1 }, editor)).toMatchObject({ result: { version: 1 } });
  expect(run('mcp.select', { servers: ['notion'], expectedVersion: 1 }, editor)).toMatchObject({ error: { code: 'NOT_FOUND', location: 'params.servers[0]' } });
  expect(run('mcp.select', { servers: [], expectedVersion: 0 }, editor)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(run('mcp.select', { servers: [], expectedVersion: 0 }, { ...world, roleId: 'gone' })).toMatchObject({ error: { code: 'NOT_FOUND', location: 'target.roleId' } });
  expect(list().roles).toEqual([{ roleId: 'ceo', servers: ['github'], version: 1 }, { roleId: 'editor', servers: ['figma', 'github'], version: 1 }]);

  expect(run('mcp.removeServer', { name: 'github', expectedVersion: 1 })).toMatchObject({ result: { roles: ['ceo', 'editor'] } });
  expect(list().roles).toEqual([{ roleId: 'ceo', servers: [], version: 2 }, { roleId: 'editor', servers: ['figma'], version: 2 }]);
  // An archived role neither chooses nor shows, and cannot change the registry.
  f.db.prepare("UPDATE current_rows SET value_json=json_set(value_json,'$.archived',json('true')) WHERE domain='organization.role' AND id='editor'").run();
  expect(list().roles.map(row => row.roleId)).toEqual(['ceo']);
  expect(run('mcp.select', { servers: [], expectedVersion: 2 }, editor)).toMatchObject({ error: { code: 'NOT_FOUND' } });
  expect(run('mcp.setServer', { server: github, expectedVersion: 0 }, world, asRole(editor))).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
});

it('takes secrets only as credential names or plain text once per name, and keeps rawdesk for its own server', () => {
  const { run } = registry();
  const set = getValidator('#/definitions/SetToolServerParams');
  expect(set({ server: github, expectedVersion: 0 })).toBe(true);
  expect(set({ server: figma, expectedVersion: 0 })).toBe(true);
  for (const name of ['rawdesk', 'RawDesk', 'my.server', '-x', ''])
    expect(set({ server: { ...figma, name }, expectedVersion: 0 }), name).toBe(false);
  expect(set({ server: { ...github, env: [{ name: 'TOKEN', text: 'x', credentialRef: 'github' }] }, expectedVersion: 0 })).toBe(false);
  expect(set({ server: { ...github, env: [{ name: 'TOKEN' }] }, expectedVersion: 0 })).toBe(false);
  expect(set({ server: { ...github, env: [{ name: 'BAD-NAME', text: 'x' }] }, expectedVersion: 0 })).toBe(false);
  expect(set({ server: { ...figma, url: 'file:///etc/passwd' }, expectedVersion: 0 })).toBe(false);
  expect(set({ server: { ...figma, command: 'sh' }, expectedVersion: 0 })).toBe(false);
  expect(run('mcp.setServer', { server: { ...github, env: [{ name: 'A', text: '1' }, { name: 'A', credentialRef: 'github' }] }, expectedVersion: 0 }))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.server.env[1]' } });
  expect(run('mcp.setServer', { server: { ...figma, headers: [{ name: 'Authorization', text: 'x' }, { name: 'authorization', credentialRef: 'figma' }] }, expectedVersion: 0 }))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.server.headers[1]' } });
  expect(run('mcp.setServer', { server: { ...github, env: [{ name: 'A', text: '1' }, { name: 'a', text: '2' }] }, expectedVersion: 0 }))
    .toMatchObject({ status: 'applied' });
  // The owner and roles both reach the list, the changes and the choices.
  for (const method of ['mcp.list', 'mcp.setServer', 'mcp.removeServer', 'mcp.select'])
    expect((operations as Record<string, { callers: readonly string[] }>)[method]?.callers, method).toEqual(['owner', 'role']);
});

it('gives a launch only the chosen servers whose credentials the owner granted to the role there, named by variable', () => {
  const { f, run } = registry();
  const scope = business('a');
  run('mcp.setServer', { server: github, expectedVersion: 0 });
  run('mcp.setServer', { server: { ...figma, headers: [{ name: 'Authorization', credentialRef: 'figma', prefix: 'Bearer ' }] }, expectedVersion: 0 });
  run('mcp.setServer', { server: { name: 'files', transport: 'stdio', command: 'files-mcp' }, expectedVersion: 0 });
  run('mcp.select', { servers: ['figma', 'files', 'github'], expectedVersion: 0 }, editor);
  const grant = (credentialRef: string, granted: boolean) => f.write(tx => put(tx, grantRef({ ...scope, execution: host, credentialRef }),
    { ...scope, execution: host, credentialRef, granted }));
  const launch = (carries = true, credentials: Record<string, string> = { github: 'GITHUB_TOKEN' }) =>
    f.write(tx => launchToolServers(tx, editor, scope, host, carries, credentials));

  grant('github', true);
  grant('figma', false);
  const first = launch();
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
  // Nothing in the launch carries a value.
  expect(JSON.stringify(second)).not.toMatch(/ghp_|Bearer [^"]/);

  f.write(tx => tx.apply({ rows: recordLaunchedToolServers(tx, editor, first.servers, first.skipped) }));
  expect(f.write(tx => recordLaunchedToolServers(tx, editor, first.servers, first.skipped))).toEqual([]);
  expect(f.write(tx => mcpRegistry(f.db, tx)).roles).toEqual([{ roleId: 'editor', servers: ['figma', 'files', 'github'], version: 1,
    connected: ['files', 'github'], skipped: [{ name: 'figma', reason: 'credentialNotGranted', credentialRef: 'figma' }] }]);
});

