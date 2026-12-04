// Both the host and the CLI load the retained build's code. Replacing the
// on-disk fixture does not change the version of either running process.
const build = 'FIXTURE_VERSION';
const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { appendFileSync, closeSync, openSync, readFileSync, realpathSync, unlinkSync } = require('node:fs');
const { join } = require('node:path');
const [mode, root, sessionId, executable] = process.argv.slice(2);
if (mode === '--version') {
  process.stdout.write('vendor-' + build);
} else if (mode === '--proxy-only') {
  process.on('message', message => { if (message.kind === 'detach') process.exit(0); });
  process.on('disconnect', () => process.exit(0));
  process.send({ ready: true });
} else if (mode === '--host') {
  const vendor = spawn(process.execPath, [executable, '--resume', root, sessionId], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: process.env });
  vendor.on('message', report => process.send({ ...report, actualHostBuild: 'build-' + build, actualDriverVersion: 'sdk-' + build }));
  process.on('message', message => vendor.send(message));
  process.on('disconnect', () => { if (vendor.connected) vendor.disconnect(); });
  vendor.on('exit', code => process.exit(code ?? 1));
} else if (mode === '--resume') {
  if (sessionId !== readFileSync(join(root, 'native-session'), 'utf8')) throw Error('Native session missing');
  const lock = join(root, 'native-writer');
  const fd = openSync(lock, 'wx');
  process.on('exit', () => { closeSync(fd); unlinkSync(lock); });
  process.on('disconnect', () => process.exit(0));
  const program = { path: realpathSync(__filename), digest: createHash('sha256').update(readFileSync(__filename)).digest('hex'), version: 'vendor-' + build };
  const identify = () => process.send({ pid: process.pid, vendorSessionId: sessionId, program, autoUpdateDisabled: process.env.DISABLE_AUTOUPDATER });
  identify();
  process.on('message', message => {
    if (message.kind === 'detach') process.exit(0);
    if (message.kind === 'identify') identify();
    if (message.kind === 'input') {
      appendFileSync(join(root, 'effects'), JSON.stringify([build, sessionId, message.letter]) + '\n');
      process.send({ consumed: message.letter });
    }
  });
}
