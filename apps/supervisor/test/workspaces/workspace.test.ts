import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Duplex } from 'node:stream';
import { hostDispatch } from '../../src/host-dispatch.js';
import { resolveWorkspace } from '../../src/start-tree.js';

it('resolves the registered root on its holder and rejects a symlink leaving that root', async () => {
  const instance = await mkdtemp(join(tmpdir(), 's2-4-holder-'));
  const holder = { deviceId: 'mac', instanceId: 'holder' };
  const workspace = { ownerDeviceId: holder.deviceId, rootId: 'office', relativePath: '.' };
  try {
    const localPath = join(instance, 'office');
    await mkdir(localPath);
    await writeFile(join(instance, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath }]));
    const entry = await stat(localPath, { bigint: true });
    const result = await resolveWorkspace(instance, holder, workspace);
    expect(result.workspaceIdentity).toEqual({ workspace, volumeId: String(entry.dev), fileId: String(entry.ino) });
    await symlink(instance, join(localPath, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(resolveWorkspace(instance, holder, { ...workspace, relativePath: 'link' })).rejects.toThrow('outside');
  } finally { await rm(instance, { recursive: true, force: true }); }
});

it('checks the registered root before dispatch, never exposing a local path or retaining a stale success', async () => {
  const instanceRoot = await mkdtemp(join(tmpdir(), 'rd-preflight-'));
  const local = { deviceId: 'mac', instanceId: 'holder' };
  const world = { ...local, worldId: 'world' };
  const localPath = join(instanceRoot, 'ceshi');
  const name = '验收工作区';
  const serve = hostDispatch({ key: 'token', local, hosts: new Map(), handlers: new Map(), instanceRoot,
    supervisor: { endpointFor: () => ({ engineLaunchId: 'engine' }) }, sockets: instanceRoot } as never);
  async function check(relativePath: string, rootId = 'root', launch = 'engine') {
    const checkWorkspace = { ownerDeviceId: local.deviceId, rootId, relativePath };
    let output = '';
    const socket = new Duplex({ read() {}, write(bytes, _encoding, done) { output += bytes; done(); } });
    try {
      socket.push(JSON.stringify({ token: 'token', wakeHost: { world, checkWorkspace } }) + '\n');
      socket.push(null);
      await serve(socket as never, '/unused', launch);
      return JSON.parse(output);
    } finally { socket.destroy(); }
  }
  try {
    await mkdir(localPath);
    await writeFile(join(instanceRoot, 'workspace-roots.json'), JSON.stringify([{ ownerDeviceId: local.deviceId, rootId: 'root', localPath }]));
    await mkdir(join(instanceRoot, name));
    await expect(check(name)).resolves.toEqual({ value: { ok: false } });
    await expect(stat(join(localPath, name))).rejects.toMatchObject({ code: 'ENOENT' });
    await mkdir(join(localPath, name));
    await expect(check(name)).resolves.toEqual({ value: { ok: true } });
    await expect(check(name, 'other')).resolves.toEqual({ value: { ok: false } });
    await expect(check(name, 'root', 'stale')).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await rm(join(localPath, name), { recursive: true });
    await writeFile(join(localPath, name), 'ordinary file');
    await expect(check(name)).resolves.toEqual({ value: { ok: false } });
    await symlink(instanceRoot, join(localPath, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(check('link')).resolves.toEqual({ value: { ok: false } });
  } finally { await rm(instanceRoot, { recursive: true, force: true }); }
});
