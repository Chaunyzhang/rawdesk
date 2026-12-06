import { expect, it } from 'vitest';
import { address, route, wire, workspaceNetwork } from '../task-13/paired-workspaces.js';
import { checkRevisionNegotiation } from './legacy-revision.repro.js';

it('returns listing and graph revisions only to readers that advertise workspace reads', checkRevisionNegotiation);

it('includes the revision when a newer reader calls a v1 holder', async () => {
  const network = workspaceNetwork();
  try {
    const reader = await network.start('newer', remote => ({ ...remote,
      operations: { ...remote.operations, 'workspaces.routeRead': { kind: 'query', version: 2 } } }));
    const holder = await network.start('holder');
    const signal = AbortSignal.timeout(4500);
    const peer = await reader.connect(holder, signal);
    const location = address(holder.peer.address);
    const request = route(wire(holder.peer.address, 'workspaces.list', location), 'Read', reader.peer.companyId!);
    await expect(peer.client.query(request, signal)).resolves.toMatchObject({ revision: { location, version: expect.any(Number) } });
  } finally { await network.close(); }
});
