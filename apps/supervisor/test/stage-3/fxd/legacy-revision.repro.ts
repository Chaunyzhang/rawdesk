import assert from 'node:assert/strict';
import { address, git, repository, route, wire, workspaceNetwork } from '../task-13/paired-workspaces.js';

export async function checkRevisionNegotiation() {
  const network = workspaceNetwork();
  try {
    const legacy = await network.start('legacy', remote => ({ ...remote, operations: {} }));
    const current = await network.start('current');
    const holder = await network.start('holder');
    repository(holder.files);
    git(holder.files, 'commit', '--allow-empty', '-m', 'initial');
    const commit = git(holder.files, 'rev-parse', 'HEAD');
    const location = address(holder.peer.address);
    const signal = AbortSignal.timeout(4500);
    for (const reader of [legacy, current]) {
      const peer = await reader.connect(holder, signal);
      for (const method of ['workspaces.list', 'workspaces.gitGraph']) {
        const request = route(wire(holder.peer.address, method, location), 'Read', reader.peer.companyId!);
        const result = await peer.client.query(request, signal);
        assert.ok(result && typeof result === 'object' && 'position' in result);
        if (method === 'workspaces.list') assert.ok('entries' in result && Array.isArray(result.entries));
        else assert.ok('commits' in result && Array.isArray(result.commits) && result.commits.some(entry => entry.commit === commit));
        if (reader === legacy) {
          assert.equal('revision' in result, false, method + ' sent revision to the legacy reader');
        } else {
          assert.ok('revision' in result && result.revision && typeof result.revision === 'object');
          assert.ok('version' in result.revision && Number.isSafeInteger(result.revision.version));
          assert.deepEqual(result.revision, { location, version: result.revision.version, commit });
        }
      }
    }
  } finally { await network.close(); }
}

if (import.meta.main) await checkRevisionNegotiation();
