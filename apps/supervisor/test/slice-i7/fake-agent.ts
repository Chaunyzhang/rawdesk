import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const vendor = readFileSync(new URL('vendor.cjs', import.meta.url), 'utf8');
export function fakeAgent(file: string, root: string) {
  mkdirSync(dirname(file), { recursive: true });
  if (process.platform !== 'win32') {
    writeFileSync(file, '#!' + process.execPath + '\n' + vendor, { mode: 0o700 });
    return;
  }
  const built = join(root, 'shim.exe');
  if (!existsSync(built)) {
    const shim = join(root, 'shim.rs');
    writeFileSync(shim, 'use std::{env,process::{Command,exit}};fn main(){let exe=env::current_exe().unwrap();' +
      'let js=exe.with_file_name(format!("{}.cjs",exe.file_name().unwrap().to_str().unwrap()));' +
      'exit(Command::new(r#"' + process.execPath + '"#).arg(js).args(env::args().skip(1)).status().unwrap().code().unwrap_or(1));}');
    execFileSync('rustc', [shim, '-o', built], { timeout: 10000 });
  }
  copyFileSync(built, file);
  writeFileSync(file + '.cjs', vendor);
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
