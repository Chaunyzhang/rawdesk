import { spawn } from 'node:child_process';
import { once } from 'node:events';
import type { Socket } from 'node:net';

/** Query the peer of this connected OS handle, including for an adopted host. */
export async function readPeerPid(program: string, socket: Socket): Promise<number> {
  const flowing = socket.readableFlowing;
  const probe = spawn(program, ['--peer-pid'], { windowsHide: true, stdio: [socket, 'pipe', 'ignore'] });
  let output = '';
  probe.stdout!.setEncoding('utf8').on('data', chunk => { output += chunk; });
  // Node pauses a stream inherited as stdio. The probe only reads the peer identity.
  if (flowing) socket.resume();
  const [code] = await once(probe, 'close');
  const pid = Number(output.trim());
  if (code !== 0 || !Number.isSafeInteger(pid) || pid <= 0) throw new Error('No kernel peer identity');
  return pid;
}
