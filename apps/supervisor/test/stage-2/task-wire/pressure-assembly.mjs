// Run after pnpm build, from the repository root. The only vendor is the
// disposable Claude stream-json peer, behind the installed driver host and Rust proxy.
import assert from 'node:assert/strict';
import { fork, execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { macOSLayout } from '@rawdesk/contracts/base';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { controlClockMs, startProcessTiming } from '@rawdesk/diagnostics/control-timing';
import { pinReferences } from '@rawdesk/artifact-store/pin-references';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { hostDispatch, dispatchControls } from '../../../target/src/host-dispatch.js';
import { hostSessions } from '../../../target/src/host-session.js';
import { hostTools } from '../../../target/src/host-tools.js';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { hostTrees } from '../../../target/src/host-trees.js';
import { launchMessages, reportMessages } from '../../../target/src/host-messages.js';
import { deviceInventoryRoot, inventoryKey } from '../../../target/src/inventory.js';
import { reapFixtureProcesses, recordFixtureProcess } from '../../../target/test/stage-2/task-wire/fixture-processes.js';
const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));

const { claudeDriverVersion } = createRequire(join(checkout, 'apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk');
const requireEngine = createRequire(join(checkout, 'apps/engine/package.json'));
const { canonicalOwnerJSON, challengeRequest } = requireEngine('@rawdesk/command-runtime/owner-authorize');
const { buildPublicKeyFile } = requireEngine('@rawdesk/command-runtime/update-ports');
const { stableOrgEntityId, stableOrgObjectId } = requireEngine('@rawdesk/organization/org');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const put = (file, value) => writeFileSync(file, JSON.stringify(value));
async function bounded(work, wait, ms = 120000) {
  let deadline;
  const heartbeat = setInterval(() => console.error('Pressure fixture waiting for', wait), 15000);
  try {
    return await Promise.race([work, new Promise((_, reject) => {
      deadline = setTimeout(() => reject(Error('Timed out waiting for ' + wait)), ms);
    })]);
  } finally { clearTimeout(deadline); clearInterval(heartbeat); }
}
function until(read, label) {
  const deadline = Date.now() + 120000;
  return bounded((async () => {
    do { const result = await read(); if (result) return result; await sleep(50); } while (Date.now() < deadline);
    throw Error('Timed out waiting for ' + label);
  })(), label);
}
export async function openPressureGroup({ trees: size, hotPercent }, { recycleProbe = false, treeUnconfirmedBytes, beforeRegisterHost, progress = () => {} } = {}) {
  // A formal run uses the holder's real kernel counters and boot identity.
  execFileSync('/usr/sbin/sysctl', ['-n', 'kern.maxproc', 'kern.maxfiles', 'kern.num_files', 'kern.bootsessionuuid']);
  const home = mkdtempSync(join(process.env.RAWDESK_TEST_PRESSURE_PARENT ?? tmpdir(), 'rd-pressure-'));
  const local = { deviceId: 'local', instanceId: 'pressure-' + randomUUID().slice(0,8) };
  const root = macOSLayout.instanceRoot(home, local.instanceId);
  mkdirSync(root, { recursive: true });
  const endpoint = { instanceId: local.instanceId, instanceRoot: root };
  const sockets = socketDirectory(endpoint), bin = join(root, 'bin'), cfg = join(root, 'account');
  const hosts = new Map(), writers = new Map(), connections = new Set(), transfers = new Map();
  const owner = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = owner.publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  const key = randomUUID(), launch = 'pressure-engine', build = { buildId: 'pressure', artifactDigest: '1'.repeat(64) };
  const directory = recycleProbe ? join(root, macOSLayout.versionDirectory(build.buildId, build.artifactDigest)) : root;
  const registration = { ...local, engineLaunchId: launch }, updateId = randomUUID();
  const workspaceRef = { ownerDeviceId: local.deviceId, rootId: 'office', relativePath: '.' };
  const PRESSURE_APPLY_ID = 'pressure-org';
  const orgIdFor = () => stableOrgEntityId(world.worldId, PRESSURE_APPLY_ID, 'company');
  let scope = { scope: 'node', scopeId: 'business' };
  const roleIdFor = name => stableOrgObjectId(world.worldId, orgIdFor(), 'role', name);
  let client;
  let engine, db, server, discovery, world, writer, database, stopTiming, startedMs;
  let draining = false, closing = false, hostToolsForClose;
  const carriers = new Set(), dispatches = new Set();
  const lateOpened = Promise.withResolvers();
  const writerCall = async (writer, action, value) => (await cmd('runtime.writerControl', writer.world, { key, writer, action, value })).result;
  async function cmd(method, target, params, expectedVersion) {
    const receipt = await bounded(client.command({ protocolMajor: 1, commandId: randomUUID(), method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) }), method + ' ' + (params.action ?? '') + ' ' + (target.roleId ?? target.worldId ?? target.instanceId)).catch(error => { throw Error(method + ' ' + JSON.stringify(error), { cause: error }); });
    if ('error' in receipt) throw Error(method + ' ' + JSON.stringify(receipt.error));
    return receipt;
  }
  async function signed(method, targetId, params, expectedVersion) {
    const request = { commandId: randomUUID(), protocolMajor: 1, method, target: world, expectedVersion, params };
    const { result: challenge } = await cmd('owner.challenge', world, challengeRequest(request, targetId));
    return { ...request, params: { ...params, proof: { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), owner.privateKey).toString('base64') } } };
  }
  const fixture = import.meta.dirname, proxyExecutable = join(bin, 'rawdesk-tree-proxy');
  const dir = path => mkdirSync(path, { recursive: true });
  const marks = new Map(), children = new Map();
  function mark(id, attemptId, stage, at) {
    const value = marks.get(id) ?? { requestId: id, attemptId, enteredMs: null, osReceiptMs: null,
      commitQueuedMs: null, committedMs: null, vendorReplyMs: null, terminalMs: null };
    assert.equal(value.attemptId, attemptId);
    value[stage] = at;
    marks.set(id, value);
  }
  async function stopEngine() {
    if (engine && engine.exitCode === null && !engine.signalCode) {
      const dead = once(engine, 'exit');
      const force = setTimeout(() => engine.kill('SIGKILL'), 5000);
      try { engine.kill(); await bounded(dead, 'engine exit PID ' + engine.pid, 10000); } finally { clearTimeout(force); }
    }
    rmSync(join(sockets, macOSLayout.engineSocket(launch)), { force: true });
  }
  const readCard = approvalId => client.query({ commandId: randomUUID(), protocolMajor: 1, method: 'approvals.read',
    target: world, params: { approvalId } });
  async function pendingRejection(expectedRound) {
    const action = db?.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.action'").get();
    if (!action) return;
    const { binding, bindingDigest } = JSON.parse(action.value_json);
    if (expectedRound) assert.deepEqual(binding.originalAction.round, expectedRound);
    const approvalId = 'approval/' + binding.actionId;
    const card = await readCard(approvalId);
    if (card.approval.state === 'pending') {
      const host = [...hosts.values()].find(h => h.open.permit.binding.round.attemptId === binding.originalAction.round.attemptId);
      if (!host) return;
      assert.deepEqual(binding.originalAction.round, host.open.permit.binding.round);
      return signed('approvals.reject', approvalId, { approvalId, actionId: binding.actionId, bindingDigest, reason: 'decline original request' }, card.version);
    }
  }
  let disposal;
  const close = () => disposal ??= dispose();
  function abandoned() {
    closing = true;
    void close().catch(error => console.error('Abandoned pressure fixture', error)).finally(() => process.exit(1));
  }
  if (process.send) process.once('disconnect', abandoned);
  async function dispose() {
    process.off('disconnect', abandoned);
    rmSync(join(root, 'hold-archive'), { force: true });
    draining = true;
    lateOpened.resolve();
    let timer;
    const pendingMoves = new Set([...hosts.values()].map(host => host.tree.launchId));
    const moves = Promise.all([...hosts.values()].map(async host => {
      await host.vendor?.beforeOpen();
      pendingMoves.delete(host.tree.launchId); timer?.refresh();
    }));
    const engineLive = () => engine?.exitCode === null && !engine.signalCode;
    async function drain() {
      if (!engineLive()) return false;
      if ([...hosts.values()].some(host => host.child.connected)) {
        const request = await pendingRejection();
        if (request) {
          try { assert.equal((await client.command(request)).status, 'applied'); }
          catch (error) {
            if (error.error?.code !== 'WRITE_CONFLICT' || (await readCard(request.params.approvalId)).approval.state === 'pending') throw error;
          }
        }
      }
      await moves;
      return true;
    }
    let drained = false;
    try {
      drained = await Promise.race([drain(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('Fixture handoffs stopped making progress before shutdown ' + [...pendingMoves])), 30000);
      })]);
    } finally {
      clearTimeout(timer); timer = undefined;
      closing = true;
      server?.close();
      const owned = [...hosts.values()];
      for (const host of owned) host.closing = true;
      try {
        await bounded(Promise.allSettled(owned.map(host => host.start)), 'host start during shutdown ' + owned.map(h => h.tree.launchId), 30000);
        if (engineLive()) await bounded(Promise.all(owned.map(host => hostToolsForClose?.forgetHost(host.child))), 'close host tools ' + owned.map(h => h.tree.launchId), 30000);
      } finally {
        for (const host of owned) host.child.kill?.();
        // A timed-out transfer may be waiting on either carrier's IPC.
        // Disconnect them before joining it so its rollback can use the live inventory.
        if (!drained) for (const pid of carriers) {
          try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        try { await stopEngine(); }
        finally {
          for (const socket of connections) socket.destroy();
          try {
            await bounded(Promise.allSettled([moves, ...dispatches]), 'join transfers and dispatches ' + [...pendingMoves], 30000);
          } finally {
            await reapFixtureProcesses(root);
            try { if (discovery) await bounded(discovery.close(), 'close supervisor discovery', 30000); }
            finally {
              db?.close(); stopTiming?.();
              rmSync(sockets, { recursive: true, force: true });
              rmSync(home, { recursive: true, force: true });
            }
          }
        }
      }
    }
  }
  try {
    for (const d of [root, sockets, bin, cfg, join(root, 'work')]) dir(d);
    cpSync(join(checkout, 'apps/tree-proxy/target/release/rawdesk-tree-proxy'), proxyExecutable);
    if (process.env.RAWDESK_TEST_PROCESS_IDENTITY) cpSync(process.env.RAWDESK_TEST_PROCESS_IDENTITY, join(bin, 'process-identity'));
    else execFileSync('/usr/bin/xcrun', ['clang','-std=c17',join(checkout, 'packages/process-platform/native/macos/process-identity.c'),'-lproc','-o',join(bin,'process-identity')]);
    const preload = join(root, 'pressure-preload.cjs');
    cpSync(join(fixture, 'pressure-preload.cjs'), preload);
    if (recycleProbe) writeFileSync(join(root, 'recycle-probe'), '');
    writeFileSync(join(root, 'control-timing.cjs'), 'module.exports = require(' + JSON.stringify(fileURLToPath(import.meta.resolve('@rawdesk/diagnostics/control-timing'))) + ')');
    writeFileSync(join(bin, 'driver-host.js'), 'require(' + JSON.stringify(preload) + ');import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    const vendor = readFileSync(join(checkout, 'apps/supervisor/target/test/stage-2/task-35/pressure-vendor.js'), 'utf8').replace(/^#![^\n]*\n/, '');
    writeFileSync(join(bin, 'vendor'), '#!' + process.execPath + '\n' + vendor, { mode: 0o700 });
    if (recycleProbe) {
      dir(directory);
      cpSync(bin, join(directory, 'bin'), { recursive: true });
      put(join(directory, 'build-manifest.json'), { manifest: { build } });
    }
    put(join(root, 'local-identity.json'), { instance: local, key });
    client = engineAt(endpoint, launch);
    put(join(root, 'workspace-roots.json'), [{ ...workspaceRef, localPath: join(root, 'work') }]);
    put(join(root, 'owner-control.json'), { controlId: 'fixture-owner', publicKey: point.toString('base64') });
    writeFileSync(join(root, buildPublicKeyFile), point);
    put(join(root, 'execution.json'), { treeUnconfirmedBytes, accounts: { official: { executable: join(bin, 'vendor'), configDir: cfg, driverId: 'claude',
      driverVersion: claudeDriverVersion, model: 'pressure-fixture', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] } } });
    const names = Array.from({ length: size }, (_, i) => 'pressure-' + i);
    const orgRef = { key: 'company' };
    const pressureScope = { key: 'business' };
    const pressureSteps = [
      { op: 'org', key: 'company', displayName: '压测组织' },
      { op: 'node', key: 'business', org: orgRef, displayName: '压测单元', kind: 'unit', carriesBudget: true, carriesCredentials: true, executionScope: pressureScope },
      { op: 'role', key: 'leader', org: orgRef, displayName: '统筹岗位', executionScope: pressureScope, responsibility: '统筹压测协作', prompt: '你是压测里的统筹岗位。' },
    ];
    for (const name of names) {
      dir(join(root, 'work', name));
      if (recycleProbe) writeFileSync(join(root, 'work', name, 'recycle-rounds'), '');
      pressureSteps.push({
        op: 'role',
        key: name,
        org: orgRef,
        displayName: name,
        executionScope: pressureScope,
        responsibility: '执行压测事项 ' + name,
        prompt: '你是压测角色 ' + name + '。',
      });
      pressureSteps.push({ op: 'link', org: orgRef, kind: 'link', from: { key: 'leader' }, to: { key: name }, responsibility: '压测协作衔接' });
    }
    const supervisor = { children, endpointFor: () => registration }, resolvingSeats = new Set();
    const tools = hostTools({ sockets, hosts, gitTools: await resolveGitTools(), writers, transfers, writerCall, local, supervisor });
    hostToolsForClose = tools;
    const services = { instanceRoot: root, versionRoot: directory, local, sockets, hosts, stopping: () => closing, onError: console.error,
      writers, transfers, writerCall, resolvingSeats, supervisor, tools, retire() {} };
    const { releaseSeatTree, treeControl, holder } = hostTrees({ ...services, markControl: mark });
    const launchHandlers = launchMessages(services);
    const messages = new Map(Object.entries({ ...launchHandlers, async opened(session, message) {
      if (recycleProbe && world && session.current.seat.role.roleId === roleIdFor(names[0])) await lateOpened.promise;
      if (!draining) return launchHandlers.opened(session, message);
    }, ...tools.messages, ...reportMessages({ ...services, closeToolReports: services.tools.closeToolReports }) }));
    const serveHost = hostSessions({ ...services, messages, releaseSeatTree });
    const dispatch = hostDispatch({ ...services, key,
      async recordHost(pid) {
        await recordFixtureProcess(root, pid);
        await beforeRegisterHost?.(pid);
        if (closing) throw Error('Pressure fixture is closing');
        carriers.add(pid);
        return async () => { carriers.delete(pid); };
      },
      ...(recycleProbe && { async verifyBuild(requested) { assert.deepEqual(requested, build); } }), releaseSeatTree, serveHost, handlers: new Map(Object.entries({
      ...dispatchControls(services), treeControl, holder, approval: tools.approval,
    })) });
    const path = join(sockets, 'dispatch-' + launch + '.sock');
    server = createServer(s => {
      s.on('error', () => {});
      connections.add(s); s.once('close', () => connections.delete(s));
      const work = dispatch(s, directory, launch).catch(error => s.destroy(error));
      dispatches.add(work); void work.then(() => dispatches.delete(work));
    });
    server.listen(path); await once(server, 'listening');
    discovery = await listenLocal(endpoint, 'supervisor', async function* ({ kind }) { if (kind === 'discover') yield registration; });
    async function boot(initial) {
      engine = fork(join(checkout, 'apps/engine/target/src/main.js'), ['--instance=' + local.instanceId], { cwd: root,
        execArgv: ['--require', preload], env: { PATH: process.env.PATH, HOME: root, RAWDESK_EXECUTION_LINK: key }, stdio: ['ignore','ignore','inherit','ipc'] });
      children.set(launch, engine);
      const ready = Promise.race([once(engine, 'message'),
        once(engine, 'exit').then(([code]) => { throw Error('Engine exited before registration: ' + code); })]);
      engine.send({ instance: local, endpoint, launch, presets: '', previous: [], initial, buildId: basename(root), build });
      await bounded(Promise.all([recordFixtureProcess(root, engine.pid), ready]), 'engine registration PID ' + engine.pid);
    }
    await boot([]);
    ({ result: { world } } = await cmd('organization.create', local, { workspace: workspaceRef }));
    await cmd('organization.apply', world, { requestId: PRESSURE_APPLY_ID, steps: pressureSteps });
    scope = { scope: 'node', worldId: world.worldId, scopeId: stableOrgObjectId(world.worldId, orgIdFor(), 'node', 'business') };
    writer = { world, engineLaunchId: launch, writerEpoch: 1, build };
    database = { world, path: macOSLayout.worldDatabase(root, world.worldId) };
    // Seed only the unpublished update ticket, with the world writer stopped.
    await stopEngine();
    const seed = openWorldDatabase(database);
    try {
      const commandId = randomUUID();
      worldTransactions(seed, world).commit({ commandId, protocolMajor: 1, method: 'runtime.registerMerge', target: world, params: {} },
        { source: local, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
          tx.apply({ rows: [{ ref: { domain: 'runtime.updateTicket', id: updateId }, next: { version: 1, value: { world, updateId, consumption: { consumptionId: updateId } } } }] });
          return { status: 'applied', commandId, result: {}, commitSequence: tx.commitSequence };
        });
    } finally { seed.close(); }
    await boot([world]); writers.set(world.worldId, writer); await writerCall(writer, 'run', {});
    db = new DatabaseSync(database.path, { readOnly: true });
    const { result: { accountRef } } = await cmd('occupancy.registerAccount', world, { execution: local, driverId: 'claude', configRef: 'official', authMode: 'subscription' });
    const rule = await signed('approvals.setRules', 'approvals.rules:' + world.worldId, { rules: [{ ruleId: 'publish',
      operation: 'Bash', parameters: { command: 'publish' } }] }, 0);
    assert.equal((await client.command(rule)).status, 'applied');
    const bound = new Map();
    async function sample(host, signal) {
      const peer = createConnection({ path, signal });
      peer.write(JSON.stringify({ token: key, treeControl: { action: 'pressure', tree: host.tree, round: host.open.permit.binding.round, requestId: randomUUID() } }) + '\n');
      let buffer = '';
      for await (const chunk of peer) buffer += chunk.toString();
      const result = JSON.parse(buffer); assert.ok(result.value, buffer); return result.value;
    }
    const trees = [];
    async function startTree([i, name]) {
      if (closing) throw Error('Fixture closed before opening ' + name);
      const roleId = roleIdFor(name);
      progress('open ' + roleId);
      const role = { ...world, roleId }, workspace = { ...workspaceRef, relativePath: name };
      await cmd('occupancy.selectAgent', role, { scope: { ...scope, worldId: world.worldId }, occupancyGeneration: 0,
        agent: { execution: local, driverId: 'claude' }, loginRef: accountRef, model: 'pressure-fixture' }, 0);
      await cmd('conversation.send', world, { ...scope, worldId: world.worldId, workspace, recipients: [role], mentions: [role], messageId: roleId,
        conversationId: roleId, body: i === 0 ? 'pressure-card' : 'pressure-hold' });
      const work = join(root, 'work', name);
      const host = await until(() => existsSync(join(work, 'vendor-inputs')) && [...hosts.values()].find(h => h.verified && h.seat.role.roleId === roleId), roleId);
      const { identity } = await bounded(sample(host), 'initial pressure snapshot ' + roleId + ' ' + host.tree.launchId);
      bound.set(identity.tree.launchId, host);
      trees[i] = { identity, workspace: work, hot: i < size * hotPercent / 100 };
    }
    // Keep the approval tree last. Bound simultaneous SDK launches and join
    // every in-flight starter before cleanup on a partial setup failure.
    const ordered = [...names.entries()].reverse();
    const width = 4;
    for (let i = 0; i < ordered.length - 1; i += width) {
      const batch = await Promise.allSettled(ordered.slice(i, Math.min(i + width, ordered.length - 1)).map(startTree));
      for (const result of batch) if (result.status === 'rejected') throw result.reason;
    }
    await startTree(ordered.at(-1));
    const settings = json(join(root, 'writer-settings'));
    const configs = new Map();
    const baseline = { database, instanceRoot: root, engineLaunchId: launch, write: value => writerCall(writer, 'baselineMutation', value),
      async configurationFile(version) {
        const { contents } = await writerCall(writer, 'configurationBytes', version);
        const digest = hash(contents); configs.set(digest, contents); return { file: digest, digest };
      },
      async pinReferences(files, dest) {
        const configuration = mkdtempSync(join(dest, '.config-'));
        try { for (const [digest, content] of configs) writeFileSync(join(configuration, digest), content);
          return await pinReferences(files, dest, { configuration, asset: join(dirname(database.path), 'artifacts'), segment: join(root, 'archive') });
        } finally { rmSync(configuration, { recursive: true, force: true }); }
      },
      updater: { async signBaseline(manifest) { const content = Buffer.from(canonicalOwnerJSON(manifest));
        return { manifest, proof: { manifestDigest: hash(content), publicKeyRef: 'sha256:' + hash(point), signature: sign('sha256', content, owner.privateKey).toString('base64') } }; } } };
    return { trees, approvalRound: trees[0].identity.activeRound, endpoint, proxyExecutable, enginePid: engine.pid,
      peer(tree) { const host = bound.get(tree.identity.tree.launchId); return { pid: host.child.pid,
        checkpoint: json(join(root, 'trees', host.tree.launchId, 'driver.json')) }; },
      async waitForRecycledPeer(tree, previous) {
        const { child } = bound.get(tree.identity.tree.launchId);
        const abort = new AbortController();
        const { signal } = abort;
        const ready = new Promise((resolve, reject) => {
          function resumed(message) {
            if (message.method !== 'reportsResumed' || child.pid === previous) return;
            if (message.error) reject(Error(message.error));
            else resolve(child.pid);
          }
          child.on('message', resumed);
          signal.addEventListener('abort', () => child.off('message', resumed), { once: true });
        });
        try {
          return await Promise.race([
            ready,
            once(child, 'exit', { signal }).then(() => { throw Error('Tree exited during recycle'); }),
            once(engine, 'exit', { signal }).then(() => { throw Error('Engine exited during recycle'); }),
          ]);
        } finally { abort.abort(); }
      },
      roundFailure(roleId) {
        return db.prepare("SELECT value_json->>'$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='execution.invalidReport' AND value_json->>'$.sourceRole.roleId'=?").get(roleId)?.body;
      },
      registerWaitingTree() { lateOpened.resolve(); },
      async stopOriginalChild(tree) {
        const checkpoint = json(join(root, 'trees', tree.identity.tree.launchId, 'driver.json'));
        const { runtime, target } = checkpoint.admission.opened;
        assert.equal(runtime.actualHostBuild, build.buildId);
        assert.equal(runtime.actualExecutableVersion, '1.0.0');
        const page = await client.query({ commandId: randomUUID(), protocolMajor: 1, method: 'activity.query',
          target: world, params: { roleId: target.round.role.roleId } });
        const child = page.events.find(e => e.kind === 'activity.roleSnapshot').data.children.find(c => c.child.taskId === 'child-before-recycle');
        assert.deepEqual(child.target, target);
        const calibration = mkdtempSync(join(root, 'calibration-'));
        try {
          writeFileSync(join(calibration, 'recycle-rounds'), '');
          const prompt = { type: 'user', uuid: randomUUID(), session_id: randomUUID(),
            message: { role: 'user', content: JSON.stringify({ inputs: [{ body: 'pressure-hold' }] }) } };
          const stop = id => ({ type: 'control_request', request_id: randomUUID(), request: { subtype: 'stop_task', task_id: id } });
          const wrong = stop('another-child'), right = stop(child.child.taskId), followup = { ...prompt, uuid: randomUUID() };
          const initialize = { type: 'control_request', request_id: randomUUID(), request: { subtype: 'initialize' } };
          const rows = execFileSync(join(bin, 'vendor'), [], { cwd: calibration, env: {}, encoding: 'utf8', timeout: 5000,
            input: [initialize, prompt, wrong, right, followup].map(frame => JSON.stringify(frame) + '\n').join('') }).trim().split('\n').map(line => JSON.parse(line));
          assert.equal(rows.find(row => row.response?.request_id === wrong.request_id)?.response.subtype, 'error');
          assert.equal(rows.find(row => row.response?.request_id === right.request_id)?.response.subtype, 'success');
          assert.equal(json(join(calibration, 'child-stopped')).request.task_id, child.child.taskId);
          assert.ok(rows.some(row => row.isReplay && row.uuid === followup.uuid && row.session_id === prompt.session_id));
        } finally { rmSync(calibration, { recursive: true, force: true }); }
        put(join(directory, 'subagent-stop-measurements.json'), [{ runtime, feature: 'subagent.independentStop',
          state: 'supported', sourceRef: 'fixture/pressure-vendor/1.0.0/stop_task' }]);
        return cmd('occupancy.stopSubagent', target.round.role, { parent: target, subagentId: child.subagentId });
      },
      migratedReports(round, host, originalChildId) {
        const facts = db.prepare("SELECT value_json->>'$.fact' AS fact FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.target.round.attemptId'=?")
          .all(round.attemptId).map(row => JSON.parse(row.fact));
        assert.ok(facts.some(f => f.kind === 'driver.accountState' && f.account.state === 'available' && f.session.driverLaunchId === host));
        const children = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.subagentReceipt' AND value_json->>'$.target.round.attemptId'=?")
          .all(round.attemptId).map(row => JSON.parse(row.value_json));
        const terminal = db.prepare(`SELECT value_json->>'$.commitSequence' AS seq FROM current_rows WHERE domain='execution.report'
          AND value_json->>'$.fact.target.round.attemptId'=? AND value_json->>'$.fact.kind'='driver.subagent'
          AND value_json->>'$.fact.child.taskId'='child-before-recycle' AND value_json->>'$.fact.event'='terminal'
          AND value_json->>'$.fact.terminal'='stopped'`).get(round.attemptId);
        assert.ok(terminal && children.some(c => c.subagentId === originalChildId && c.session.driverLaunchId === host &&
          c.commitSequence === terminal.seq), 'missing committed stopped receipt from the replacement for the original child');
        const migrated = children.filter(c => c.subagentId !== originalChildId);
        assert.equal(migrated.length, 2);
        assert.ok(migrated.every(c => c.subagentId && c.session.driverLaunchId === host));
      },
      terminal(round) {
        const value = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(round.attemptId);
        return value && JSON.parse(value.value_json).terminalSourceId;
      },
      async nextRound(tree) {
        const { role } = tree.identity.activeRound, messageId = randomUUID();
        await cmd('conversation.send', world, { ...scope, worldId: world.worldId, workspace: { ...workspaceRef, relativePath: basename(tree.workspace) },
          recipients: [role], mentions: [role], messageId, conversationId: role.roleId, body: 'continue original session' });
        return messageId;
      },
      async release(tree) {
        const id = tree.identity.tree.launchId, host = hosts.get(id);
        assert.ok(host?.verified);
        await releaseSeatTree({ ...host.seat, tree: host.tree });
        const file = join(deviceInventoryRoot(root, local.instanceId), 'host-pool', inventoryKey([local.deviceId]), inventoryKey([local.instanceId, id]) + '.json');
        assert.equal(json(file).state, 'released');
        assert.ok(!hosts.has(id));
      },
      databaseSettings: settings, workspaceRef, baseline, updateId,
      pauseVersion(role) { return Number(db.prepare("SELECT version FROM current_rows WHERE domain='occupancy.dispatch' AND id=?").get(role.roleId)?.version ?? 0); },
      async verifyDecision() {
        const file = join(trees[0].workspace, 'pressure-decisions');
        const evidence = await until(() => existsSync(file) && json(file), 'original denied callback');
        assert.equal(evidence.pid, trees[0].identity.agent.pid);
        assert.equal(evidence.response.request_id, 'pressure-card');
        assert.equal(evidence.response.response.hookSpecificOutput.permissionDecision, 'deny');
        return evidence;
      },
      async rejection() {
        return until(() => pendingRejection(trees[0].identity.activeRound), 'original approval');
      },
      async holdConsumers() {
        startedMs = controlClockMs(); stopTiming = startProcessTiming();
        writeFileSync(join(root, 'sample-active'), ''); writeFileSync(join(root, 'hold-archive'), '');
        for (const pid of [engine.pid, ...carriers]) {
          // A newly forked replacement installs its signal handler before
          // publishing ready, then reads sample-active itself.
          if (pid !== engine.pid && !existsSync(join(root, 'sampler-ready-' + pid))) continue;
          try { process.kill(pid, 'SIGUSR2'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        await until(() => [engine.pid, ...carriers].every(pid => existsSync(join(root, 'sampling-' + pid))), 'process samplers');
      },
      sample: (tree, signal) => sample(hosts.get(tree.identity.tree.launchId), signal),
      async resumeConsumers() { rmSync(join(root, 'hold-archive'), { force: true }); },
      async controlMarks(id) { const value = marks.get(id); assert.ok(value, 'No original control marks for ' + id); return value; },
      async finishLoad() {
        const processes = [{ ...stopTiming(), process: 'supervisor' }]; stopTiming = undefined;
        rmSync(join(root, 'sample-active'));
        // A host may have drained during the run. Its exit hook saved its own
        // sample; a replacement starts sampling as soon as its process loads.
        const pids = new Map([[engine.pid, 'engine']]);
        for (const file of readdirSync(root).filter(name => /^sampling-\d+$/.test(name))) {
          const pid = Number(file.slice('sampling-'.length));
          if (!pids.has(pid)) pids.set(pid, 'driverHost');
        }
        const signalled = new Set();
        await until(() => {
          for (const [pid, name] of pids) {
            const file = join(root, 'timing-' + pid);
            if (existsSync(file)) {
              processes.push({ ...json(file), process: name });
              pids.delete(pid);
            } else if (!signalled.has(pid) && (pid === engine.pid || carriers.has(pid))) {
              try { process.kill(pid, 'SIGUSR2'); signalled.add(pid); }
              catch (error) { if (error.code !== 'ESRCH') throw error; }
            }
          }
          return !pids.size;
        }, 'process timing');
        const writes = new Map();
        for (const file of readdirSync(root).filter(f => f.startsWith('trace-'))) {
          for (const line of readFileSync(join(root, file), 'utf8').trim().split('\n').filter(Boolean)) {
            const { requestId, method, attemptId, stage, at } = JSON.parse(line);
            if (method === 'occupancy.interrupt' && stage === 'enteredMs') mark(requestId, attemptId, stage, at);
            if (method === 'conversation.send') {
              const row = writes.get(requestId) ?? { requestId }; row[stage] = at; writes.set(requestId, row);
            }
          }
        }
        const ordinary = [...writes.values()].filter(row => row.queuedMs >= startedMs && [row.queuedMs,row.startedMs,row.committedMs].every(Number.isFinite));
        const readings = JSON.parse(execFileSync(join(bin,'process-identity'), ['--usage'], { maxBuffer: Infinity, encoding: 'utf8' }));
        const proxyRss = trees.map(({ identity }) => { const row = readings.find(r => r.pid === identity.proxy.pid && r.startedAtUnixMicros === identity.proxy.startedAtUnixMicros);
          return { pid: identity.proxy.pid, rssBytes: row?.rssBytes ?? null }; });
        return { ordinary, oldestOrdinaryMs: Math.max(0,...ordinary.map(row => row.startedMs - row.queuedMs)), processes, proxyRss };
      }, close };
  } catch (error) {
    await close().catch(reason => console.error('Pressure group setup cleanup', reason));
    throw error;
  }
}
