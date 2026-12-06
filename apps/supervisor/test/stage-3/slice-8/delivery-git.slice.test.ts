import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { workspaceFilesHost } from '../../../src/workspace-files.js';
import { repository, git } from '../task-13/paired-workspaces.js';

it('imports the exact commit offline, preserves the checkout, and verifies local PR refs in a registered remote', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-delivery-git-')));
  const routes: ReturnType<typeof workspaceFilesHost>[] = [];
  function office(name: string) {
    const holder = { deviceId: name, instanceId: name }, instanceRoot = join(root, name), files = join(root, name + '-files');
    mkdirSync(instanceRoot); mkdirSync(files); mkdirSync(join(files, 'repo'));
    writeFileSync(join(instanceRoot, 'workspace-roots.json'), JSON.stringify([{ rootId: 'project', ownerDeviceId: name, localPath: files }]));
    const route = workspaceFilesHost({ instanceId: name, instanceRoot }, join(root, 'version'), () => undefined);
    routes.push(route);
    const cwd = join(files, 'repo');
    repository(cwd);
    writeFileSync(join(cwd, 'result.txt'), name);
    git(cwd, 'add', 'result.txt'); git(cwd, 'commit', '-m', name);
    return { cwd, files, instanceRoot, copy: route.deliveryAdapter(holder), location: { holder, rootId: 'project', relativePath: 'repo' } };
  }
  try {
    const source = office('executor'), host = office('company');
    const oid = git(source.cwd, 'rev-parse', 'HEAD'), base = git(host.cwd, 'rev-parse', 'HEAD');
    const signal = new AbortController().signal, ref = 'refs/heads/rawdesk-delivery/offline', bundle = join(root, 'delivery.bundle');
    await source.copy.exportDelivery(source.location, oid, bundle, signal);
    expect(readFileSync(bundle).subarray(0, 16).toString()).toMatch(/^# v[23] git bundle/);
    git(source.cwd, 'update-ref', '-d', 'refs/heads/main', oid);
    await host.copy.importDelivery(host.location, oid, ref, bundle, signal);
    expect(git(host.cwd, 'show', ref + ':result.txt')).toBe('executor');
    expect(git(host.cwd, 'symbolic-ref', 'HEAD')).toBe('refs/heads/main');
    expect(git(host.cwd, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(host.cwd, 'status', '--porcelain')).toBe('');
    await expect(host.copy.importDelivery(host.location, oid, ref, bundle, signal)).resolves.toEqual({ ref, commit: oid });
    await expect(host.copy.importDelivery(host.location, oid, 'refs/heads/main', bundle, signal)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    git(host.cwd, 'branch', 'occupied', base);
    git(host.cwd, 'worktree', 'add', join(host.files, 'checked'), 'occupied');
    await expect(host.copy.importDelivery(host.location, oid, 'refs/heads/occupied', bundle, signal)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    git(host.cwd, 'branch', 'prior', base);
    await expect(host.copy.importDelivery(host.location, oid, 'refs/heads/prior', bundle, signal)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    expect(git(host.cwd, 'rev-parse', 'prior')).toBe(base);
    const corrupt = join(root, 'damaged.bundle'), bytes = readFileSync(bundle);
    writeFileSync(corrupt, bytes.subarray(0, bytes.length - 20));
    await expect(host.copy.importDelivery(host.location, oid, 'refs/heads/bad', corrupt, signal)).rejects.toThrow();
    const remote = join(host.files, 'origin');
    mkdirSync(remote); repository(remote);
    writeFileSync(join(remote, 'pr.txt'), 'reviewed'); git(remote, 'add', 'pr.txt'); git(remote, 'commit', '-m', 'PR');
    const approved = git(remote, 'rev-parse', 'HEAD'), pr = { repository: remote, number: 7 };
    git(remote, 'update-ref', 'refs/pull/7/head', approved); git(host.cwd, 'remote', 'add', 'origin', remote);
    await expect(host.copy.fetchDelivery(host.location, approved, 'refs/heads/review', pr, signal)).resolves.toMatchObject({ commit: approved });
    await expect(host.copy.fetchDelivery(host.location, base, 'refs/heads/wrong', pr, signal)).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
    expect(git(host.cwd, 'show', 'review:pr.txt')).toBe('reviewed');
    git(host.cwd, 'remote', 'set-url', 'origin', 'ext::unavailable');
    await expect(host.copy.fetchDelivery(host.location, approved, 'refs/heads/unsafe', undefined, signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    if (process.platform !== 'win32') {
      symlinkSync(source.instanceRoot, join(source.cwd, 'private')); git(source.cwd, 'add', 'private'); git(source.cwd, 'commit', '-m', 'private link');
      await expect(source.copy.exportDelivery(source.location, git(source.cwd, 'rev-parse', 'HEAD'), join(root, 'denied'), signal)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
  } finally {
    try { await Promise.all(routes.map(route => route.close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 20_000);
