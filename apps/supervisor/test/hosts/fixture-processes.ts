import { appendFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { readInventory } from '../../src/inventory.js';

const snapshotProgram = process.platform === 'darwin' ? 'process-identity' : process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';

// Tree registrations can disappear before the native proxy and CLI. Keep the
// carrier identities too, including replacements which have never owned a seat.
export async function recordFixtureProcess(root: string, pid: number) {
  const identity = (await readProcessSnapshot(root)).get(pid);
  if (!identity) throw new Error('Fixture process exited before registration: ' + pid);
  await appendFile(join(root, 'fixture-processes.jsonl'), JSON.stringify(identity) + '\n');
}

function fixtureFamily(initial: ReadonlyMap<number, ProcessIdentity>, owners: ProcessIdentity[]) {
  const owned = new Map(owners.map(p => [p.pid, p]));
  let size;
  do {
    size = owned.size;
    for (const p of initial.values()) {
      const parent = owned.get(p.parentPid);
      if (parent && initial.has(parent.pid) && sameProcess(initial.get(parent.pid)!, parent)) owned.set(p.pid, p);
    }
  } while (owned.size !== size);
  return owned;
}

// Capture the supervisor's live descendants before it is killed and they reparent.
export async function witnessFixtureFamily(root: string, supervisorPid: number) {
  if (!existsSync(join(root, 'bin', snapshotProgram))) return;
  const snapshot = await readProcessSnapshot(root);
  const owner = snapshot.get(supervisorPid);
  if (!owner || owner.parentPid !== process.pid) return;
  const family = fixtureFamily(snapshot, [owner]);
  await appendFile(join(root, 'fixture-processes.jsonl'), [...family.values()].map(p => JSON.stringify(p) + '\n').join(''));
}

export async function reapFixtureProcesses(root: string) {
  if (!existsSync(join(root, 'bin', snapshotProgram))) return;
  const file = join(root, 'fixture-processes.jsonl');
  const owners: ProcessIdentity[] = existsSync(file)
    ? (await readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
  const trees = await readInventory(root);
  for (const tree of trees) {
    if (tree.agent) owners.push(tree.agent);
    if (tree.proxy) owners.push(tree.proxy);
  }
  // Include children spawned before the proxy's first verified tree challenge.
  const initial = await readProcessSnapshot(root);
  const owned = fixtureFamily(initial, owners);
  let escalate = false;
  const grace = setTimeout(() => { escalate = true; }, 1500).unref(); // test-rules: allow 收尾兜底：给测试子进程组留优雅退出宽限再改发 SIGKILL，不判测试成败
  try {
    for (;;) {
      const snapshot = await readProcessSnapshot(root);
      const survivors = [...owned.values()].filter(p => snapshot.has(p.pid) && sameProcess(snapshot.get(p.pid)!, p));
      if (!survivors.length) return;
      const signal = escalate ? 'SIGKILL' : 'SIGTERM';
      for (const p of survivors) {
        try { process.kill(p.pid, signal); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
      }
      await delay(50); // test-rules: allow 收尾兜底：等待被杀外部测试进程组退出并从内核进程表消失
    }
  } finally { clearTimeout(grace); }
}
