import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, link, mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { installLocalIdentity } from '../start.js';
import { platformLayout } from '@rawdesk/contracts/base';
import type { NativeInstallPort, ServiceInstallInput } from '@rawdesk/contracts/update';
import { syncDirectory } from '@rawdesk/process-platform/files';
import { installedDeviceIdentity } from '@rawdesk/system-integrations/native-owner/service';
export { selectVersion } from './launcher.js';
const execute = promisify(execFile);

const moduleRoot = resolve(import.meta.dirname, '../..');
const supervisorRoot = basename(moduleRoot) === 'target' ? dirname(moduleRoot) : moduleRoot;
const repositoryRoot = resolve(supervisorRoot, '../..');

export const components: NativeInstallPort['components'] = async target => {
  const windows = target.platform === 'win32';
  if (!windows && target.platform !== 'linux') throw new Error('Expected Windows or Linux build target');
  const triple = (target.arch === 'x64' ? 'x86_64' : 'aarch64') + (windows ? '-pc-windows-msvc' : '-unknown-linux-gnu');
  // package-target builds this target before opening the returned binaries.
  return { target, launcherPath: resolve(repositoryRoot, process.env.CARGO_TARGET_DIR ?? 'apps/tree-proxy/target', triple, 'release',
    'rawdesk-launcher' + (windows ? '.exe' : '')), serviceTemplatePath: join(supervisorRoot, 'resources',
    windows ? 'windows/logon-task.xml' : 'linux/rawdesk.service') };
};

function service(input: ServiceInstallInput) {
  const id = input.instance.address.instanceId;
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) || basename(input.instanceRoot) !== id ||
      input.target.platform !== process.platform || input.target.arch !== process.arch) throw new Error('Wrong native service target');
  const layout = platformLayout();
  const launcher = join(input.instanceRoot, layout.instanceFiles.launcher);
  if (process.platform === 'linux') {
    if (String(process.getuid!()) !== input.systemUserId) throw new Error('Wrong systemd user');
    const name = 'rawdesk-' + id + '.service';
    return { id, name, launcher, path: join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'systemd/user', name) };
  }
  if (process.platform !== 'win32' || !/^S-\d+(?:-\d+)+$/.test(input.systemUserId)) throw new Error('Expected Windows logon SID');
  return { id, launcher, name: 'RawDesk-' + input.systemUserId + '-' + id, path: join(input.instanceRoot, 'logon-task.xml') };
}

async function writeAtomic(path: string, data: string | Buffer) {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = path + '.' + randomUUID();
  try {
    const fd = await open(temporary, 'wx', 0o600);
    try { await fd.writeFile(data); await fd.sync(); } finally { await fd.close(); }
    await rename(temporary, path);
    await syncDirectory(dirname(path));
  } finally { await rm(temporary, { force: true }); }
}

export function serviceLauncherValue(launcher: string, windows: boolean) {
  if (/[\r\n\0]/.test(launcher)) throw new Error('Invalid launcher path');
  return windows ? launcher.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
    : launcher.replace(/[\\"%$]/g, c => c === '%' || c === '$' ? c + c : '\\' + c);
}

export const registerService: NativeInstallPort['registerService'] = async input => {
  const { id, name, path, launcher } = service(input);
  const windows = input.target.platform === 'win32';
  if (windows) {
    const { stdout } = await execute(join(process.env.SystemRoot!, 'System32/whoami.exe'), ['/user', '/fo', 'csv', '/nh'], { windowsHide: true });
    if (!stdout.trim().endsWith(',"' + input.systemUserId + '"')) throw new Error('Wrong Windows logon user');
  }
  installLocalIdentity({ instanceRoot: input.instanceRoot, instanceId: id }, input.instance.address.deviceId);
  installedDeviceIdentity(input.instance, input.instanceRoot, dirname(dirname(input.launcherPath)));

  // Keep the fixed launcher across candidate changes. The fully written file
  // is published once; a retry after service-registration failure reuses it.
  await mkdir(dirname(launcher), { recursive: true, mode: 0o700 });
  const staged = launcher + '.' + randomUUID();
  try {
    await copyFile(input.launcherPath, staged, constants.COPYFILE_EXCL);
    await chmod(staged, 0o755);
    const fd = await open(staged, 'r+');
    try { await fd.sync(); } finally { await fd.close(); }
    await link(staged, launcher).catch(error => { if (error.code !== 'EEXIST') throw error; });
    await syncDirectory(dirname(launcher));
  } finally { await rm(staged, { force: true }); }

  // Consumed by the native launcher before starting the selected version.
  await writeAtomic(join(input.instanceRoot, 'instance-config.json'), JSON.stringify(input.instance));
  const template = await readFile(input.serviceTemplatePath, 'utf8');

  const values: Record<string, string> = { INSTANCE: id, USER: input.systemUserId, LAUNCHER: serviceLauncherValue(launcher, windows), MODE: input.instance.mode };
  const rendered = template.replace(/@(INSTANCE|USER|LAUNCHER|MODE)@/g, (_, key: string) => values[key]!);
  await writeAtomic(path, windows ? Buffer.from('\ufeff' + rendered, 'utf16le') : rendered);
  if (windows) await execute(join(process.env.SystemRoot!, 'System32/schtasks.exe'), ['/Create', '/TN', name, '/XML', path, '/F'], { windowsHide: true });
  else {
    await execute('/usr/bin/systemctl', ['--user', 'daemon-reload']);
    await execute('/usr/bin/systemctl', ['--user', 'enable', name]);
  }
};

export const startService: NativeInstallPort['startService'] = async input => {
  const { name } = service(input);
  if (input.target.platform === 'win32') await execute(join(process.env.SystemRoot!, 'System32/schtasks.exe'), ['/Run', '/TN', name], { windowsHide: true });
  else await execute('/usr/bin/systemctl', ['--user', 'start', name]);
};
