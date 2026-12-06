import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { cachedProgram } from '../slice-7/approval-programs.js';

// Stage-2's mailbox proxy uses the macOS sampler and Unix signals.
it.runIf(process.platform === 'darwin')('keeps the fixture proxy alive until its detached vendor exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-fxd-'));
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  const address = join(root, 'observer.sock'), pidFile = join(root, 'pid'), result = join(root, 'result');
  const hook = join(root, 'observe-exit.cjs'), observer = createServer();
  let proxy: ReturnType<typeof spawn> | undefined, exited: Promise<unknown> | undefined, vendor: Socket | undefined;
  const signal = AbortSignal.timeout(4500);
  try {
    await once(observer.listen(address), 'listening', { signal });
    writeFileSync(hook, `process.on('exit', () => {
      const fs = require('node:fs');
      try { process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)})), 0); fs.writeFileSync(${JSON.stringify(result)}, 'alive'); }
      catch (error) { fs.writeFileSync(${JSON.stringify(result)}, error.code); }
    });`);
    // The observer signals the proxy as soon as it accepts this connection.
    const script = `const socket = new (require('node:net').Socket)();
      require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.on('SIGTERM', () => socket.write('stopping'));
      socket.on('data', () => process.exit()); socket.on('end', () => process.exit());
      socket.connect(${JSON.stringify(address)});`;
    const bootstrap = { command: process.execPath, args: ['-e', script], env: {}, cwd: root, sockets: root,
      identityProgram: cachedProgram(checkout, 'process-identity'), tree: { launchId: 'proof' } };
    const connected = once(observer, 'connection', { signal });
    proxy = spawn(process.execPath, ['--require', hook, join(checkout, 'apps/supervisor/test/stage-2/task-wire/proxy.cjs')],
      { env: { RAWDESK_TREE_LAUNCH: JSON.stringify(bootstrap) }, stdio: 'ignore' });
    exited = once(proxy, 'exit');
    [vendor] = await connected as [Socket];
    const stopping = once(vendor, 'data', { signal });
    proxy.kill('SIGTERM');
    await stopping;
    vendor.write('finish');
    await exited;
    expect(readFileSync(result, 'utf8')).toBe('ESRCH');
  } finally {
    vendor?.destroy();
    if (proxy?.exitCode === null && proxy.signalCode === null) proxy.kill('SIGTERM');
    await exited;
    if (observer.listening) await new Promise<void>(resolve => observer.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
