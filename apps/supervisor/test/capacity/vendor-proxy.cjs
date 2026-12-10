// Disposable socket fixture for startTree. Keep reporting the original agent
// identity after its exit, as the installed tree proxy does during early failure.
const { execFileSync, spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { createReadStream, renameSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:net');
const { createInterface } = require('node:readline');

async function main() {
  const options = JSON.parse(process.argv[2]);
  const agent = spawn(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'], { detached: true, stdio: 'ignore' });
  await once(agent, 'spawn');
  try {
    const sample = JSON.parse(execFileSync(options.identityTool, { encoding: 'utf8' }));
    const kernelIdentity = pid => {
      const { rssBytes, ...identity } = sample.find(process => process.pid === pid);
      return identity;
    };
    const identity = kernelIdentity(agent.pid);
    if (options.earlyExit) {
      const exited = once(agent, 'exit');
      agent.kill();
      await exited;
    }
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(process.execPath)) hash.update(chunk);
    const report = { kind: 'tree.identity', tree: options.tree, bootId: options.bootId,
      proxy: kernelIdentity(process.pid), agent: identity, activeRound: options.round,
      executableDigest: hash.digest('hex'), positions: [], fileDescriptorLimit: 1024, unconfirmedBytes: 0 };
    const server = createServer(socket => {
      createInterface({ input: socket }).once('line', line => {
        const request = JSON.parse(line);
        const { sender, receiver } = request.header;
        socket.end(JSON.stringify({ ...report, challenge: request.challenge, header: { ...request.header, sender: receiver, receiver: sender } }) + '\n');
      });
    });
    server.on('error', error => { agent.kill(); throw error; });
    process.on('SIGTERM', () => {
      const done = agent.exitCode !== null || agent.signalCode !== null ? Promise.resolve() : once(agent, 'exit').catch(() => {});
      agent.kill();
      const closed = new Promise(resolve => server.close(resolve));
      void Promise.all([done, closed]).then(() => {
        try { writeFileSync(options.readyFile + '.stopped', ''); } catch {}
        process.exit(0);
      });
    });
    server.listen(options.controlSocket, () => {
      const temp = options.readyFile + '.tmp';
      writeFileSync(temp, JSON.stringify(report), { flag: 'wx' });
      renameSync(temp, options.readyFile);
    });
  } catch (error) {
    agent.kill();
    throw error;
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
