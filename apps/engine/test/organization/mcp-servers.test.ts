import { expect, it } from 'vitest';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { operations } from '@rawdesk/contracts/organization/operations';
import type { SystemMessagePage } from '@rawdesk/contracts/owner';
import { worldMutations } from '../../src/execution/world-commands.js';
import { groups } from '../../src/runtime/readers.js';
import { worldProof } from './world-fixture.js';

const github: ToolServer = { name: 'github', transport: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'],
  env: [{ name: 'GITHUB_PERSONAL_ACCESS_TOKEN', credentialRef: 'github' }, { name: 'GITHUB_HOST', text: 'github.com' }] };
const figma: ToolServer = { name: 'figma', transport: 'http', url: 'https://mcp.figma.com/mcp',
  headers: [{ name: 'Authorization', credentialRef: 'figma' }] };

function mcpWorld() {
  const f = worldProof();
  const mutations = worldMutations(f.database, f.handler, caller => caller.principal === 'owner');
  const valid = groups.find(group => Object.hasOwn(group.operations, 'mcp.setServer'))!.getValidator();
  const run = (method: 'mcp.setServer' | 'mcp.removeServer', params: Record<string, unknown>, expectedVersion: number,
    caller: AuthenticatedCaller = f.owner) => {
    const wire = f.request(method, params, expectedVersion);
    expect(valid(wire), JSON.stringify(valid.errors)).toBe(true);
    return f.write(wire, caller, mutations[method]) as any;
  };
  const list = async () => (await f.query(f.request('mcp.list', {}))) as { servers: { server: ToolServer; version: number }[] };
  const role = async (key: string) => (await f.roster())!.structure!.objects.find(object => object.subject.id === f.roleIdOf(key))!;
  const choose = async (key: string, mcpServers: string[], caller: AuthenticatedCaller = f.owner) => {
    const { subject, version, settings } = await role(key);
    return f.write(f.request('organization.reviseSettings', { subject, settings: { ...settings, mcpServers } }, version), caller) as any;
  };
  return { f, valid, run, list, role, choose };
}

it('registers servers with expectedVersion on the envelope, and lets the owner and live roles change and remove them', async () => {
  const { f, valid, run, list } = mcpWorld();
  expect(await list()).toEqual({ servers: [] });
  expect(run('mcp.setServer', { server: github }, 0)).toMatchObject({ status: 'applied', result: { server: github, version: 1 } });
  expect(run('mcp.setServer', { server: figma }, 0, f.caller('pm'))).toMatchObject({ result: { version: 1 } });
  expect(run('mcp.setServer', { server: github }, 0)).toMatchObject({ error: { code: 'WRITE_CONFLICT', location: 'expectedVersion' } });
  const changed = { ...github, args: ['-y', '@modelcontextprotocol/server-github@1'] };
  expect(run('mcp.setServer', { server: changed }, 1, f.caller('leader'))).toMatchObject({ result: { server: changed, version: 2 } });
  expect(await list()).toEqual({ servers: [{ server: figma, version: 1 }, { server: changed, version: 2 }] });
  // The version goes on the envelope, not in params, and a change has to name it.
  expect(valid(f.request('mcp.setServer', { server: github }))).toBe(false);
  expect(valid(f.request('mcp.setServer', { server: github, expectedVersion: 2 }, 2))).toBe(false);

  expect(run('mcp.removeServer', { name: 'figma' }, 2)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(run('mcp.removeServer', { name: 'figma' }, 1)).toMatchObject({ result: { name: 'figma', roles: [] } });
  expect(run('mcp.removeServer', { name: 'figma' }, 0)).toMatchObject({ error: { code: 'NOT_FOUND', location: 'params.name' } });
  expect((await list()).servers.map(entry => entry.server.name)).toEqual(['github']);
  // A removed name is new again.
  expect(run('mcp.setServer', { server: figma }, 0)).toMatchObject({ result: { version: 1 } });
  for (const method of ['mcp.list', 'mcp.setServer', 'mcp.removeServer'])
    expect((operations as Record<string, { callers: readonly string[] }>)[method]?.callers, method).toEqual(['owner', 'role']);
});

it('lets each role choose servers in its settings, and drops a removed server from every role that chose it', async () => {
  const { f, run, role, choose } = mcpWorld();
  run('mcp.setServer', { server: github }, 0);
  run('mcp.setServer', { server: figma }, 0);
  const pm = f.caller('pm');
  expect(await choose('worker', ['github', 'figma'], pm)).toMatchObject({ status: 'applied', result: { changedFields: ['settings.mcpServers'] } });
  expect(await choose('leader', ['github'])).toMatchObject({ status: 'applied' });
  expect(await choose('pm', ['notion'])).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.settings.mcpServers' } });
  const worker = (await role('worker')).version;

  const removed = run('mcp.removeServer', { name: 'github' }, 1);
  expect(removed).toMatchObject({ result: { name: 'github', roles: [f.roleIdOf('leader'), f.roleIdOf('worker')].sort() } });
  expect((await role('worker')).settings).toMatchObject({ mcpServers: ['figma'] });
  expect((await role('leader')).settings).toMatchObject({ mcpServers: [] });
  // Each role keeps the change as a revision the owner can read and restore, and the owner gets one notice naming both.
  expect(await f.query(f.request('revisions.read', { subject: (await role('worker')).subject, version: worker }))).toMatchObject({
    state: { settings: { mcpServers: ['github', 'figma'] } } });
  expect(await f.query(f.request('revisions.read', { subject: (await role('worker')).subject, version: worker + 1 }))).toMatchObject({
    summary: { previousVersion: worker, changedFields: ['settings.mcpServers'] } });
  const notices = (await f.query(f.request('system.messages', {})) as SystemMessagePage).messages;
  expect(notices.at(-1)!.body).toBe('老板更新了岗位「组织统筹」、「执行专员」的MCP 工具。');

  // An archived role cannot change the list, and a removal still clears its settings.
  const leader = f.caller('leader');
  const { subject, version } = await role('leader');
  await choose('leader', ['figma']);
  expect(f.write(f.request('organization.archive', { subject }, version + 1))).toMatchObject({ status: 'applied' });
  expect(run('mcp.setServer', { server: github }, 0, leader)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(run('mcp.removeServer', { name: 'figma' }, 1)).toMatchObject({ result: { roles: [f.roleIdOf('leader'), f.roleIdOf('worker')].sort() } });
  expect((await role('leader')).settings).toMatchObject({ mcpServers: [] });
});

it('takes secrets only as credential names, never in the URL, once per name, and keeps rawdesk for its own server', () => {
  const { valid, run, f } = mcpWorld();
  const set = (server: unknown) => valid(f.request('mcp.setServer', { server }, 0));
  for (const name of ['rawdesk', 'RawDesk', 'my.server', '-x', '']) expect(set({ ...figma, name }), name).toBe(false);
  expect(set({ ...github, env: [{ name: 'TOKEN', text: 'x', credentialRef: 'github' }] })).toBe(false);
  expect(set({ ...github, env: [{ name: 'TOKEN' }] })).toBe(false);
  expect(set({ ...figma, url: 'file:///etc/passwd' })).toBe(false);
  expect(run('mcp.setServer', { server: { ...github, env: [{ name: 'A', text: '1' }, { name: 'A', credentialRef: 'github' }] } }, 0))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.server.env[1]' } });
  expect(run('mcp.setServer', { server: { ...figma, headers: [{ name: 'Authorization', text: 'x' }, { name: 'authorization', credentialRef: 'figma' }] } }, 0))
    .toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.server.headers[1]' } });
  for (const [url, location] of [['https://me:pw@mcp.example.com/mcp', 'userinfo'], ['https://mcp.example.com/mcp?api_key=s3cret', 'query.api_key'],
    ['https://mcp.example.com/mcp?region=eu&access-token=s3cret', 'query.access-token'], ['https://mcp.example.com/mcp?X-Amz-Signature=abc', 'query.X-Amz-Signature']])
    expect(run('mcp.setServer', { server: { ...figma, url } }, 0), url).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.server.url.' + location } });
  expect(run('mcp.setServer', { server: { ...figma, url: 'https://mcp.example.com/mcp?region=eu&version=2' } }, 0)).toMatchObject({ status: 'applied' });
});


it('shows a role which of its chosen servers its latest launch connected, to the owner and roles, and not for an archived role', async () => {
  const { f, run, role, choose } = mcpWorld();
  run('mcp.setServer', { server: github }, 0);
  await choose('worker', ['github']);
  const status = (key: string, caller: AuthenticatedCaller = f.owner) =>
    f.query({ ...f.request('mcp.roleStatus', {}), target: { ...f.world, roleId: f.roleIdOf(key) } }, caller);
  // Before its first launch a role has only its choice.
  expect(await status('worker')).toEqual({ roleId: f.roleIdOf('worker'), chosen: ['github'] });
  expect(await status('worker', f.caller('pm'))).toEqual({ roleId: f.roleIdOf('worker'), chosen: ['github'] });
  const { subject, version } = await role('worker');
  expect(f.write(f.request('organization.archive', { subject }, version))).toMatchObject({ status: 'applied' });
  await expect(status('worker')).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });
});

it('sends a header prefix such as Bearer only before a credential', () => {
  const { valid, f } = mcpWorld();
  const header = (value: Record<string, unknown>) =>
    valid(f.request('mcp.setServer', { server: { ...figma, headers: [{ name: 'Authorization', ...value }] } }, 0));
  expect(header({ credentialRef: 'figma', prefix: 'Bearer ' })).toBe(true);
  expect(header({ text: 'x', prefix: 'Bearer ' })).toBe(false);
});
