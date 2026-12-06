import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { expect, it, vi } from 'vitest';
import { runToolCli, sessionTarget } from '../../../src/tool.js';

it('connects the scoped CLI to the local instance and carries the selected holder inside the company envelope', async () => {
  const local = { deviceId: 'local', instanceId: 'station' }, remote = { deviceId: 'other', instanceId: 'holder' };
  const company = { ...local, companyId: 'studio' };
  const env = { RAWDESK_SESSION_TOKEN: 'fixture', RAWDESK_ROLE: JSON.stringify({ ...company, roleId: 'editor' }) };
  const params = { under: { holder: remote, rootId: 'drafts', relativePath: '.' }, query: 'revision', match: 'name' };
  const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const call = vi.fn(async (inner: WireCommandEnvelope) => ({
    method: 'session.query', target: sessionTarget(inner, env.RAWDESK_ROLE), params: { command: inner },
  }));
  const connect = vi.fn(async () => ({ instance: local, call }));
  try {
    const args = ['--instance', local.instanceId, '--target', JSON.stringify(remote), '--command-id', 'find-1'];
    expect(await runToolCli(connect, ['workspaces', 'find', ...args, '--params', JSON.stringify(params)], env)).toEqual({
      method: 'session.query', target: company,
      params: { command: { protocolMajor: 1, method: 'workspaces.find', commandId: 'find-1', target: remote, params } },
    });
    expect(connect).toHaveBeenCalledWith('station', 'fixture');
    await expect(runToolCli(connect, ['organization', 'read', ...args], env))
      .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
    expect(connect).toHaveBeenCalledTimes(1);
  } finally { stdout.mockRestore(); stderr.mockRestore(); }
});
