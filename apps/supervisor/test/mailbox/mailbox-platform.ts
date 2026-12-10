import { posix, win32 } from 'node:path';
import { platformLayout } from '@rawdesk/contracts/base';

export function mailboxPlatform(platform = process.platform) {
  return {
    layout: platformLayout(platform),
    deliveryLog: (root: string) => (platform === 'win32' ? win32 : posix).join(root, 'logs', 'delivery-timing.jsonl'),
    executable: platform === 'win32' ? 'vendor.exe' : 'vendor',
    script: platform === 'win32' ? 'vendor.cjs' : 'vendor',
  };
}

export function deliverySample(log: string, correlationId: string) {
  const rows = log.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    .filter(row => row.correlationId === correlationId);
  const received = rows.filter(row => row.stage === 'received');
  const written = rows.filter(row => row.stage === 'stdinWritten');
  if (!received.length || !written.length) return undefined;
  const receivedMs = received[0].atMs, stdinWrittenMs = written[0].atMs;
  const attemptId = written[0].attemptId;
  if (received.length !== 1 || written.length !== 1 || typeof attemptId !== 'string' || !attemptId
      || !Number.isFinite(receivedMs) || !Number.isFinite(stdinWrittenMs) || stdinWrittenMs < receivedMs)
    throw Error('Invalid delivery marks for ' + correlationId);
  return { correlationId, attemptId, receivedMs: Number(receivedMs), stdinWrittenMs: Number(stdinWrittenMs) };
}
