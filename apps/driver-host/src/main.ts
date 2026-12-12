import { markHostOpen } from './open-timing.js';
import { once } from 'node:events';
import { loginInstalledAgent, queryInstalledAccount } from './account-probe.js';
import { serveSharedHost } from './shared-host.js';
import { randomUUID } from 'node:crypto';
import { installCrashCapture } from '@rawdesk/diagnostics/crash';
import { createDiagnostics, installDiagnostics } from '@rawdesk/diagnostics/log';
import { startMetrics } from '@rawdesk/diagnostics/metrics';

// Hosts the supervisor starts log under its instance root. The variables are
// consumed here so vendor programs started below never inherit them.
const diagnosticsRoot = process.env.RAWDESK_DIAGNOSTICS_ROOT;
const build = process.env.RAWDESK_BUILD ?? 'unknown';
delete process.env.RAWDESK_DIAGNOSTICS_ROOT;
delete process.env.RAWDESK_BUILD;
const serving = !['--session-environment', '--session-version', '--account-status', '--agent-login', '--models'].includes(process.argv[2] ?? '');
if (diagnosticsRoot && serving) {
  const diagnostics = installDiagnostics(createDiagnostics({ root: diagnosticsRoot, component: 'driver-host', build,
    launchId: process.argv[2] === '--shared-host' ? process.argv[3] ?? randomUUID() : randomUUID() }));
  installCrashCapture(diagnostics, { interfaceVersion: 'driver-1' });
  startMetrics(diagnostics);
  diagnostics.note({ kind: 'process', segment: 'driver-host', result: 'started' });
  process.once('exit', code => { diagnostics.note({ kind: 'process', segment: 'driver-host', result: 'exited', code: 'exit-' + code }); diagnostics.flushSync(); });
}

if (process.argv[2] === '--session-environment' || process.argv[2] === '--session-version') {
  const { printSessionDeclaration } = await import('./installed-runtime.js');
  printSessionDeclaration(process.argv[2], process.argv[3]!);
}
else if (process.argv[2] === '--agent-login') await loginInstalledAgent(process.argv[3]!);
else if (process.argv[2] === '--account-status') await queryInstalledAccount(process.argv[3]!);
else if (process.argv[2] === '--models') await (await import('./model-probe.js')).queryInstalledModels(process.argv[3]!);
else if (process.argv[2] === '--shared-host') serveSharedHost(process.argv[3]!);
else {
  const { runClaudeHost } = await import('./claude-host.js');
  const [initial] = await once(process, 'message');
  markHostOpen(initial);
  await runClaudeHost(initial, { connected: () => !!process.connected,
    send: (message, done) => { process.send!(message, undefined, undefined, done); },
    messages: run => { process.on('message', (message: Parameters<typeof run>[0]) => {
      markHostOpen(message);
      run(message);
    }); }, disconnected: run => { process.once('disconnect', run); },
    close: code => { process.exit(code); } });
}
