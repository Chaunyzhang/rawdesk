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
import { basename, dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { macOSLayout } from '@rawdesk/contracts/base';
import { engineAt, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { controlClockMs, startProcessTiming } from '@rawdesk/diagnostics/control-timing';
import { pinReferences } from '@rawdesk/artifact-store/pin-references';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { hostDispatch, dispatchControls } from '../../../target/src/host-dispatch.js';
import { hostSessions } from '../../../target/src/host-session.js';
import { hostTools } from '../../../target/src/host-tools.js';
import { resolveGitTools } from '@rawdesk/system-integrations/git/resolve';
import { hostTrees } from '../../../target/src/host-trees.js';
import { launchMessages, reportMessages } from '../../../target/src/host-messages.js';
import { deviceInventoryRoot, inventoryKey, readLaunch } from '../../../target/src/inventory.js';
import { releaseRegisteredTree } from '../../../target/src/release-tree.js';
const { claudeDriverVersion } = createRequire(resolve('apps/driver-host/package.json'))('@rawdesk/driver-claude/sdk');
const requireEngine = createRequire(resolve('apps/engine/package.json'));
const { canonicalOwnerJSON, challengeRequest } = requireEngine('@rawdesk/command-runtime/owner-authorize');
const { buildPublicKeyFile } = requireEngine('@rawdesk/command-runtime/update-ports');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const json = path => JSON.parse(readFileSync(path, 'utf8'));
const put = (file, value) => writeFileSync(file, JSON.stringify(value));
async function until(read, label) {
  const deadline = Date.now() + 120000;
  do { const result = await read(); if (result) return result; await sleep(50); } while (Date.now() < deadline);
  throw Error('Timed out waiting for ' + label);
}
export async function openPressureGroup({ trees: size, hotPercent }, { recycleProbe = false } = {}) {
  // A formal run uses the holder's real kernel counters and boot identity.
  execFileSync('/usr/sbin/sysctl', ['-n', 'kern.maxproc', 'kern.maxfiles', 'kern.num_files', 'kern.bootsessionuuid']);
  const home = mkdtempSync(join(tmpdir(), 'rd-pressure-'));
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
  const registration = { ...local, engineLaunchId: launch }, updateId = randomUUID();
  const workspaceRef = { ownerDeviceId: local.deviceId, rootId: 'office', relativePath: '.' };
  const scope = { scope: 'business', businessId: 'business' };
  let client;
  let engine, db, server, discovery, company, writer, database, stopTiming, startedMs;
  const writerCall = async (writer, action, value) => (await cmd('runtime.writerControl', writer.company, { key, writer, action, value })).result;
  async function cmd(method, target, params, expectedVersion) {
    const receipt = await client.command({ protocolMajor: 1, commandId: randomUUID(), method, target, params, ...(expectedVersion !== undefined && { expectedVersion }) }).catch(error => { throw Error(method + ' ' + JSON.stringify(error), { cause: error }); });
    if ('error' in receipt) throw Error(method + ' ' + JSON.stringify(receipt.error));
    return receipt;
  }
  async function signed(method, targetId, params, expectedVersion) {
    const request = { commandId: randomUUID(), protocolMajor: 1, method, target: company, expectedVersion, params };
    const { result: challenge } = await cmd('owner.challenge', company, challengeRequest(request, targetId));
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
      const dead = once(engine, 'exit'); engine.kill(); await dead;
    }
    rmSync(join(sockets, macOSLayout.engineSocket(launch)), { force: true });
  }
  async function close() {
    rmSync(join(root, 'hold-archive'), { force: true });
    const owned = [...hosts.values()];
    for (const host of owned) host.closing = true;
    await stopEngine();
    for (const s of connections) s.destroy();
    const releases = owned.map(async host => {
      host.closing = true;
      const entry = await readLaunch(root, host.tree.launchId);
      if (entry) await releaseRegisteredTree(root, entry, host.seat, true);
      host.child.kill?.();
    });
    try { await Promise.all(releases); } finally {
      if (discovery) await discovery.close();
      server?.close(); db?.close(); stopTiming?.();
      rmSync(sockets, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    }
  }
  try {
    for (const d of [root, sockets, bin, cfg, join(root, 'work')]) dir(d);
    cpSync(resolve('apps/tree-proxy/target/release/rawdesk-tree-proxy'), proxyExecutable);
    execFileSync('/usr/bin/xcrun', ['clang','-std=c17',resolve('packages/process-platform/native/macos/process-identity.c'),'-lproc','-o',join(bin,'process-identity')]);
    const preload = join(root, 'pressure-preload.cjs');
    cpSync(join(fixture, 'pressure-preload.cjs'), preload);
    if (recycleProbe) writeFileSync(join(root, 'recycle-probe'), '');
    writeFileSync(join(root, 'control-timing.cjs'), 'module.exports = require(' + JSON.stringify(fileURLToPath(import.meta.resolve('@rawdesk/diagnostics/control-timing'))) + ')');
    writeFileSync(join(bin, 'driver-host.js'), 'require(' + JSON.stringify(preload) + ');import(' + JSON.stringify(pathToFileURL(resolve('apps/driver-host/target/src/main.js')).href) + ');');
    const vendor = readFileSync(resolve('apps/supervisor/target/test/stage-2/task-35/pressure-vendor.js'), 'utf8').replace(/^#![^\n]*\n/, '');
    writeFileSync(join(bin, 'vendor.mjs'), '#!' + process.execPath + '\n' + vendor, { mode: 0o700 });
    put(join(root, 'local-identity.json'), { instance: local, key });
    client = engineAt(endpoint, launch);
    put(join(root, 'workspace-roots.json'), [{ ...workspaceRef, localPath: join(root, 'work') }]);
    put(join(root, 'owner-control.json'), { controlId: 'fixture-owner', publicKey: point.toString('base64') });
    writeFileSync(join(root, buildPublicKeyFile), point);
    put(join(root, 'execution.json'), { accounts: { official: { executable: join(bin, 'vendor.mjs'), configDir: cfg, driverId: 'claude',
      driverVersion: claudeDriverVersion, model: 'pressure-fixture', currency: 'USD', estimatedMicros: 0, estimateSource: 'fixture', windows: [] } } });
    const presets = join(root, 'presets');
    cpSync(resolve('presets'), presets, { recursive: true });
    const presetFile = join(presets, 'default/company.json'), preset = json(presetFile);
    const template = json(join(presets, 'default/roles/pm.json'));
    const names = Array.from({ length: size }, (_, i) => 'pressure-' + i);
    for (const name of names) {
      dir(join(root, 'work', name));
      if (recycleProbe) writeFileSync(join(root, 'work', name, 'recycle-rounds'), '');
      put(join(presets, 'default/roles', name + '.json'), { ...template, key: name, displayName: name });
      preset.roles.push(name); preset.relations.push({ kind: 'supervises', from: 'leader', to: name });
    }
    put(presetFile, preset);
    const supervisor = { children, endpointFor: () => registration }, resolvingSeats = new Set();
    const tools = hostTools({ sockets, hosts, gitTools: await resolveGitTools(), writers, transfers, writerCall, local, supervisor });
    const services = { instanceRoot: root, versionRoot: root, local, sockets, hosts, stopping: () => false, onError: console.error,
      writers, transfers, writerCall, resolvingSeats, supervisor, tools, retire() {} };
    const { releaseSeatTree, treeControl, holder } = hostTrees({ ...services, markControl: mark });
    const launchHandlers = launchMessages(services);
    const lateOpened = Promise.withResolvers();
    const messages = new Map(Object.entries({ ...launchHandlers, async opened(session, message) {
      if (recycleProbe && session.current.seat.role.roleId === names[0]) await lateOpened.promise;
      return launchHandlers.opened(session, message);
    }, ...tools.messages, ...reportMessages({ ...services, closeToolReports: services.tools.closeToolReports }) }));
    const serveHost = hostSessions({ ...services, messages, releaseSeatTree });
    const dispatch = hostDispatch({ ...services, key, releaseSeatTree, serveHost, handlers: new Map(Object.entries({
      ...dispatchControls(services), treeControl, holder, approval: tools.approval,
    })) });
    const path = join(sockets, 'dispatch-' + launch + '.sock');
    server = createServer(s => { s.on('error', () => {}); connections.add(s); s.once('close', () => connections.delete(s)); void dispatch(s, root, launch).catch(e => s.destroy(e)); });
    server.listen(path); await once(server, 'listening');
    discovery = await listenLocal(endpoint, 'supervisor', async function* ({ kind }) { if (kind === 'discover') yield registration; });
    async function boot(initial) {
      engine = fork(resolve('apps/engine/target/src/main.js'), ['--instance=' + local.instanceId], { cwd: root,
        execArgv: ['--require', preload], env: { PATH: process.env.PATH, HOME: root, RAWDESK_EXECUTION_LINK: key }, stdio: ['ignore','ignore','inherit','ipc'] });
      children.set(launch, engine);
      const ready = once(engine, 'message');
      engine.send({ instance: local, endpoint, launch, presets, previous: [], initial, buildId: basename(root), build });
      await Promise.race([ready, once(engine, 'exit').then(([code]) => { throw Error('Engine exited before registration: ' + code); })]);
    }
    await boot([]);
    ({ result: { company } } = await cmd('organization.create', local, { presetId: 'default', workspace: workspaceRef }));
    writer = { company, engineLaunchId: launch, writerEpoch: 1, build };
    database = { company, path: macOSLayout.companyDatabase(root, company.companyId) };
    // Seed only the unpublished update ticket, with the company writer stopped.
    await stopEngine();
    const seed = openCompanyDatabase(database);
    try {
      const commandId = randomUUID();
      companyTransactions(seed, company).commit({ commandId, protocolMajor: 1, method: 'runtime.registerMerge', target: company, params: {} },
        { source: local, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
          tx.apply({ rows: [{ ref: { domain: 'runtime.updateTicket', id: updateId }, next: { version: 1, value: { company, updateId, consumption: { consumptionId: updateId } } } }] });
          return { status: 'applied', commandId, result: {}, commitSequence: tx.commitSequence };
        });
    } finally { seed.close(); }
    await boot([company]); writers.set(company.companyId, writer); await writerCall(writer, 'run', {});
    db = new DatabaseSync(database.path, { readOnly: true });
    const { result: { accountRef } } = await cmd('occupancy.registerAccount', company, { execution: local, driverId: 'claude', configRef: 'official', authMode: 'subscription' });
    const rule = await signed('approvals.setRules', 'approvals.rules:' + company.companyId, { rules: [{ ruleId: 'publish',
      operation: 'Bash', parameters: { command: 'publish' } }] }, 0);
    assert.equal((await client.command(rule)).status, 'applied');
    const bound = new Map();
    async function sample(host) {
      const peer = createConnection(path);
      peer.write(JSON.stringify({ token: key, treeControl: { action: 'pressure', tree: host.tree, round: host.open.permit.binding.round, requestId: randomUUID() } }) + '\n');
      let buffer = '';
      for await (const chunk of peer) buffer += chunk.toString();
      const result = JSON.parse(buffer); assert.ok(result.value, buffer); return result.value;
    }
    const trees = [];
    for (const [i, roleId] of [...names.entries()].reverse()) {
      const role = { ...company, roleId }, workspace = { ...workspaceRef, relativePath: roleId };
      await cmd('occupancy.bindAccount', role, { scope: { ...scope, companyId: company.companyId }, occupancyGeneration: 0, selection: { accountRef, driverId: 'claude', model: 'pressure-fixture' } }, 0);
      await cmd('conversation.send', company, { ...scope, companyId: company.companyId, workspace, recipients: [role], mentions: [role], messageId: roleId,
        conversationId: roleId, body: i === 0 ? 'pressure-card' : 'pressure-hold' });
      const work = join(root, 'work', roleId);
      const host = await until(() => existsSync(join(work, 'vendor-inputs')) && [...hosts.values()].find(h => h.verified && h.seat.role.roleId === roleId), roleId);
      const { identity } = await sample(host);
      bound.set(identity.tree.launchId, host);
      trees[i] = { identity, workspace: work, hot: i < size * hotPercent / 100 };
    }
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
    const pids = new Map([[engine.pid, 'engine'], ...[...hosts.values()].map(h => [h.child.pid, 'driverHost'])]);
    return { trees, approvalRound: trees[0].identity.activeRound, endpoint, proxyExecutable,
      peer(tree) { const host = bound.get(tree.identity.tree.launchId); return { pid: host.child.pid,
        checkpoint: json(join(root, 'trees', host.tree.launchId, 'driver.json')) }; },
      roundFailure(roleId) {
        return db.prepare("SELECT value_json->>'$.body' AS body FROM current_rows WHERE domain='owner-inbox.item' AND value_json->>'$.kind'='execution.invalidReport' AND value_json->>'$.sourceRole.roleId'=?").get(roleId)?.body;
      },
      registerWaitingTree() { lateOpened.resolve(); },
      migratedReports(round, host) {
        const facts = db.prepare("SELECT value_json->>'$.fact' AS fact FROM current_rows WHERE domain='execution.report' AND value_json->>'$.fact.target.round.attemptId'=?")
          .all(round.attemptId).map(row => JSON.parse(row.fact));
        assert.ok(facts.some(f => f.kind === 'driver.accountState' && f.account.state === 'available' && f.session.driverLaunchId === host));
        const children = db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.subagentReceipt' AND value_json->>'$.target.round.attemptId'=?")
          .all(round.attemptId).map(row => JSON.parse(row.value_json));
        assert.equal(children.length, 2);
        assert.ok(children.every(c => c.subagentId && c.session.driverLaunchId === host));
      },
      terminal(round) {
        const value = db.prepare("SELECT value_json FROM current_rows WHERE domain='occupancy.attempt' AND id=?").get(round.attemptId);
        return value && JSON.parse(value.value_json).terminalSourceId;
      },
      async nextRound(tree) {
        const { role } = tree.identity.activeRound;
        await cmd('conversation.send', company, { ...scope, companyId: company.companyId, workspace: { ...workspaceRef, relativePath: role.roleId },
          recipients: [role], mentions: [role], messageId: randomUUID(), conversationId: role.roleId, body: 'continue original session' });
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
        const action = await until(() => db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.action'").get(), 'original approval');
        const { binding, bindingDigest } = JSON.parse(action.value_json);
        assert.deepEqual(binding.originalAction.round, trees[0].identity.activeRound);
        const approvalId = 'approval/' + binding.actionId;
        const card = await client.query({ commandId: randomUUID(), protocolMajor: 1, method: 'approvals.read', target: company, params: { approvalId } });
        assert.equal(card.approval.state, 'pending');
        return signed('approvals.reject', approvalId, { approvalId, actionId: binding.actionId, bindingDigest, reason: 'decline original request' }, card.version);
      },
      async holdConsumers() {
        startedMs = controlClockMs(); stopTiming = startProcessTiming();
        writeFileSync(join(root, 'sample-active'), ''); writeFileSync(join(root, 'hold-archive'), '');
        for (const pid of pids.keys()) process.kill(pid, 'SIGUSR2');
        await until(() => [...pids.keys()].every(pid => existsSync(join(root, 'sampling-' + pid))), 'process samplers');
      },
      sample: tree => sample(hosts.get(tree.identity.tree.launchId)),
      async resumeConsumers() { rmSync(join(root, 'hold-archive'), { force: true }); },
      async controlMarks(id) { const value = marks.get(id); assert.ok(value, 'No original control marks for ' + id); return value; },
      async finishLoad() {
        const processes = [{ ...stopTiming(), process: 'supervisor' }]; stopTiming = undefined;
        rmSync(join(root, 'sample-active'));
        // A host may have drained during the run. Its exit hook saved its own
        // sample; a replacement starts sampling as soon as its process loads.
        for (const file of readdirSync(root).filter(name => /^sampling-\d+$/.test(name))) {
          const pid = Number(file.slice('sampling-'.length));
          if (!pids.has(pid)) pids.set(pid, 'driverHost');
        }
        for (const pid of pids.keys()) {
          if (existsSync(join(root, 'timing-' + pid))) continue;
          try { process.kill(pid, 'SIGUSR2'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        for (const [pid, name] of pids) processes.push({ ...await until(() => existsSync(join(root, 'timing-' + pid)) && json(join(root, 'timing-' + pid)), 'timing'), process: name });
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
  } catch (error) { await close(); throw new Error('Pressure group setup failed: ' + JSON.stringify(error), { cause: error }); }
}
