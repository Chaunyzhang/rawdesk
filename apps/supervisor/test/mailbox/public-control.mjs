// Run against the compiled workspace with a disposable instance and the C stream-json peer.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { macOSLayout, operations } from '@rawdesk/contracts/base';
import { operations as intervention } from '@rawdesk/contracts/intervention/operations';
import { getValidator } from '@rawdesk/contracts/intervention/validate';
import { connectLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { install, until } from './disposable.mjs';
import { claudeDriverVersion } from '../../../../packages/driver-claude/target/src/sdk.js';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/target/test/fixtures/company-like.js';
import { launchAgent, renderLaunchAgent } from '../../target/src/launchd.js';

const task = process.env.S6CTL;
const synthetic = process.env.S6CTL_SYNTHETIC_BOOT === '1';
const limit = 256 * 1024;
test('the C peer exits on process-group SIGINT without a result', async () => {
  const cli = spawn(join(task, 'bin/pressure-cli'), [], { cwd: task, detached: true, stdio: ['pipe', 'pipe', 'inherit'] });
  const closed = once(cli, 'close');
  let output = '';
  cli.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  try {
    cli.stdin.write(JSON.stringify({ type: 'user', uuid: randomUUID(), session_id: randomUUID() }) + '\n');
    await new Promise((resolve, reject) => {
      if (output.includes('"isReplay":true')) { resolve(); return; }
      const onData = () => { if (output.includes('"isReplay":true')) { cleanup(); resolve(); } };
      const onClose = () => { cleanup(); reject(Error('C peer exited before entering the round')); };
      const cleanup = () => { cli.stdout.off('data', onData); cli.off('close', onClose); };
      cli.stdout.on('data', onData);
      cli.once('close', onClose);
    });
    process.kill(-cli.pid, 'SIGINT');
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(output.trim().split('\n').map(line => JSON.parse(line).type), ['system', 'user']);
  } finally {
    if (cli.exitCode === null && cli.signalCode === null) cli.kill('SIGKILL');
    await closed;
  }
});

test('ordinary CLI receives a durable original-ID OS reply with the SDK stopped, then reads the vendor reply and terminal and reuses the same CLI', async () => {
  const home = mkdtempSync(join(task, 'control-'));
  const id = 's6ctl-' + randomUUID().slice(0, 8);
  const agent = launchAgent(id, home);
  const root = macOSLayout.instanceRoot(home, id);
  const endpoint = { instanceId: id, instanceRoot: root };
  const workspace = join(home, 'workspace');
  const configDir = join(home, 'empty-config');
  const log = join(home, 'supervisor.log');
  const env = { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
  const ctl = (...args) => execFileSync('/bin/launchctl', args, { encoding: 'utf8', timeout: 10000 });
  const known = new Map();
  const snapshot = () => JSON.parse(execFileSync(join(task, 'bin/process-identity'), { encoding: 'utf8' }));
  const sameProcess = (a, b) => a && b && a.pid === b.pid && a.startedAtUnixMicros === b.startedAtUnixMicros &&
    a.processGroupId === b.processGroupId;
  let db, child, registered = false, stopped, guardian, sockets, passed = false;

  try {
    install(root, agent.launcher, home);
    sockets = socketDirectory(endpoint);
    mkdirSync(workspace);
    mkdirSync(configDir);
    if (synthetic) {
      const fd = openSync(log, 'a');
      try { child = spawn(agent.launcher, ['--instance=' + id, 'supervisor'], { env, detached: true, stdio: ['ignore', fd, fd] }); }
      finally { closeSync(fd); }
      guardian = child.pid;
    } else {
      const xml = renderLaunchAgent(readFileSync(new URL('../../resources/macos/LaunchAgent.plist', import.meta.url), 'utf8'), id, home);
      const plist = join(home, agent.label + '.plist');
      writeFileSync(plist, xml);
      for (const [key, value] of Object.entries({ EnvironmentVariables: env, StandardOutPath: log, StandardErrorPath: log })) {
        execFileSync('/usr/bin/plutil', ['-insert', key, '-json', JSON.stringify(value), plist]);
      }
      ctl('bootstrap', agent.domain, plist);
      registered = true;
      guardian = await until(() => Number(/\bpid = (\d+)/.exec(ctl('print', agent.service))?.[1]), 'disposable launchd service');
    }
    const ownGuardian = snapshot().find(p => p.pid === guardian);
    assert.ok(ownGuardian);
    known.set(guardian, ownGuardian);
    const client = await until(async () => {
      try { return await connectLocal(endpoint); } catch { return false; }
    }, 'engine discovery');
    const methods = { ...operations, ...intervention };
    function cli(method, target, params = {}, commandId = randomUUID()) {
      const text = execFileSync(agent.launcher, ['--instance=' + id, 'cli', ...methods[method].cli,
        '--target', JSON.stringify(target), '--params', JSON.stringify(params), '--command-id', commandId],
        { encoding: 'utf8', env, timeout: 8000 });
      const reply = JSON.parse(text);
      assert.ok(!reply.error, JSON.stringify(reply));
      return reply;
    }

    const workspaceRef = { ownerDeviceId: client.instance.deviceId, rootId: 'fixture', relativePath: '.' };
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspaceRef, localPath: workspace }]));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ treeUnconfirmedBytes: limit, accounts: { official: { driverId: 'claude',
      executable: join(task, 'bin/pressure-cli'), configDir, model: 'fixture-model', driverVersion: claudeDriverVersion,
      currency: 'USD', estimatedMicros: 10000, estimateSource: 'fixture',
      windows: [{ windowId: 'five_hour', reservedBps: 1 }] } } }));
    const created = cli('organization.create', client.instance, { workspace: workspaceRef }).result;
    const world = created.world;
    const apply = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'organization.apply', target: world,
      params: { requestId: 's6ctl-org', steps: companyLikeApplySteps() } });
    assert.equal(apply.status, 'applied');
    const role = { ...world, roleId: companyLikeIds(world.worldId, 's6ctl-org').coordinatorId };
    const reg = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.registerAccount', target: world,
      params: { execution: client.instance, driverId: 'claude', configRef: 'official', authMode: 'subscription' } });
    assert.equal(reg.status, 'applied');
    const bindings = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'agents.bindings', target: world, params: {} });
    const pmBinding = bindings.roles.find(entry => entry.role.roleId === role.roleId);
    const bound = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'occupancy.selectAgent', target: role,
      expectedVersion: pmBinding.bindingVersion, params: { scope: pmBinding.scope,
        agent: { execution: client.instance, driverId: 'claude' }, loginRef: reg.result.accountRef, occupancyGeneration: pmBinding.occupancyGeneration } });
    assert.equal(bound.status, 'applied');
    db = new DatabaseSync(macOSLayout.worldDatabase(root, world.worldId), { readOnly: true });
    const row = (domain, id) => {
      const found = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
      return found && JSON.parse(found.value_json);
    };
    const readyRounds = () => db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.cancelReady'")
      .all().map(r => JSON.parse(r.value_json).target.round);
    const mail = () => cli('conversation.send', world, { messageId: randomUUID(), conversationId: `owner/${role.roleId}`,
      workspace: workspaceRef, recipients: [role], body: 'Run the local fixture' });
    const read = round => {
      const result = cli('occupancy.controlReadings', role, { round });
      assert.ok(getValidator('#/definitions/ControlReadings')(result));
      return result;
    };
    mail();
    const round = await until(() => readyRounds()[0], 'first round cancelReady');
    const before = read(round);
    assert.ok(!before.lastControl);
    assert.equal(before.live.processes.length, 5);
    const identities = snapshot();
    for (const { pid, rssBytes } of before.live.processes) {
      assert.ok(rssBytes > 0);
      const identity = identities.find(p => p.pid === pid);
      assert.ok(identity);
      known.set(pid, identity);
    }
    const host = before.live.processes.find(p => p.process === 'driverHost');
    stopped = known.get(host.pid);
    process.kill(stopped.pid, 'SIGSTOP');
    writeFileSync(join(workspace, 'start-pressure'), '');
    const full = await until(() => {
      const { live } = read(round);
      return live?.unconfirmedBytes === limit && live;
    }, 'public quota reaches exactly 256 KiB');
    const commandId = 's6ctl/' + randomUUID();
    const reply = cli('occupancy.interrupt', role, { round }, commandId);
    assert.equal(reply.commandId, commandId);
    const evidence = reply.result.treeControl;
    assert.deepEqual(evidence.receipt.tree, full.tree);
    assert.deepEqual(evidence.receipt.round, round);
    assert.equal(evidence.receipt.header.requestId, commandId);
    assert.equal(evidence.receipt.outcome, 'osAcknowledged');
    assert.equal(evidence.receipt.persisted, true);
    assert.ok(evidence.controlMs > 0 && evidence.commitMs > 0);
    assert.equal(reply.result.terminal, undefined);
    assert.equal(reply.result.cancelState, 'sent');
    assert.ok(!reply.result.replyRef);
    assert.deepEqual(row('occupancy.interrupt', round.attemptId), reply.result);
    const paused = read(round);
    assert.equal(paused.live.unconfirmedBytes, limit);
    assert.deepEqual(paused.lastControl, reply.result);
    const raw = paused.live.positions.filter(p => p.stream === 'rawOutput');
    assert.deepEqual(raw.map(p => p.consumer).sort(), ['archive', 'driverHost', 'engine']);
    const atStop = evidence.awaitingVendor.positions;
    assert.deepEqual(atStop.map(p => p.consumer).sort(), ['archive', 'driverHost', 'engine']);
    assert.deepEqual(atStop.find(p => p.consumer === 'driverHost'), raw.find(p => p.consumer === 'driverHost'));
    assert.deepEqual(cli('occupancy.interruptStatus', role, { commandId }), reply.result);
    console.log(JSON.stringify({ synthetic, commandId, round, tree: full.tree, controlMs: evidence.controlMs,
      commitMs: evidence.commitMs, commitSequence: reply.commitSequence, unconfirmedBytes: paused.live.unconfirmedBytes,
      positions: paused.live.positions, processes: paused.live.processes, terminalWhileStopped: null }));
    process.kill(stopped.pid, 'SIGCONT');
    stopped = undefined;
    const end = await until(() => {
      const current = cli('occupancy.interruptStatus', role, { commandId });
      return current.cancelState === 'vendorAcknowledged' && current.terminal && current;
    }, 'vendor terminal after resuming the host');
    assert.deepEqual(end.treeControl, evidence);
    assert.equal(end.terminal.state, 'interrupted');
    assert.deepEqual(row('occupancy.interrupt', round.attemptId), end);
    assert.equal(row('occupancy.attempt', round.attemptId).terminalSourceId, end.terminal.sourceRef);
    const replyPosition = JSON.parse(end.replyRef);
    assert.deepEqual(replyPosition, [full.tree.launchId, 'rawOutput', replyPosition[2], commandId]);
    assert.ok(replyPosition[2] > atStop.find(p => p.consumer === 'driverHost').contiguousThrough);
    const receivedIds = () => readFileSync(join(workspace, 'interrupt-input.ndjson'), 'utf8').trim().split('\n').map(line => {
      const frame = JSON.parse(line);
      assert.deepEqual(frame, { type: 'control_request', request_id: frame.request_id, request: { subtype: 'interrupt' } });
      return frame.request_id;
    });
    assert.deepEqual(receivedIds(), [commandId]);
    const revisions = db.prepare("SELECT commit_sequence, event_json FROM events WHERE event_json->>'$.kind'='occupancy.interrupt' AND event_json->>'$.commandId'=? ORDER BY commit_sequence")
      .all(commandId).map(r => ({ sequence: r.commit_sequence, ...JSON.parse(r.event_json).data }));
    const osCommit = revisions.find(r => r.treeControl?.receipt.persisted).sequence;
    const terminalCommit = revisions.find(r => r.terminal?.sourceRef === end.terminal.sourceRef).sequence;
    assert.ok(terminalCommit > osCommit);
    const vendorCommit = revisions.find(r => r.cancelState === 'vendorAcknowledged').sequence;
    assert.ok(osCommit < vendorCommit && vendorCommit < terminalCommit);
    console.log(JSON.stringify({ commandId, osCommit, vendorCommit, terminalCommit, cancelState: end.cancelState, replyPosition, terminal: end.terminal }));

    mail();
    const next = await until(() => readyRounds().find(r => r.attemptId !== round.attemptId), 'next round cancelReady');
    assert.deepEqual(cli('occupancy.interrupt', role, { round }, commandId).result, end);
    const history = read(round);
    assert.deepEqual(history.lastControl, end);
    assert.equal(history.live, undefined);
    const nextLive = read(next).live;
    assert.deepEqual(nextLive.tree, full.tree);
    const cliPid = nextLive.processes.find(p => p.process === 'cli').pid;
    const originalCli = known.get(before.live.processes.find(p => p.process === 'cli').pid);
    assert.ok(sameProcess(originalCli, snapshot().find(p => p.pid === cliPid)));
    const vendor = id => row('execution.vendorRound', id).vendorSessionId;
    assert.equal(vendor(next.attemptId), vendor(round.attemptId));
    const healthy = cli('occupancy.interrupt', role, { round: next });
    assert.equal(healthy.result.treeControl.receipt.header.requestId, healthy.commandId);
    assert.equal(healthy.result.treeControl.receipt.persisted, true);
    await until(() => {
      const receipt = cli('occupancy.interruptStatus', role, { commandId: healthy.commandId });
      return receipt.cancelState === 'vendorAcknowledged' && receipt.terminal?.state === 'interrupted';
    }, 'healthy host vendor reply and original-round terminal');
    assert.deepEqual(receivedIds(), [commandId, healthy.commandId]);
    console.log(JSON.stringify({ healthyCommandId: healthy.commandId, nextAttempt: next.attemptId, cliPid,
      cliStartedAtUnixMicros: originalCli.startedAtUnixMicros, vendorSessionId: vendor(next.attemptId), inputIds: receivedIds() }));
    passed = true;
  } finally {
    db?.close();
    const live = snapshot();
    // Capture only descendants of this service and the kernel identities in this private inventory.
    const own = new Set(sameProcess(known.get(guardian), live.find(p => p.pid === guardian)) ? [guardian] : []);
    for (let n = -1; n !== own.size;) {
      n = own.size;
      for (const p of live) if (own.has(p.parentPid)) own.add(p.pid);
    }
    for (const p of live) if (own.has(p.pid)) known.set(p.pid, p);
    const inventory = join(root, 'tree-inventory');
    if (existsSync(inventory)) {
      for (const name of readdirSync(inventory).filter(n => n.endsWith('.json'))) {
        const entry = JSON.parse(readFileSync(join(inventory, name), 'utf8'));
        for (const p of [entry.agent, entry.proxy]) if (p) known.set(p.pid, p);
      }
    }
    if (stopped && sameProcess(live.find(p => p.pid === stopped.pid), stopped)) process.kill(stopped.pid, 'SIGCONT');
    if (registered) ctl('bootout', agent.service);
    else if (child && child.exitCode === null && child.signalCode === null) child.kill();
    const remaining = () => snapshot().filter(p => sameProcess(known.get(p.pid), p));
    for (const p of remaining()) {
      try { process.kill(p.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
    await until(() => !remaining().length, 'disposable processes to exit', 6000);
    if (sockets) rmSync(sockets, { recursive: true, force: true });
    if (!passed && existsSync(log)) console.error(readFileSync(log, 'utf8').slice(-5000));
    rmSync(home, { recursive: true, force: true });
  }
});
