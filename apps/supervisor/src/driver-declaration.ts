import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hostSystemEnvironment } from './host-platform.js';

export interface DeclaredModelCapacity {
  contextTokens: number;
  outputReserveTokens: number;
  estimateMarginTokens: number;
  aliases?: readonly string[];
}

interface Declaration {
  sharedHost?: boolean;
  coldStartSerialization?: boolean;
  singleDeviceSubscription?: boolean;
  boundUsageProbe?: boolean;
  scriptEntryWithNode?: boolean;
  sharedSessionRecovery?: boolean;
  sharedEngineContinuation?: boolean;
  modelCapacities?: Record<string, DeclaredModelCapacity>;
}

const exec = promisify(execFile);
const declarations = new Map<string, Promise<Declaration>>();
function query(program: string, driverId: string, signal?: AbortSignal) {
  const run = () => exec(process.execPath, [program, '--session-version', driverId], {
    env: hostSystemEnvironment(), windowsHide: true, timeout: 5000, ...(signal && { signal, killSignal: 'SIGKILL' as const }),
  }).then(({ stdout }) => {
    const parsed = JSON.parse(stdout) as Declaration;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.sharedHost !== 'boolean') {
      throw new Error('Invalid driver declaration');
    }
    return parsed;
  });
  // A discovery scan owns its subprocess and must be able to cancel it independently.
  if (signal) { signal.throwIfAborted(); return run(); }
  const key = JSON.stringify([program, driverId]);
  const cached = declarations.get(key);
  if (cached) return cached;
  const pending = run().catch(error => { declarations.delete(key); throw error; });
  declarations.set(key, pending);
  return pending;
}

export async function driverDeclaration(versionRoot: string, driverId: string, signal?: AbortSignal): Promise<Declaration> {
  return query(join(versionRoot, 'bin/driver-host.js'), driverId, signal);
}
