import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { macOSLayout } from '@rawdesk/contracts/base';
import { connectLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { claudeDriverVersion } from '../../../../packages/driver-claude/target/src/sdk.js';
import { companyLikeApplySteps, companyLikeIds } from '../../../../packages/domains/organization/target/test/fixtures/company-like.js';
import { launchAgent } from '../../target/src/launchd.js';
import { install, until } from '../s6ctl/disposable.mjs';

import { proveRound, proveMergeReport, registerTestControl } from '../s1view/round-proof.mjs';

test('recipient checkout, failed CLI group release, and public work history after worker closure', { timeout: 120_000 }, () => runProcessProof('work'));
test('PreToolUse waits for the original approval after the role pins base over MCP', { timeout: 120_000 },
  () => runProcessProof('merge'));

async function runProcessProof(scenario) {
  const task = process.env.S6CTL;
  const home = mkdtempSync(join(task, 'work-'));
  const id = 's1-' + randomUUID().slice(0, 8);
  const { launcher } = launchAgent(id, home);
  const root = macOSLayout.instanceRoot(home, id);
  const endpoint = { instanceId: id, instanceRoot: root };
  const workspace = join(home, 'workspace'), configDir = join(home, 'vendor');
  const executable = join(home, 'fixture-cli');
  const log = join(home, 'supervisor.log');
  const env = { HOME: home, PATH: home + delimiter + process.env.PATH, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const wire = (method, target, params = {}, extra = {}) => ({ method, target, params, protocolMajor: 1, commandId: randomUUID(), ...extra });
  const snapshot = () => JSON.parse(execFileSync(join(task, 'bin/process-identity'), { encoding: 'utf8' }));
  const known = new Map();
  const same = (a, b) => a && b && a.pid === b.pid && a.startedAtUnixMicros === b.startedAtUnixMicros && a.processGroupId === b.processGroupId;
  const alive = (ids, all) => ids.filter(id => all.some(p => same(id, p)));
  const observe = role => {
    const file = join(configDir, role.roleId + '.ndjson');
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)) : [];
  };
  const prompt = (role, index = 0) => until(() => observe(role).filter(item => item.prompt)[index], role.roleId + ' prompt');
  const finish = p => writeFileSync(join(configDir, 'finish-' + p.prompt), '');
  let guardian, sockets, db, passed = false;
  try {
    install(root, launcher, home);
    const privateKey = registerTestControl(root);
    copyFileSync(new URL('../s1view/view-peer.cjs', import.meta.url), join(home, 'view-peer.cjs'));
    sockets = socketDirectory(endpoint);
    mkdirSync(workspace);
    mkdirSync(configDir);
    if (scenario === 'merge') {
      // Only this disposable supervisor resolves this gh. Record every invocation,
      // including attempts to issue a PUT.
      writeFileSync(join(home, 'gh'), '#!' + process.execPath + '\n' + `
        const fs = require('node:fs');
        const args = process.argv.slice(2);
        fs.appendFileSync(${JSON.stringify(join(configDir, 'gh-calls'))}, JSON.stringify(args) + '\\n');
        if (args[0] === 'pr' && args[1] === 'view') console.log(JSON.stringify({ url: 'https://github.com/studio/app/pull/22',
          number: 22, headRefOid: 'a'.repeat(40), baseRefOid: 'b'.repeat(40), baseRefName: 'main', state: 'OPEN' }));
        else if (args[0] === 'repo' && args[1] === 'view') console.log(JSON.stringify({ defaultBranchRef: { name: 'main' } }));
        else process.exitCode = 1;
      `, { mode: 0o700 });
    }
    writeFileSync(executable, '#!' + process.execPath + '\n' + readFileSync(new URL('fixture-cli.cjs', import.meta.url)), { mode: 0o700 });
    const git = (...args) => execFileSync('/usr/bin/git', args, { cwd: workspace, env, encoding: 'utf8' }).trim();
    git('init', '-q');
    git('-c', 'user.name=Fixture', '-c', 'user.email=local@example.invalid', 'commit', '--allow-empty', '-qm', 'initial tree');
    const head = git('rev-parse', 'HEAD');
    const fd = openSync(log, 'w');
    try { guardian = spawn(launcher, ['--instance=' + id, 'supervisor'], { env, detached: true, stdio: ['ignore', fd, fd] }); }
    finally { closeSync(fd); }
    known.set(guardian.pid, snapshot().find(p => p.pid === guardian.pid));
    const client = await until(async () => {
      try { return await connectLocal(endpoint); } catch { return false; }
    }, 'engine discovery');
    async function command(method, target, params, extra) {
      const reply = await client.command(wire(method, target, params, extra)).catch(e => { throw new Error(method + " " + JSON.stringify(e), { cause: e }); });
      assert.ok(!reply.error, JSON.stringify(reply));
      return reply;
    }
    const office = { ownerDeviceId: client.instance.deviceId, rootId: 'repo', relativePath: '.' };
    const checkout = { ...office, relativePath: 'worker-tree' };
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ ...office, localPath: workspace }]));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { official: { driverId: 'claude', executable, configDir,
      model: 'fixture-model', driverVersion: claudeDriverVersion, currency: 'USD',
      estimatedMicros: 10000, estimateSource: 'fixture', windows: [{ windowId: 'five_hour', reservedBps: 1 }] } } }));
    const created = (await command('organization.create', client.instance, { workspace: office })).result;
    const world = created.world;
    await command('organization.apply', world, { requestId: 's1fix-org', steps: companyLikeApplySteps() });
    const accountRef = (await command('occupancy.registerAccount', world,
      { execution: client.instance, driverId: 'claude', configRef: 'official', authMode: 'subscription' })).result.accountRef;
    const bindings = await client.query(wire('agents.bindings', world, {}));
    for (const entry of bindings.roles) {
      await command('occupancy.selectAgent', entry.role,
        { scope: entry.scope, agent: { execution: client.instance, driverId: 'claude' }, loginRef: accountRef, occupancyGeneration: entry.occupancyGeneration },
        { expectedVersion: entry.bindingVersion });
    }
    const ids = companyLikeIds(world.worldId, 's1fix-org');
    const ceo = { ...world, roleId: 'raw' }, leader = { ...world, roleId: ids.leadId }, pm = { ...world, roleId: ids.coordinatorId };
    db = new DatabaseSync(macOSLayout.worldDatabase(root, world.worldId), { readOnly: true });
    const rows = domain => db.prepare('SELECT value_json FROM current_rows WHERE domain=? ORDER BY commit_sequence,id')
      .all(domain).map(r => JSON.parse(r.value_json));
    const terminal = (role, number = 1) => until(() => rows('occupancy.attempt').filter(r =>
      r.binding.round.role.roleId === role.roleId && r.terminalSourceId).length >= number, role.roleId + ' terminal');
    const sendMail = (role, conversationId = 'owner/' + role.roleId, extra) => command('conversation.send', world,
      { workspace: office, recipients: [role], conversationId, messageId: randomUUID(), body: 'fixture mail', ...extra });
    async function mcp(role, name, target, params, extra = {}) {
      const { url } = observe(role).findLast(item => item.url);
      const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Connection: 'close' },
        body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name,
          arguments: { commandId: randomUUID(), target, params, ...extra } } }) });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.result, JSON.stringify(body));
      return JSON.parse(body.result.content[0].text);
    }
    if (scenario === 'merge') {
      await proveMergeReport({ client, command, wire, mcp, prompt, finish, terminal, sendMail, rows, world, leader, configDir, privateKey });
      passed = true;
      return;
    }
    const worker = (await command('organization.spawnWorker', leader, { baseRoleId: ids.executorId, displayName: 'Fixture worker' })).result.role;
    const tree = (await command('workspaces.createWorktree', worker, { repository: office, checkout, baseRevision: head })).result;
    const conversationId = 'owner/raw';
    await sendMail(ceo);
    const first = await prompt(ceo);
    const ref = { repository: 'fixture/rawdesk', number: 6 };
    const assignment = await mcp(ceo, 'assignments_dispatch', ceo, { conversationId, workspace: checkout,
      messageId: randomUUID(), body: 'Inspect the worktree', offeredTo: worker });
    assert.ok(!assignment.error, JSON.stringify(assignment));
    const { assignmentId } = assignment.result.assignment;
    finish(first);
    await terminal(ceo);
    const work = await prompt(worker);
    assert.equal(work.cwd, realpathSync(join(workspace, checkout.relativePath)));
    const claim = await mcp(worker, 'assignments_claim', worker, { assignmentId }, { expectedVersion: 1 });
    assert.ok(!claim.error, JSON.stringify(claim));
    const deliveryId = randomUUID();
    const reported = { commit: head, tests: [{ command: 'git cat-file -e HEAD', result: 'passed' }], pullRequest: ref };
    execFileSync('/usr/bin/git', ['cat-file', '-e', 'HEAD'], { cwd: work.cwd, env });
    const delivered = await mcp(worker, 'assignments_deliver', worker, { assignmentId, messageId: deliveryId, claimVersion: claim.result.claimVersion,
      body: 'Delivered ' + head + ', PR fixture/rawdesk#6', artifacts: [], reported });
    assert.ok(!delivered.error, JSON.stringify(delivered));
    finish(work);
    await terminal(worker);
    const returned = await prompt(ceo, 1);
    assert.equal(returned.cwd, realpathSync(workspace));
    assert.equal(returned.pid, first.pid);
    finish(returned);
    await terminal(ceo, 2);
    const reply = rows('conversations.message').find(m => m.causeId === deliveryId && m.sender.subjectId === ceo.roleId);
    assert.equal(reply?.conversationId, conversationId);
    assert.equal(reply.body, ceo.roleId + ' completed in ' + returned.cwd);

    const action = await until(() => rows('memory.roundSource').find(source => source.round.role.roleId === worker.roleId &&
      rows('execution.finalEvidence').some(e => e.sourceId === source.sourceId && e.kind === 'action')), 'original worker action');
    const correctionId = randomUUID();
    const correctionText = 'Check the original file again.';
    await sendMail(worker, conversationId, { messageId: correctionId, mentions: [worker], body: correctionText, causeId: action.sourceId, causeKind: 'correction' });
    const correctedRound = await prompt(worker, 1);
    const legacyBody = 'Earlier delivery format: commit ' + head + ', PR fixture/rawdesk#6.';
    const legacy = await mcp(worker, 'assignments_deliver', worker, { assignmentId, messageId: randomUUID(),
      body: legacyBody, artifacts: [] });
    assert.ok(!legacy.error, JSON.stringify(legacy));
    finish(correctedRound);
    await terminal(worker, 2);
    finish(await prompt(ceo, 2));
    await terminal(ceo, 3);
    const closeId = randomUUID();
    const close = () => command('occupancy.close', worker, { occupancyGeneration: 1 }, { expectedVersion: 1, commandId: closeId });
    const closed = await close();
    assert.deepEqual(await close(), closed);
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE event_json->>'$.commandId'=? AND event_json->>'$.kind'='occupancy.closed'").get(closeId).n, 1);
    await until(() => !snapshot().some(p => p.pid === work.pid), 'archived worker process exit');
    await sendMail(leader);
    const fresh = await prompt(leader);
    const list = await mcp(leader, 'assignments_list', worker, {});
    assert.deepEqual(list.assignments.map(a => a.assignmentId), [assignmentId]);
    const view = await until(async () => {
      const value = await mcp(leader, 'assignments_read', world, { assignmentId });
      assert.ok(!value.error, JSON.stringify(value));
      return value.deliveries[0]?.recordId && value;
    }, 'collected work originals');
    assert.equal(view.claim.commandId, claim.commandId);
    assert.equal(view.worktrees[0].worktreeId, tree.worktreeId);
    assert.deepEqual(view.deliveries[0].delivery.reported, reported);
    assert.equal(view.deliveries[0].message.body, 'Delivered ' + head + ', PR fixture/rawdesk#6');
    assert.deepEqual(view.deliveries[1].artifacts, []);
    assert.equal(view.deliveries[1].delivery.reported, undefined);
    assert.equal(view.deliveries[1].message.body, legacyBody);
    const canonical = await mcp(leader, 'memory_graph', world, { recordId: view.deliveries[0].recordId });
    const graph = await mcp(leader, 'memory_graph', world, { recordId: deliveryId });
    assert.deepEqual(graph.items, canonical.items);
    assert.ok(graph.edges.some(e => e.kind === 'dispatchDelivery'));
    assert.ok(graph.items.some(item => item.sourceId === delivered.result.deliveryId && item.holder.deviceId === client.instance.deviceId && item.body === view.deliveries[0].message.body));
    const history = await mcp(leader, 'conversation_delivery_status', worker, { conversationId: view.assignment.origin.conversationId });
    const correction = history.corrections.find(c => c.message.messageId === correctionId);
    assert.equal(correction.originalAction.sourceId, action.sourceId);
    const corrected = await until(async () => {
      const graph = await mcp(leader, 'memory_graph', world, { recordId: correction.message.messageId });
      return graph.edges?.some(e => e.kind === 'corrects') && graph;
    }, 'correction paired with its original action');
    assert.ok(corrected.items.some(i => i.sourceId === correctionId && i.body === correctionText && i.author.kind === 'owner'));
    assert.ok(corrected.items.some(i => i.sourceId === action.sourceId && i.role.roleId === worker.roleId && i.holder.deviceId === client.instance.deviceId));
    const malformed = await mcp(leader, 'approvals_request', world, { actionId: 'merge-pr-6', operation: 'pullRequestMerge',
      target: { kind: 'pullRequestMerge', pullRequest: ref, headSha: head, strategy: 'merge', targetBranch: 'main' }, parameters: {} });
    assert.equal(malformed.error?.code, 'INVALID_ARGUMENT');
    assert.equal((await mcp(leader, 'approvals_read', world, { actionId: 'merge-pr-6' })).error?.code, 'NOT_FOUND');
    await assert.rejects(client.command(wire('budget.setLimit', world, {
      limit: { scope: { kind: 'node', scopeId: view.assignment.scopeId, currency: 'USD' }, limit: 6000000 },
    }, { expectedVersion: 0 })), e => e.error?.code === 'ACCESS_DENIED');

    await proveRound({ client, command, wire, mcp, prompt, finish, terminal, sendMail, rows,
      world, leader, office, head, configDir, workspace, privateKey });

    writeFileSync(join(configDir, 'reject-pm'), '');
    await sendMail(pm);
    const rejected = await until(() => observe(pm).find(item => item.rejected), 'CLI and grandchild before startup failure');
    const before = snapshot();
    const group = [rejected.proxy, rejected.pid, rejected.child].map(pid => before.find(p => p.pid === pid));
    assert.ok(group.every(Boolean));
    assert.equal(group[2].processGroupId, group[1].pid);
    for (const p of group) known.set(p.pid, p);
    const healthy = before.find(p => p.pid === returned.pid);
    writeFileSync(join(configDir, 'allow-reject'), '');
    await until(() => !alive(group, snapshot()).length, 'verified proxy, CLI and grandchild exit');
    assert.equal(alive([healthy], snapshot()).length, 1);
    const configFile = join(root, 'execution.json');
    const replacement = executable + '-replacement';
    copyFileSync(executable, replacement);
    const settings = JSON.parse(readFileSync(configFile, 'utf8'));
    writeFileSync(configFile, JSON.stringify({ ...settings, accounts: { ...settings.accounts,
      official: { ...settings.accounts.official, executable: replacement } } }));
    await sendMail(ceo, conversationId, { mentions: [ceo] });
    const newCeo = await prompt(ceo, 3);
    assert.notEqual(newCeo.pid, first.pid);
    assert.equal(newCeo.cwd, first.cwd);
    assert.equal(alive([healthy], snapshot()).length, 0);
    finish(newCeo);
    await terminal(ceo, 4);
    finish(fresh);
    await terminal(leader);
    console.log(JSON.stringify({ ceoPid: first.pid, ceoReusedPid: returned.pid, workerPid: work.pid, checkout: checkout.relativePath,
      failedPids: group.map(p => p.pid), remainingFailedProcesses: 0, healthyCeoSurvived: true, replacedCeoPid: newCeo.pid, archivedAssignment: assignmentId,
      graphItems: graph.items.length, graphEdges: graph.edges.length, closeEvents: 1, legacyDeliveryReadable: true,
      correctedEdges: corrected.edges.filter(e => e.kind === 'corrects').length, errors: ['INVALID_ARGUMENT', 'NOT_FOUND', 'ACCESS_DENIED'] }));
    passed = true;
  } finally {
    db?.close();
    const all = snapshot();
    const own = new Set(guardian && same(known.get(guardian.pid), all.find(p => p.pid === guardian.pid)) ? [guardian.pid] : []);
    for (let n = -1; n !== own.size;) {
      n = own.size;
      for (const p of all) if (own.has(p.parentPid)) own.add(p.pid);
    }
    for (const p of all) if (own.has(p.pid)) known.set(p.pid, p);
    const inventory = join(root, 'tree-inventory');
    if (existsSync(inventory)) for (const name of readdirSync(inventory).filter(n => n.endsWith('.json'))) {
      const entry = JSON.parse(readFileSync(join(inventory, name), 'utf8'));
      for (const p of [entry.proxy, entry.agent]) if (p) known.set(p.pid, p);
    }
    try {
      for (const p of alive([...known.values()].filter(Boolean), snapshot())) {
        try { process.kill(p.pid, 'SIGKILL'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
      }
      await until(() => !alive([...known.values()].filter(Boolean), snapshot()).length, 'disposable instance shutdown');
      if (!passed && existsSync(log)) console.error(readFileSync(log, 'utf8').slice(-3200));
    } finally {
      if (sockets) rmSync(sockets, { force: true, recursive: true });
      rmSync(home, { force: true, recursive: true });
    }
  }
}
