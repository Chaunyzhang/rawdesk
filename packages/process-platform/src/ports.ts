import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
const execute = promisify(execFile);
export interface ListeningPort { address: string; port: number; pid: number | null }
export async function listeningPorts(signal?: AbortSignal): Promise<ListeningPort[]> {
  if (process.platform === 'win32') {
    const program = join(process.env.SystemRoot!, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script = '$ErrorActionPreference="Stop"; $rows=@(Get-NetTCPConnection | Where-Object State -eq Listen | Select-Object LocalAddress,LocalPort,OwningProcess); ConvertTo-Json -InputObject $rows -Compress';
    const { stdout } = await execute(program, ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, signal });
    const rows: { LocalAddress: string; LocalPort: number; OwningProcess: number }[] = JSON.parse(stdout);
    return rows.map(row => ({ address: row.LocalAddress, port: row.LocalPort, pid: row.OwningProcess || null }));
  }
  if (process.platform !== 'linux') throw new Error('Expected a Windows or Linux port table');
  const { stdout } = await execute('ss', ['-H', '-lntp'], { signal, env: { ...process.env, LC_ALL: 'C' } });
  return parseLinuxListeningPorts(stdout);
}

export function parseLinuxListeningPorts(stdout: string): ListeningPort[] {
  return stdout.trim().split('\n').filter(Boolean).flatMap<ListeningPort>(line => {
    const field = line.trim().split(/\s+/)[3]!;
    const endpoint = /^(?:\[([^\]%]+)(?:%[^\]]+)?\]|([^%[\]]+?))(?:%[^:]+)?:(\d+)$/.exec(field);
    if (!endpoint) throw new Error('Invalid local address in ss output');
    const address = (endpoint[1] ?? endpoint[2])!;
    const port = Number(endpoint[3]);
    const pids = new Set([...line.matchAll(/\bpid=(\d+)/g)].map(match => Number(match[1])));
    return pids.size ? [...pids].map(pid => ({ address, port, pid })) : [{ address, port, pid: null }];
  });
}
