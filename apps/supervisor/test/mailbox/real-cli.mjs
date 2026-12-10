// Drive the production tree sockets with the SDK's installed CLI and a loopback-only model.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { challengeTree, interruptTree, stopTree } from '../../target/src/control.js';
import { translateLine } from '../../../../packages/driver-claude/target/src/events.js';

const require = createRequire(new URL('../../../../packages/driver-claude/package.json', import.meta.url));
const sdk = createRequire(require.resolve('@anthropic-ai/claude-agent-sdk'));
const cli = join(dirname(sdk.resolve('@anthropic-ai/claude-agent-sdk-darwin-' + process.arch + '/package.json')), 'claude');
const identityProgram = join(process.env.S6CTL, 'bin/process-identity');
const snapshot = () => JSON.parse(execFileSync(identityProgram, { encoding: 'utf8' }));

test('real Claude accepts an original-ID tree interrupt between host fragments and opens another turn on the same process', async () => {
  const dir = mkdtempSync(join(process.env.S6CTL, 'real-'));
  const sockets = mkdtempSync('/tmp/s6ctl-cli-');
  const local = { deviceId: 'local-device', instanceId: 's6ctl-real' };
  const tree = { treeId: randomUUID(), launchId: randomUUID(), treeGeneration: 1 };
  const round = { role: { ...local, worldId: 'local-world', roleId: 'pm' }, sessionId: randomUUID(),
    roundId: randomUUID(), attemptId: randomUUID(), occupancyGeneration: 1 };
  const link = { protocolMajor: 1, engineLaunchId: randomUUID(), connectionGeneration: 1, sender: local, receiver: local };
  const header = (requestId = randomUUID()) => ({ ...link, requestId });
  const challenge = () => ({ kind: 'tree.challenge', header: header(), tree, challenge: randomUUID() });
  const controlSocket = join(sockets, 'control.sock');
  const identity = () => challengeTree(controlSocket, challenge());
  const spool = join(dir, 'spool');
  const configFile = join(dir, 'execution.json');
  const first = 'first-' + randomUUID(), second = 'second-' + randomUUID();
  const requests = [], otherTraffic = [], records = [];
  const notify = new Set();
  const signal = () => { for (const fn of [...notify]) fn(); };
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || !/^\/v1\/messages(?:\?|$)/.test(req.url)) {
      otherTraffic.push(req.url);
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.setEncoding('utf8').on('data', chunk => { body += chunk; });
    req.on('end', () => { requests.push({ path: req.url, turn: body.includes(second) ? 2 : body.includes(first) ? 1 : 0 }); signal(); });
    // Leave this HTTP response open until the CLI interrupts it.
  });
  server.on('connect', (req, socket) => { otherTraffic.push(req.url); socket.destroy(); });
  let proxy, agent, input, output, lines, pump, readError;
  function waitEvent(check, label) {
    const found = check();
    if (found) return Promise.resolve(found);
    if (readError) return Promise.reject(readError);
    if (proxy && proxy.exitCode !== null) return Promise.reject(Error('tree proxy exited before ' + label));
    return new Promise((resolve, reject) => {
      const timeout = AbortSignal.timeout(20_000);
      const onExit = () => { cleanup(); reject(Error('tree proxy exited before ' + label)); };
      const onAbort = () => { cleanup(); reject(Error('Timed out waiting for ' + label + ' (HTTP ' + JSON.stringify(requests) + ', output ' + JSON.stringify(records.map(r => [r.msg.type, r.msg.subtype])) + ')')); };
      const onUpdate = () => {
        if (readError) { cleanup(); reject(readError); return; }
        const value = check();
        if (value) { cleanup(); resolve(value); }
      };
      const cleanup = () => {
        notify.delete(onUpdate);
        proxy?.off('exit', onExit);
        timeout.removeEventListener('abort', onAbort);
      };
      notify.add(onUpdate);
      proxy?.once('exit', onExit);
      timeout.addEventListener('abort', onAbort, { once: true });
    });
  }
  async function untilExternal(check, label) {
    const deadline = AbortSignal.timeout(20_000);
    do {
      if (readError) throw readError;
      assert.equal(proxy.exitCode, null, 'tree proxy exited before ' + label);
      const found = await check();
      if (found) return found;
      await delay(20, undefined, { signal: deadline }).catch(() => {}); // test-rules: allow 查询外部 tree-proxy 持久化水位的等待间隔
    } while (!deadline.aborted);
    assert.fail('Timed out waiting for ' + label + ' (HTTP ' + JSON.stringify(requests) +
      ', output ' + JSON.stringify(records.map(r => [r.msg.type, r.msg.subtype])) + ')');
  }
  try {
    mkdirSync(spool);
    writeFileSync(configFile, '{}');
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    const url = 'http://127.0.0.1:' + server.address().port;
    const env = { HOME: dir, CLAUDE_CONFIG_DIR: dir, TMPDIR: dir, PATH: '/usr/bin:/bin',
      ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'local-test-placeholder', DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_TELEMETRY: '1',
      HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url, NO_PROXY: '127.0.0.1,localhost' };
    const version = execFileSync(cli, ['--version'], { cwd: dir, env, encoding: 'utf8' }).trim();
    assert.match(version, /^2\.1\.316\b/);
    const sessionId = randomUUID(), promptId = randomUUID();
    const args = ['--bare', '-p', '--no-session-persistence', '--input-format', 'stream-json', '--output-format', 'stream-json',
      '--verbose', '--tools', '', '--model', 'claude-sonnet-4-5', '--session-id', sessionId];
    proxy = spawn(process.env.S6CTL_PROXY, [], { detached: true, stdio: 'ignore', env: {
      RAWDESK_TREE_LAUNCH: JSON.stringify({ local, header: header(), tree, round, sockets, spool, configFile,
        supervisorPid: process.pid, hostPid: process.pid, enginePid: process.pid, identityProgram, command: cli, args, cwd: dir, env }),
    } });
    await new Promise((resolve, reject) => {
      const target = join(sockets, 'ready');
      if (existsSync(target)) { resolve(); return; }
      const timeout = AbortSignal.timeout(20_000);
      let watcher;
      const done = () => {
        if (!existsSync(target)) return;
        cleanup();
        resolve();
      };
      const onExit = () => { cleanup(); reject(Error('tree proxy exited before tree startup')); };
      const onAbort = () => { cleanup(); reject(Error('Timed out waiting for tree startup')); };
      const cleanup = () => {
        watcher?.close();
        proxy.off('exit', onExit);
        timeout.removeEventListener('abort', onAbort);
      };
      watcher = watch(sockets, done);
      proxy.once('exit', onExit);
      timeout.addEventListener('abort', onAbort, { once: true });
      done();
    });
    const initial = await identity();
    agent = initial.agent;
    assert.ok(agent && agent.parentPid === proxy.pid);
    const boot = process.env.S6CTL_SYNTHETIC_BOOT === '1' ? 's6ctl-fixture-boot'
      : execFileSync('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid'], { encoding: 'utf8' }).trim();
    assert.equal(initial.bootId, boot);
    output = createConnection(join(sockets, 'output.sock'));
    lines = createInterface({ input: output });
    output.once('close', () => lines.close());
    output.write(JSON.stringify(challenge()) + '\n');
    pump = (async () => {
      let partial = Buffer.alloc(0);
      for await (const line of lines) {
        const frame = JSON.parse(line);
        if (frame.stream !== 'stdout') continue;
        const raw = Buffer.concat([partial, Buffer.from(frame.bytesBase64, 'base64')]);
        const end = raw.lastIndexOf(10) + 1;
        partial = raw.subarray(end);
        for (const text of raw.toString('utf8', 0, end).split('\n').filter(Boolean)) {
          records.push({ msg: JSON.parse(text), sequence: frame.sequence });
          signal();
        }
      }
    })().catch(error => { readError = error; signal(); });
    input = createConnection(join(sockets, 'input-ack.sock'));
    await once(input, 'connect');
    const send = frame => input.write(JSON.stringify(frame) + '\n');
    const fragment = (bytes, continued = false) => send({ kind: 'tree.stdin', tree, header: header(), continued,
      bytesBase64: bytes.toString('base64') });
    const user = (id, content) => Buffer.from(JSON.stringify({ type: 'user', uuid: id, session_id: sessionId,
      message: { role: 'user', content }, parent_tool_use_id: null }) + '\n');
    fragment(user(promptId, first));
    await waitEvent(() => requests.some(r => r.turn === 1), 'first local model request');
    const opened = await waitEvent(() => records.find(r => r.msg.type === 'system' && r.msg.subtype === 'init'), 'CLI init');
    assert.equal(opened.msg.session_id, sessionId);

    // A durable ACK on the same input socket proves the proxy has already received the first
    // fragment. Inserting the interrupt inside this string would corrupt both JSON records.
    const next = user(randomUUID(), second);
    const cut = next.indexOf(second) + 4;
    fragment(next.subarray(0, cut), true);
    send({ kind: 'tree.ack', header: header(), tree,
      position: { consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: opened.sequence, gaps: [] } });
    await untilExternal(async () => (await identity()).positions.some(p => p.consumer === 'driverHost' &&
      p.contiguousThrough === opened.sequence), 'host fragment accepted');
    const commandId = 's6ctl/real-' + randomUUID();
    const evidence = await interruptTree(controlSocket, { kind: 'tree.interrupt', header: header(commandId), tree, round });
    assert.equal(evidence.receipt.outcome, 'osAcknowledged');
    assert.equal(evidence.receipt.header.requestId, commandId);
    const ack = await waitEvent(() => records.find(r => r.msg.type === 'control_response' &&
      r.msg.response.request_id === commandId), 'vendor response');
    assert.equal(ack.msg.response.subtype, 'success');
    const end = await waitEvent(() => records.find(r => r.msg.type === 'result' && r.msg.session_id === sessionId), 'original result');
    assert.ok(records.indexOf(ack) < records.indexOf(end));
    const terminal = translateLine({ live: { target: { round, vendorSessionId: sessionId, vendorConnectionGeneration: 1 },
      consumptionId: 'local', pendingRequests: [] }, promptId, messageIds: ['local'], usage: {} },
      { tree }, JSON.stringify(end.msg), end.sequence, Date.now()).find(report => report.kind === 'driver.terminal');
    console.log(JSON.stringify({ version, commandId, controlMs: evidence.controlMs, vendor: ack.msg.response,
      responseSequence: ack.sequence, resultSequence: end.sequence, subtype: end.msg.subtype,
      terminalReason: end.msg.terminal_reason, state: terminal?.state, totalCostUsd: end.msg.total_cost_usd }));
    assert.equal(terminal?.state, 'interrupted');
    assert.equal(end.msg.total_cost_usd, 0);

    const nextRound = { ...round, roundId: randomUUID(), attemptId: randomUUID() };
    const boundary = createConnection(join(sockets, 'round.sock'));
    try {
      boundary.end(JSON.stringify({ tree, header: header(), round: nextRound }) + '\n');
      let reply = '';
      for await (const chunk of boundary) reply += chunk.toString();
      assert.equal(reply, 'ok');
    } finally { boundary.destroy(); }
    fragment(next.subarray(cut));
    await waitEvent(() => requests.some(r => r.turn === 2), 'second local model request');
    await waitEvent(() => records.filter(r => r.msg.type === 'system' && r.msg.subtype === 'init' && r.msg.session_id === sessionId).length === 2,
      'second init on the same session');
    const live = snapshot().find(p => p.pid === agent.pid);
    assert.equal(live?.startedAtUnixMicros, agent.startedAtUnixMicros);
    assert.equal(live.parentPid, proxy.pid);
    assert.deepEqual(requests.map(r => r.turn), [1, 2]);
    assert.deepEqual(otherTraffic, []);
    console.log(JSON.stringify({ cliPid: agent.pid, startedAtUnixMicros: agent.startedAtUnixMicros, sessionId,
      requests, otherTraffic, sameProcess: true, completeFrames: true }));
    const wholeTree = await stopTree(controlSocket, { kind: 'tree.stop', header: header(), tree, round: nextRound });
    assert.equal(wholeTree.receipt.outcome, 'osAcknowledged');
    if (!output.readableEnded) await once(output, 'end');
    await pump;
    console.log(JSON.stringify({ wholeTreeStop: wholeTree.receipt.outcome, stdoutClosed: true,
      secondRoundResults: records.filter(r => r.msg.type === 'result').length - 1 }));
  } finally {
    lines?.close();
    input?.destroy();
    output?.destroy();
    try {
      if (proxy?.pid && proxy.exitCode === null && proxy.signalCode === null) {
        const live = snapshot().find(p => p.parentPid === proxy.pid && p.processGroupId === p.pid);
        if (live && (!agent || (live.pid === agent.pid && live.startedAtUnixMicros === agent.startedAtUnixMicros))) {
          try { process.kill(-live.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
        }
        const exited = once(proxy, 'exit');
        proxy.kill('SIGKILL');
        await exited;
      }
      await pump;
      if (agent) {
        const exists = () => snapshot().some(p => p.pid === agent.pid && p.startedAtUnixMicros === agent.startedAtUnixMicros);
        for (let i = 0; i < 100 && exists(); i++) await delay(25); // test-rules: allow 等待被杀进程从内核进程表消失的轮询兜底
        assert.equal(exists(), false, 'disposable Claude exited');
      }
    } finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      rmSync(sockets, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  }
});
