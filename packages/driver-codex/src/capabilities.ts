import type { HarnessCapabilities, RuntimeIdentity } from '@rawdesk/contracts/driver';

// Attach the measurement for this executable, login mode and configuration.
// In particular, a callback for one command does not establish full coverage.
export function codexCapabilities(runtime: RuntimeIdentity, runtimeSourceRef: string,
  measured: HarnessCapabilities['features'] = {}): HarnessCapabilities {
  const reference = runtime.driverId === 'codex' && runtime.platform === 'darwin-arm64' &&
    runtime.actualExecutableVersion === '0.171.0' && runtime.authMode === 'subscription';
  const sourceRef = 'fixtures/provider-streams/codex/README.md';
  const observed = { state: 'observedOnly', sourceRef } as const;
  const referenceFeatures: HarnessCapabilities['features'] = reference ? {
    open: observed, resume: observed, intervene: observed, interrupt: observed, settings: observed,
    preExecutionApproval: observed,
  } : {};
  return { runtime, runtimeSourceRef, features: { ...referenceFeatures, ...measured }, subagents: {
    start: { state: 'unknown' }, output: { state: 'unknown' }, terminal: { state: 'unknown' },
    independentStop: { state: 'unknown' }, preExecutionApproval: { state: 'unknown' },
  } };
}

export const codexLaunchArgs = ['app-server', '--stdio'] as const;

// Codex's three native presets, paired with their native sandbox and approvalPolicy combinations.
// Full Access (danger-full-access + never) is Codex's default when no mode is chosen.
export const codexPermissionModes = [
  { mode: 'read-only', displayName: 'Read Only', description: 'Read files and run safe commands; ask before editing or going further.', asks: true, sandbox: 'read-only', approvalPolicy: 'on-request' },
  { mode: 'auto', displayName: 'Auto', description: 'Edit and run commands in the working directory; ask before going beyond it.', asks: true, sandbox: 'workspace-write', approvalPolicy: 'on-request' },
  { mode: 'full-access', displayName: 'Full Access', description: 'Edit files and run commands anywhere without asking.', asks: false, isDefault: true, sandbox: 'danger-full-access', approvalPolicy: 'never' },
] as const;

const defaultCodexMode = codexPermissionModes[2];

export function codexThreadSettings(mode: string | undefined): {
  sandbox: (typeof codexPermissionModes)[number]['sandbox'];
  approvalPolicy: (typeof codexPermissionModes)[number]['approvalPolicy'];
} {
  const matched = codexPermissionModes.find(row => row.mode === mode) ?? defaultCodexMode;
  return { sandbox: matched.sandbox, approvalPolicy: matched.approvalPolicy };
}

export function codexSandbox(mode: string | undefined): (typeof codexPermissionModes)[number]['sandbox'] {
  return codexThreadSettings(mode).sandbox;
}

// In any asking mode, every permission request Codex sends goes straight to the owner.
export function codexAsksOwner(mode: string | undefined): boolean {
  return codexPermissionModes.find(row => row.mode === mode)?.asks === true;
}
