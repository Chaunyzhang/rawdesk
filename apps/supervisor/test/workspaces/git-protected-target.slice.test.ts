import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkspaceListing } from '@rawdesk/contracts/work';
import { expect, it } from 'vitest';
import { address, git, incoming, repository, route, wire, workspaceNetwork } from './paired-workspaces.js';

it('rejects a Git link into a target protected directory before creating the checkout or recording an incoming action', async () => {
  const network = workspaceNetwork(), abort = new AbortController(), { signal } = abort;
  try {
    const a = await network.start('a'), b = await network.start('b');
    const peer = await a.connect(b, signal);
    const source = join(b.files, 'deep', 'repo');
    mkdirSync(source, { recursive: true });
    mkdirSync(join(b.files, 'a'));
    writeFileSync(join(b.files, 'a', 'marker.txt'), 'public only on B');
    repository(source);
    if (process.platform === 'win32') {
      writeFileSync(join(source, 'link'), '../../a/marker.txt');
      const blob = git(source, 'hash-object', '-w', '--', 'link');
      git(source, 'update-index', '--add', '--cacheinfo', '120000,' + blob + ',link');
    } else {
      symlinkSync('../../a/marker.txt', join(source, 'link'), 'file');
      git(source, 'add', 'link');
    }
    git(source, 'commit', '-m', 'link');
    const location = address(b.peer.address, 'deep/repo');
    const { revision } = await peer.client.query(route(wire(b.peer.address, 'workspaces.list', location), 'Read'), signal) as WorkspaceListing;
    writeFileSync(join(a.endpoint.instanceRoot, 'marker.txt'), 'private target');
    const request = wire(b.peer.address, 'workspaces.transfer', {
      source: revision!, destination: address(a.peer.address, 'new-checkout'), files: [], targetRef: 'refs/heads/handoff',
    });
    for (let tryNumber = 0; tryNumber < 2; tryNumber++) {
      await expect(peer.client.command(route(request, 'Write'), signal)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
      expect(incoming(a.endpoint.instanceRoot)).toEqual([]);
      expect(existsSync(join(a.files, 'new-checkout'))).toBe(false);
      expect(readFileSync(join(a.endpoint.instanceRoot, 'marker.txt'), 'utf8')).toBe('private target');
    }
  } finally { abort.abort(); await network.close(); }
});
