import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, lstatSync, mkdirSync, realpathSync, symlinkSync } from 'node:fs';
import { access, copyFile, link, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { macOSLayout } from '@rawdesk/contracts/base';
import { installLocalIdentity } from './start.js';

const execute = promisify(execFile);
const instanceHome = (id: string) => id === 'prod' ? userInfo().homedir : homedir();

function canonical(path: string): string {
  try {
    if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync.native(path);
    return join(canonical(dirname(path)), basename(path));
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    throw new Error('INSTANCE_MISMATCH: unresolved instance path ' + path, { cause: error });
  }
}

export function installationRoot(instanceId: string, home: string, path: string) {
  if (!isAbsolute(home) || !isAbsolute(path) || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) {
    throw new Error('INSTANCE_MISMATCH: expected instance ID and absolute instance root');
  }
  const root = canonical(resolve(path));
  const prod = macOSLayout.instanceRoot(userInfo().homedir, 'prod');
  const overlaps = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
  if (instanceId === 'prod' ? root !== canonical(prod) :
    instanceId.toLowerCase() === 'prod' || root === sep || [prod, macOSLayout.instanceRoot(home, 'prod')]
      .some(p => overlaps(canonical(p).toLowerCase(), root.toLowerCase()))) {
    throw new Error('INSTANCE_MISMATCH: installation root conflicts with prod');
  }
  return root;
}

// The ID-named entry is the persistent lookup used by the engine, CLI and runtime
// journal. At a custom location it references the same directory embedded by Task-36.
export function registerInstanceRoot(instanceId: string, home: string, path: string) {
  const root = installationRoot(instanceId, home, path);
  const address = macOSLayout.instanceRoot(home, instanceId);
  canonical(dirname(address));
  mkdirSync(dirname(address), { recursive: true, mode: 0o700 });
  if (!lstatSync(address, { throwIfNoEntry: false })) symlinkSync(root, address);
  if (canonical(address) !== root) throw new Error('INSTANCE_MISMATCH: instance ID already names another root');
  return { instanceId, instanceRoot: address };
}

export function launchAgent(instanceId: string, home = instanceHome(instanceId), root = macOSLayout.instanceRoot(home, instanceId)) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(instanceId)) throw new Error('Invalid launchd instance');
  const label = 'com.rawdesk.supervisor.' + instanceId;
  const domain = 'gui/' + process.getuid!();
  return {
    label, domain, service: domain + '/' + label,
    // Only prod is installed for the next login. A dev plist can be explicitly bootstrapped again.
    plist: join(instanceId === 'prod' ? join(home, 'Library/LaunchAgents') : root, label + '.plist'),
    launcher: join(root, macOSLayout.instanceFiles.launcher),
  };
}

export function renderLaunchAgent(template: string, instanceId: string, home = instanceHome(instanceId), root = macOSLayout.instanceRoot(home, instanceId)) {
  const { launcher } = launchAgent(instanceId, home, root);
  const xmlPath = launcher.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return template.replaceAll('@INSTANCE@', instanceId).replaceAll('@LAUNCHER@', () => xmlPath);
}

// The full first-install entry calls this from the signed, selected runtime.
export async function registerLaunchAgent(instanceId: string, templatePath: string, root = macOSLayout.instanceRoot(instanceHome(instanceId), instanceId)) {
  const home = instanceHome(instanceId);
  root = installationRoot(instanceId, home, root);
  const agent = launchAgent(instanceId, home, root);
  if (await execute('/bin/launchctl', ['print', agent.service]).then(() => true, () => false)) {
    throw new Error('Stop ' + agent.label + ' before registering its launch environment');
  }
  const directories = (process.env.PATH ?? '').split(delimiter);
  if (!directories.every(isAbsolute)) throw new Error('Build tools require absolute PATH entries');
  for (const tool of ['node', 'pnpm', 'cargo', 'gh', 'git']) {
    let executable: string | undefined;
    for (const dir of directories) {
      const file = join(dir, tool);
      if (!(await stat(file).catch(() => undefined))?.isFile()) continue;
      if (await access(file, constants.X_OK).then(() => true, () => false)) { executable = file; break; }
    }
    if (!executable) throw new Error('Missing executable build tool ' + tool + ' in PATH');
    if (tool === 'node' && (await execute(executable, ['-p', 'process.versions.node.split(".")[0]'])).stdout.trim() !== '24') {
      throw new Error('Expected Node 24 at ' + executable);
    }
  }
  const xml = renderLaunchAgent(await readFile(templatePath, 'utf8'), instanceId, home, root);
  await mkdir(dirname(agent.plist), { recursive: true });
  const logs = join(root, 'logs');
  await mkdir(logs, { recursive: true, mode: 0o700 });
  const temp = agent.plist + '.' + randomUUID();
  try {
    await writeFile(temp, xml, { flag: 'wx', mode: 0o600 });
    const env = { HOME: home, PATH: directories.join(delimiter), ...(process.env.CODEX_HOME && { CODEX_HOME: process.env.CODEX_HOME }),
      RAWDESK_INSTANCE_ID: instanceId, RAWDESK_INSTANCE_ROOT: root };
    await execute('/usr/bin/plutil', ['-insert', 'EnvironmentVariables', '-json', JSON.stringify(env), temp]);
    await execute('/usr/bin/plutil', ['-insert', 'StandardOutPath', '-string', join(logs, 'supervisor.stdout.log'), temp]);
    await execute('/usr/bin/plutil', ['-insert', 'StandardErrorPath', '-string', join(logs, 'supervisor.stderr.log'), temp]);
    await rename(temp, agent.plist);
  } finally {
    await rm(temp, { force: true });
  }
  await execute('/bin/launchctl', ['bootstrap', agent.domain, agent.plist]);
  return agent;
}

export async function restartLaunchAgent(instanceId: string) {
  await execute('/bin/launchctl', ['kickstart', '-k', launchAgent(instanceId).service]);
}

export async function stopLaunchAgent(instanceId: string) {
  await execute('/bin/launchctl', ['bootout', launchAgent(instanceId).service]);
}

if (import.meta.main) {
  const [command, instanceId, path, template] = process.argv.slice(2);
  if (command !== 'install' || !instanceId || !path || !isAbsolute(path) || !template) {
    throw new Error('Expected install INSTANCE ABS_ROOT LaunchAgent.plist');
  }
  const home = instanceHome(instanceId);
  const root = installationRoot(instanceId, home, path);
  const { launcher } = launchAgent(instanceId, home, root);
  installLocalIdentity(registerInstanceRoot(instanceId, home, root));
  await mkdir(dirname(launcher), { recursive: true, mode: 0o700 });
  const staged = launcher + '.' + randomUUID();
  try {
    await copyFile(join(root, 'current/bin/rawdesk-launcher'), staged, constants.COPYFILE_EXCL);
    // Keep the fixed launcher when re-registering a stopped instance's PATH.
    await link(staged, launcher).catch(error => { if (error.code !== 'EEXIST') throw error; });
  } finally { await rm(staged, { force: true }); }
  await registerLaunchAgent(instanceId, template, root);
}
