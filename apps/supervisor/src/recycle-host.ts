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

interface DriverBuild { vendor: string; version: string }
interface SessionToRecycle<T> {
  // Runs in the old host. Returns its durable position at the instant it releases this session.
  releaseAtSafePoint(): Promise<T>;
}
export async function recycleHost<T>(build: DriverBuild, sessions: readonly SessionToRecycle<T>[], ports: {
  startReplacement(build: DriverBuild): Promise<{ reattach(session: T): Promise<void> }>;
  // Subscribe to the existing host memory limit while draining. Its only action here is a warning.
  memory?: { onLimit(notify: (rssBytes: number) => void): () => void; warn(rssBytes: number): void };
  exitOldHost(): Promise<void>;
}) {
  const { memory } = ports;
  const unsubscribe = memory?.onLimit(bytes => memory.warn(bytes));
  const replacement = await ports.startReplacement(build);
  // A failed transfer leaves the old host alive and still subject to memory warnings.
  await Promise.all(sessions.map(async session => replacement.reattach(await session.releaseAtSafePoint())));
  await ports.exitOldHost();
  unsubscribe?.();
}
