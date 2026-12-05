import { once } from 'node:events';
import { createConnection } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { siblingEndpoint, localFailure } from '@rawdesk/device-transport/local';
import { readProcessSnapshot, sameProcess, socketPeerPid } from '@rawdesk/process-platform/process-identity';
import { directVendorProcess, windowsVendorJobMembers } from './host-platform.js';
import type { InventoryEntry } from './inventory.js';

function kill(pid: number) {
  try { process.kill(pid, 'SIGKILL'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
}

export async function releaseRegisteredTree(versionRoot: string, entry: InventoryEntry,
  seat: Pick<RoundRef, 'role' | 'occupancyGeneration'>, ownsHost: boolean) {
  if (!entry.proxy) return;
  const proxy = entry.proxy;
  let processes = await readProcessSnapshot(versionRoot);
  const running = (expected: ProcessIdentity) => {
    const actual = processes.get(expected.pid);
    return actual && sameProcess(actual, expected);
  };
  const windows = process.platform === 'win32';
  const directAgent = () => directVendorProcess(processes, proxy);
  let agent = entry.agent ?? directAgent();
  function members(leader: ProcessIdentity | undefined) {
    if (windows) return windowsVendorJobMembers(processes, proxy, leader);
    if (!leader || leader.pid !== leader.processGroupId || (processes.has(leader.pid) && !running(leader))) return [];
    const group = [...processes.values()].filter(p => p.processGroupId === leader.pid);
    return group.every(p => p.startedAtUnixMicros >= leader.startedAtUnixMicros) ? group : [];
  }
  let group = members(agent);
  let released = false;
  if (running(proxy)) {
    const peer = createConnection(siblingEndpoint(entry.controlSocket, 'release.sock'));
    peer.on('error', () => peer.destroy());
    try {
      await once(peer, 'connect');
      if (await socketPeerPid(versionRoot, peer) !== proxy.pid) throw localFailure('INSTANCE_MISMATCH');
      if (peer.destroyed) throw peer.errored ?? Object.assign(new Error('Proxy disconnected before release'), { code: 'ECONNRESET' });
      peer.end(JSON.stringify({ ...seat, tree: entry.tree }) + '\n');
      let reply = '';
      for await (const data of peer) reply += data;
      if (reply !== 'ok') throw new Error('Proxy did not confirm tree release');
      released = true;
    } catch (error) {
      processes = await readProcessSnapshot(versionRoot);
      if (running(proxy)) {
        // Startup can fail before release.sock is ready. Only the matching host
        // registration may retire this verified proxy and its direct CLI group.
        const code = (error as NodeJS.ErrnoException).code;
        if (!ownsHost || !code || !['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE'].includes(code)) throw error;
        agent ??= directAgent();
        group = members(agent);
        kill(proxy.pid);
      }
    } finally { peer.destroy(); }
  }
  if (!released) {
    if (windows) {
      processes = await readProcessSnapshot(versionRoot);
      for (const member of group) if (running(member)) kill(member.pid);
    } else if (agent && members(agent).length && group.some(running)) kill(-agent.processGroupId);
  }
  const original = [proxy, ...group];
  const deadline = windows ? performance.now() + 5000 : Infinity;
  while (original.some(running)) {
    if (performance.now() >= deadline) throw new Error('Windows tree release has no confirmed exit');
    await delay(10);
    processes = await readProcessSnapshot(versionRoot);
  }
}
