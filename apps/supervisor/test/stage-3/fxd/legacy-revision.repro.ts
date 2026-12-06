// Run the compiled file directly to reproduce the unresolved mixed-version wire issue.
import assert from 'node:assert/strict';
import { address, git, repository, route, wire, workspaceNetwork } from '../task-13/paired-workspaces.js';

const network = workspaceNetwork();
try {
  const reader = await network.start('reader', remote => ({ ...remote, operations: {} }));
  const holder = await network.start('holder');
  repository(holder.files);
  git(holder.files, 'commit', '--allow-empty', '-m', 'initial');
  const signal = AbortSignal.timeout(4500);
  const peer = await reader.connect(holder, signal);
  const incompatible: string[] = [];
  for (const method of ['workspaces.list', 'workspaces.gitGraph']) {
    const result = await peer.client.query(route(wire(holder.peer.address, method, address(holder.peer.address)), 'Read', 'reader'), signal);
    assert.ok(result && typeof result === 'object');
    if ('revision' in result) incompatible.push(method);
  }
  assert.deepEqual(incompatible, [], 'Sent revision to a reader that advertised no workspace operations');
} finally { await network.close(); }
