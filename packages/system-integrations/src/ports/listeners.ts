import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { promisify } from 'node:util';
import type { CommandError, InstanceAddress } from '@rawdesk/contracts/base';
import type { ListenerEndpoint, ListenerSnapshot } from '@rawdesk/contracts/devices';
import { listeningPorts } from '@rawdesk/process-platform/ports';

const execute = promisify(execFile);

export function parseMacListeners(stdout: string): ListenerEndpoint[] {
  const listeners: ListenerEndpoint[] = [];
  for (const line of stdout.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (!/^tcp(?:4|6|46)?$/.test(fields[0]!) || fields.at(-1) !== 'LISTEN') continue;
    const match = /^(.*)\.(\d+)$/.exec(fields[3] ?? '');
    if (!match) throw new Error('Invalid listening endpoint');
    const address = match[1] === '*' ? (fields[0] === 'tcp4' ? '0.0.0.0' : '::') : match[1]!;
    listeners.push({ address, port: Number(match[2]) });
  }
  return listeners;
}

interface ListenerPorts {
  platform?: NodeJS.Platform;
  macTable?(signal: AbortSignal): Promise<string>;
  nativeTable?(signal: AbortSignal): Promise<ListenerEndpoint[]>;
  now?(): number;
}

export function listenerReader({ platform = process.platform, nativeTable = listeningPorts, now = Date.now,
  macTable = async signal => (await execute('netstat', ['-anW', '-p', 'tcp'],
    { signal, env: { ...process.env, LC_ALL: 'C' } })).stdout }: ListenerPorts = {}) {
  return async (holder: InstanceAddress, connectionGeneration: number, commandId: string,
    signal: AbortSignal): Promise<ListenerSnapshot> => {
    try {
      signal.throwIfAborted();
      const rows = platform === 'darwin' ? parseMacListeners(await macTable(signal)) : await nativeTable(signal);
      signal.throwIfAborted();
      const unique = new Map<string, ListenerEndpoint>();
      for (const row of rows) {
        const address = row.address === '*' ? '::' : row.address;
        if (!isIP(address) || !Number.isInteger(row.port) || row.port < 1 || row.port > 65535) {
          throw new Error('Invalid listening endpoint');
        }
        unique.set(JSON.stringify([address, row.port]), { address, port: row.port });
      }
      return { holder, listeners: [...unique.values()], observedAtMs: now(),
        position: { snapshotId: randomUUID(), target: holder, filter: {}, watermark: 0, connectionGeneration, complete: true } };
    } catch {
      throw { error: {
        code: signal.aborted ? 'HOST_OFFLINE' : 'EXTERNAL_UNAVAILABLE',
        location: 'devices.listPorts', retry: signal.aborted ? 'sameCommand' : 'none', correlationId: commandId,
      } satisfies CommandError };
    }
  };
}
