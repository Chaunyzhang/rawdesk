import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { collectChildExit, readCrashes } from '../../src/crash.js';

const target = (name: string) => fileURLToPath(new URL('../../target/src/' + name + '.js', import.meta.url));

// The child installs the same capture every RawDesk process installs, then fails on its own or waits to be killed.
const child = (root: string, mode: 'throw' | 'wait') => spawn(process.execPath, ['--input-type=module', '-e', `
  const { createDiagnostics, installDiagnostics } = await import(${JSON.stringify(target('log'))});
  const { installCrashCapture } = await import(${JSON.stringify(target('crash'))});
  const diagnostics = installDiagnostics(createDiagnostics({ root: ${JSON.stringify(root)}, component: 'driver-host', build: 'b7', launchId: 'host-1' }));
  installCrashCapture(diagnostics, { interfaceVersion: 'driver-1', lastSequence: () => 42 });
  function openRound() { throw Object.assign(new Error('vendor said: secret plan'), { code: 'EPIPE' }); }
  if (${JSON.stringify(mode)} === 'throw') setImmediate(openRound);
  else { process.stdout.write('ready\\n'); setInterval(() => {}, 1000); }
`], { stdio: ['ignore', 'pipe', 'pipe'] });

it('leaves a crash summary with the exit evidence when a child throws and when it is killed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-crash-'));
  try {
    const thrower = child(root, 'throw');
    const [code, signal] = await once(thrower, 'exit') as [number, null];
    const thrownId = collectChildExit(root, { component: 'driver-host', pid: thrower.pid, build: 'b7', exitCode: code, signal, collectedBy: 'supervisor' });

    const waiter = child(root, 'wait');
    await once(waiter.stdout!, 'data');
    waiter.kill('SIGKILL');
    const [killedCode, killedSignal] = await once(waiter, 'exit') as [number | null, NodeJS.Signals];
    const killedId = collectChildExit(root, { component: 'driver-host', pid: waiter.pid, build: 'b7', exitCode: killedCode, signal: killedSignal,
      collectedBy: 'supervisor' });
    expect(collectChildExit(root, { component: 'driver-host', pid: 1, build: 'b7', exitCode: null, signal: 'SIGTERM', collectedBy: 'supervisor', expected: true }))
      .toBeUndefined();

    const crashes = readCrashes(root);
    const thrown = crashes.find(crash => crash.crashId === thrownId)!;
    expect(thrown).toMatchObject({ component: 'driver-host', build: 'b7', interfaceVersion: 'driver-1', pid: thrower.pid, origin: 'uncaughtException',
      code: 'EPIPE', exitCode: 1, lastSequence: 42, collectedBy: 'supervisor' });
    expect(thrown.stack).toContain('openRound');
    expect(JSON.stringify(thrown)).not.toContain('secret plan');
    expect(crashes.find(crash => crash.crashId === killedId)).toMatchObject({ origin: 'exit', signal: 'SIGKILL', pid: waiter.pid });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
