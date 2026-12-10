import { copyFileSync } from 'node:fs';
import { join } from 'node:path';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../../scripts/build.mjs';

export type ApprovalProgramName =
  | 'process-identity'
  | 'boot-probe.dylib'
  | 'rawdesk-file-publish'
  | 'rawdesk-launcher'
  | 'rawdesk-launcher-cold-start'
  | 'cold-start-probe'
  | 'vendor.exe';

export function cachedProgram(_checkout: string, name: ApprovalProgramName) {
  return testFixture(name);
}

export const proxyName = process.platform === 'win32' ? 'rawdesk-tree-proxy.exe' : 'rawdesk-tree-proxy';

export function installApprovalPrograms(checkout: string, bin: string) {
  copyFileSync(join(checkout, 'apps/tree-proxy/target/release', proxyName), join(bin, proxyName));
  const names = process.platform === 'win32' ? ['vendor.exe'] as const :
    process.platform === 'darwin' ? ['process-identity', 'boot-probe.dylib'] as const : [];
  for (const name of names) copyFileSync(cachedProgram(checkout, name), join(bin, name));
}
