import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

const vendor = readFileSync(new URL('discovery-vendor.cjs', import.meta.url), 'utf8');
export function fakeAgent(file: string, _root: string) {
  mkdirSync(dirname(file), { recursive: true });
  if (process.platform !== 'win32') {
    writeFileSync(file, '#!' + process.execPath + '\n' + vendor, { mode: 0o700 });
    return;
  }
  const ext = extname(file);
  copyFileSync(testFixture('vendor.exe'), file);
  writeFileSync((ext ? file.slice(0, -ext.length) : file) + '.cjs', vendor);
}

// Each fake vendor and its status host writes its own PID before serving a request.
export function reapProbes(root: string) {
  const pids = new Set<number>();
  for (const file of ['probe.log', 'hosts.log']) {
    const path = join(root, file);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, 'utf8').trim().split('\n'))
      pids.add(file === 'hosts.log' ? Number(line) : JSON.parse(line)[0]);
  }
  const survivors: number[] = [];
  for (const pid of pids) {
    try { process.kill(pid, 0); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue; throw error; }
    survivors.push(pid);
    process.kill(pid, 'SIGKILL');
  }
  return survivors;
}
