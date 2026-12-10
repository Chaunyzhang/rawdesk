// Disposable tree service for the public mailbox test. The vendor is a separate real process.
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { readFileSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { join } = require('node:path');
const { createInterface } = require('node:readline');
const { once } = require('node:events');
// Lock the same open file description inherited from the supervisor.
if (process.argv[2] === '--lock-fd') {
  execFileSync(join(__dirname, 'native-tree-proxy'), ['--lock-fd'], { stdio: 'inherit' });
  process.exit(0);
}
const b = JSON.parse(process.env.RAWDESK_TREE_LAUNCH);
const child = spawn(b.command, b.args, { cwd: b.cwd, env: b.env, detached: true, stdio: ['pipe','pipe','pipe'] });
const childExited = new Promise(resolve => {
  child.once('exit', resolve);
  child.once('error', resolve);
});
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  child.kill();
  const force = setTimeout(() => child.kill('SIGKILL'), 1500); // test-rules: allow 收尾兜底：子进程到点不退才强杀，不判测试成败
  try { await childExited; } finally { clearTimeout(force); }
  process.exit(code);
}
process.on('SIGTERM', () => void stop());
process.on('exit', () => child.kill());
(async () => {
  await once(child, 'spawn');
  const sample = JSON.parse(execFileSync(b.identityProgram, { encoding: 'utf8' }));
  const identity = pid => { const { rssBytes, ...value } = sample.find(row => row.pid === pid); return value; };
  const kernel = { proxy: identity(process.pid), agent: identity(child.pid) };
  const executableDigest = createHash('sha256').update(readFileSync(__filename)).digest('hex');
  const servers = [];
  function socket(name, fn) {
    const server = createServer(s => { s.on('error', () => s.destroy()); fn(s, createInterface({ input: s })); });
    servers.push(once(server, 'listening'));
    server.listen(join(b.sockets, name + '.sock'));
  }
  const frames = [];
  let reader, round = b.round, through = 0;
  socket('output', (s, lines) => lines.once('line', () => { reader = s; for (const frame of frames) s.write(frame); }));
  for (const stream of ['stdout','stderr']) createInterface({ input: child[stream] }).on('line', line => {
    const sequence = frames.length + 1;
    const out = JSON.stringify({ kind: 'tree.output', tree: b.tree, header: { ...b.header, requestId: String(sequence) },
      stream, sequence, bytesBase64: Buffer.from(line + '\n').toString('base64'), continued: false }) + '\n';
    frames.push(out); reader?.write(out);
  });
  socket('input-ack', (_s, lines) => lines.on('line', line => {
    const input = JSON.parse(line);
    if (input.kind === 'tree.ack') through = input.position.contiguousThrough;
    if (input.kind === 'tree.stdin') child.stdin.write(Buffer.from(input.bytesBase64, 'base64'));
  }));
  socket('control', (s, lines) => lines.on('line', line => {
    const request = JSON.parse(line);
    const { header, challenge } = request;
    if (request.kind === 'tree.interrupt') {
      const matched = require('node:util').isDeepStrictEqual(request.round, round) && require('node:util').isDeepStrictEqual(request.tree, b.tree);
      const sent = matched && child.kill('SIGINT');
      s.write(JSON.stringify({ kind: 'tree.controlReceipt', tree: b.tree, round, outcome: sent ? 'osAcknowledged' : 'unconfirmed',
        header: { ...header, sender: header.receiver, receiver: header.sender }, persisted: false }) + '\n');
      return;
    }
    s.end(JSON.stringify({ kind: 'tree.identity', tree: b.tree, activeRound: round, ...kernel, executableDigest,
      challenge, header: { ...header, sender: header.receiver, receiver: header.sender }, bootId: 'fixture-boot',
      fileDescriptorLimit: 128, unconfirmedBytes: 0, positions: [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: through, gaps: [] }] }) + '\n');
  }));
  socket('m-url', s => s.end('http://127.0.0.1:12345/fixture-' + b.tree.launchId + '\n'));
  socket('m-engine', s => s.write('http://127.0.0.1:12345/fixture-' + b.tree.launchId + '\n'));
  socket('m-archive', () => {});
  socket('seal', (s, lines) => lines.once('line', () => s.end(JSON.stringify({ tree: b.tree, positions: [], segments: [], gaps: [] }))));
  socket('round', (s, lines) => lines.once('line', line => { round = JSON.parse(line).round; s.end('ok'); }));
  socket('release', (s, lines) => lines.once('line', () => s.end('ok', () => void stop())));
  await Promise.all(servers);
  writeFileSync(join(b.sockets, 'ready'), JSON.stringify({ ...kernel, host: b.hostPid }));
})().catch(error => { console.error(error); void stop(1); });
