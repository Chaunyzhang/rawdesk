import { siblingEndpoint } from '@rawdesk/device-transport/local';
import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import type { FrameHeader, TreeIdentityReport } from '@rawdesk/contracts/tree';

// Called by the supervisor after Task-12 verified the original proxy, CLI and round.
// Only the host data link advances. The engine's control link stays live.
export async function bindReplacementHost(controlSocket: string, verified: TreeIdentityReport, header: FrameHeader,
  hostPid: number, hostGeneration: number) {
  if (!verified.agent) throw new Error('Original CLI is missing');
  const socket = createConnection(siblingEndpoint(controlSocket, 'host.sock'));
  try {
    socket.write(JSON.stringify({ header: { ...header, requestId: randomUUID() }, tree: verified.tree,
      hostPid, hostGeneration }) + '\n');
    const chunks: Buffer[] = [];
    for await (const chunk of socket) chunks.push(chunk);
    if (Buffer.concat(chunks).toString() !== 'ok') throw new Error('Proxy rejected replacement host');
  } finally { socket.destroy(); }
}
