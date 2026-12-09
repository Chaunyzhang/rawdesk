import { markHostOpen } from './open-timing.js';
import { once } from 'node:events';
import { queryInstalledAccount } from './account-probe.js';
import { serveSharedHost } from './shared-host.js';

if (process.argv[2] === '--session-environment' || process.argv[2] === '--session-version') {
  const { printSessionDeclaration } = await import('./installed-runtime.js');
  printSessionDeclaration(process.argv[2], process.argv[3]!);
}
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
