import { cp, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import { localInstanceRoot, socketDirectory } from '@rawdesk/device-transport/local';
import { openDevInstance } from '../../src/dev-instance.js';
import { installLocalIdentity } from '../../src/start.js';

export const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
export const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
export const mismatch = { error: { code: 'INSTANCE_MISMATCH' } };
export const thrownMismatch = { error: mismatch.error };

const cleanup: string[] = [];

export function trackCleanup(path: string) {
  cleanup.push(path);
}

export function installCleanupHook(after = () => {}) {
  afterEach(async () => {
    after();
    for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
  });
}

export async function instancePair(envStub?: (name: string, value: string) => void) {
  const home = await mkdtemp(join(tmpdir(), 'two-instances-'));
  cleanup.push(home);
  if (envStub) {
    if (process.platform === 'win32') envStub('LOCALAPPDATA', join(home, 'AppData', 'Local'));
    if (process.platform === 'linux') envStub('XDG_DATA_HOME', join(home, '.local', 'share'));
  }
  const root = (id: string) => localInstanceRoot(home, id);
  const prod = { instanceId: 'prod', instanceRoot: root('prod') };
  const prodAddress = installLocalIdentity(prod);
  const devId = 'dev-fixture';
  installLocalIdentity({ instanceId: devId, instanceRoot: root(devId) });
  const dev = openDevInstance(devId, home);
  cleanup.push(dev.sockets, socketDirectory(prod));
  return { home, prod, prodAddress, dev };
}

export async function copySupervisorEntry(build: string) {
  const app = 'apps/supervisor';
  const src = join(app, 'target/src');
  await cp(join(checkout, src), join(build, src), { recursive: true });
  await cp(join(checkout, app, 'package.json'), join(build, app, 'package.json'));
  await symlink(join(checkout, app, 'node_modules'), join(build, app, 'node_modules'));
  return join(build, src, 'dev-instance.js');
}
