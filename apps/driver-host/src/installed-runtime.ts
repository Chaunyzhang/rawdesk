import { resumeEvidenceReportVersion } from '@rawdesk/contracts/session-resume';
import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { findPackageJSON } from 'node:module';
import type { BuildRef } from '@rawdesk/contracts/update';
import { scriptEntryWithNode, sessionEnvironment } from '@rawdesk/driver-claude/capabilities';
import { claudeDriverVersion, claudeSdkVersion } from '@rawdesk/driver-claude/sdk';

const modules = new Map([
  ['agy', '@rawdesk/driver-agy/capabilities'],
  ['codex', '@rawdesk/driver-codex/capabilities'],
]);

function packageVersion(module: string) {
  const path = findPackageJSON(module, import.meta.url);
  return path && JSON.parse(readFileSync(path, 'utf8')).version as string | undefined;
}

export function installedDriver(driver: string) {
  let build: BuildRef | undefined;
  try {
    const root = dirname(dirname(realpathSync(process.argv[1]!)));
    build = JSON.parse(readFileSync(join(root, 'build-manifest.json'), 'utf8')).manifest.build;
  } catch { /* A development or retained launcher need not have an installed manifest. */ }
  const name = modules.get(driver);
  const version = name ? packageVersion(name) : driver === 'claude' ? claudeDriverVersion : undefined;
  return { ...(build && { build, actualHostBuild: build.buildId }), ...(version && { actualDriverVersion: version, resumeEvidenceVersion: resumeEvidenceReportVersion }),
    ...(driver === 'claude' && { sdkVersion: claudeSdkVersion, sharedSessionRecovery: true, sharedEngineContinuation: true }),
    // Before sharedHost was declared, these two native hosts always used the pool.
    legacySharedHost: driver === 'agy' || driver === 'codex',
    sharedHost: !!version, coldStartSerialization: driver === 'agy', singleDeviceSubscription: driver === 'agy',
    boundUsageProbe: driver === 'agy', legacyConfig: driver === 'claude',
    scriptEntryWithNode: driver === 'claude' && scriptEntryWithNode,
    environment: driver === 'claude' ? sessionEnvironment : {}, nativeResumeSetup: !!version, readOnlyMcpAddress: !!version };
}

export function printSessionDeclaration(command: string, driverId: string) {
  const driver = installedDriver(driverId);
  process.stdout.write(JSON.stringify(command === '--session-environment' ? driver.environment : driver));
}
