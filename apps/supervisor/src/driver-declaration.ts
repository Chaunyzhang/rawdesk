import { execFile } from 'node:child_process';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { hostSystemEnvironment } from './host-platform.js';

interface Declaration {
  sharedHost?: boolean;
  coldStartSerialization?: boolean;
  singleDeviceSubscription?: boolean;
  boundUsageProbe?: boolean;
  scriptEntryWithNode?: boolean;
  legacyConfig?: boolean;
  sharedSessionRecovery?: boolean;
  sharedEngineContinuation?: boolean;
  legacySharedHost?: boolean;
}

const exec = promisify(execFile);
const declarations = new Map<string, Promise<Declaration>>();
function query(program: string, driverId: string) {
  const key = JSON.stringify([program, driverId]);
  const cached = declarations.get(key);
  if (cached) return cached;
  const pending = exec(process.execPath, [program, '--session-version', driverId], { env: hostSystemEnvironment(), windowsHide: true, timeout: 5000 })
    .then(({ stdout }) => JSON.parse(stdout) as Declaration)
    .catch(error => { declarations.delete(key); throw error; });
  declarations.set(key, pending);
  return pending;
}

export async function driverDeclaration(versionRoot: string, driverId: string): Promise<Declaration> {
  const installed = await query(join(versionRoot, 'bin/driver-host.js'), driverId).catch((): Declaration => ({}));
  if (installed.sharedHost !== undefined) return installed;

  // Older payloads described their session protocol but omitted resource policies.
  // Ask this supervisor's paired driver for those policies, keeping protocol support version-specific.
  const apps = dirname(dirname(findPackageJSON('./', import.meta.url)!));
  const policy = await query(join(apps, 'driver-host/target/src/main.js'), driverId);
  return { coldStartSerialization: policy.coldStartSerialization === true,
    singleDeviceSubscription: policy.singleDeviceSubscription === true, boundUsageProbe: policy.boundUsageProbe === true,
    scriptEntryWithNode: policy.scriptEntryWithNode === true,
    legacyConfig: policy.legacyConfig === true,
    sharedHost: installed.sharedSessionRecovery === true || policy.legacySharedHost === true,
    sharedEngineContinuation: installed.sharedEngineContinuation === true };
}
