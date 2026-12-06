import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { it, vi } from 'vitest';
import { platformLayout, type Receipt } from '@rawdesk/contracts/base';
import type { DriverCheckpoint, DriverHandshake, ToolResult } from '@rawdesk/contracts/driver';
import type { BuildManifest, BuildTarget, ManifestSignature, ProxyWatermark, UpdateTicket, VersionSelection, WriterIdentity } from '@rawdesk/contracts/update';
import { admitRound, createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { consumeManagedAction, executeApprovalOwnerChange, requestApprovalHandler, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '@rawdesk/command-runtime/owner-authorize';
import type { TransactionPort, WriteTransaction } from '@rawdesk/command-runtime/ports';
import { issueSessionToken, sessionCaller } from '@rawdesk/command-runtime/session-caller';
import { baselinePaths, buildPublicKeyFile, engineVersion, runtimeBuildId, type ActivationPort } from '@rawdesk/command-runtime/update-ports';
import { connectLocal, listenLocal, socketDirectory } from '@rawdesk/device-transport/local';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { applyBaselineMutation, prepareBaseline } from '@rawdesk/sqlite-store/backup/snapshot';
import { watermark, type CompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { openRuntimeDatabase } from '@rawdesk/sqlite-store/writer-epoch';
import { ingestReport } from '../../src/execution/ingest.js';
import { put } from '../../src/execution/wake.js';
import { createActivationPort } from '../../src/runtime/activate.js';
import { bindRuntimeWriter, handoffWithSource, resumeCheckpoint, stoppedHandoffSource } from '../../src/runtime/handoff.js';
import { prepareCandidate, type CandidatePreparation } from '../../src/runtime/prepare.js';
import { mailHandlers } from '../../src/server.js';

const instance = { deviceId: 'mac', instanceId: 'test-29' };
const company = { ...instance, companyId: 'studio' };
const owner = { source: instance, principal: 'owner' as const, sourceGeneration: 1, subjectId: 'owner' };
const role = { ...company, roleId: 'worker' };
const otherRole = { ...company, roleId: 'leader' };
const tree = { launchId: 'original-launch', treeId: 'original-tree', treeGeneration: 1 };
const round = { role, occupancyGeneration: 1, sessionId: 'session', attemptId: 'original-attempt', roundId: 'original-round' };
const vendor = { round, vendorConnectionGeneration: 7, vendorSessionId: 'original-vendor' };
const workspace = { ownerDeviceId: instance.deviceId, rootId: 'workspace', relativePath: '.' };
const old: WriterIdentity = { company, build: { buildId: 'old', artifactDigest: 'a'.repeat(64) },
  engineLaunchId: 'old-launch', writerEpoch: 1 };
const next = { ...old, build: { buildId: 'new', artifactDigest: 'b'.repeat(64) }, engineLaunchId: 'new-launch', writerEpoch: 2 };
const updateId = 'update-29';
const running = (writer: WriterIdentity) => ({ instance, engineLaunchId: writer.engineLaunchId, buildId: runtimeBuildId(writer.build) });
const positions: ProxyWatermark['positions'] = [
  { stream: 'rawOutput', consumer: 'engine', contiguousThrough: 8, gaps: [{ first: 9, last: 9 }] },
  { stream: 'mcpRequest', consumer: 'engine', contiguousThrough: 2, gaps: [] },
];
const budget = createBudgetPort(() => undefined);
const estimate = { currency: 'USD', estimatedMicros: 1, windows: [],
  basis: { kind: 'estimated' as const, observedAtMs: 1, sourceRef: 'estimate' } };
const header = { protocolMajor: 1, target: company };
const unused = (): never => { throw new Error('Unexpected port call'); };
const digest = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function result<T extends Record<string, unknown>>(reply: Receipt<T>): T {
  if ('error' in reply) assert.fail(JSON.stringify(reply.error));
  return reply.result;
}

function transaction<T>(writer: TransactionPort, method: string, run: (tx: WriteTransaction) => T): T {
  const commandId = randomUUID();
  let value!: T;
  result(writer.commit({ ...header, commandId, method, params: {} }, owner, tx => {
    value = run(tx);
    return { commandId, status: 'applied', commitSequence: tx.commitSequence, result: {} };
  }));
  return value;
}

const migrations = join(dirname(findPackageJSON('@rawdesk/sqlite-store', import.meta.url)!), 'migrations');
const migrationFiles = readdirSync(migrations).filter(file => /^\d+-.*\.sql$/.test(file));
const candidateSchemaVersion = Math.max(...migrationFiles.map(file => Number.parseInt(file, 10)));

function versionFour(path: string) {
  const db = new DatabaseSync(path);
  try {
    db.exec('PRAGMA journal_mode=WAL');
    for (const file of migrationFiles.filter(name => /^00[1-4]-/.test(name)).sort()) {
      db.exec(readFileSync(join(migrations, file), 'utf8'));
    }
    db.prepare('INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES(1,?,?,?)')
      .run(company.deviceId, company.instanceId, company.companyId);
  } finally { db.close(); }
}

async function publishUpdate(instanceRoot: string, database: CompanyDatabase, writer: TransactionPort) {
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = keys.publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  writeFileSync(join(instanceRoot, buildPublicKeyFile), point);
  function signed<T extends object>(manifest: T): { manifest: T; proof: ManifestSignature } {
    const message = Buffer.from(canonicalOwnerJSON(manifest));
    return { manifest, proof: { manifestDigest: digest(message), publicKeyRef: 'sha256:' + digest(point),
      signature: sign('sha256', message, keys.privateKey).toString('base64') } };
  }
  const ticket: UpdateTicket = { updateId, company, bindingDigest: '1'.repeat(64),
    consumption: { actionId: 'merge', approvalId: 'approval/merge', commandId: 'consume', consumedAtMs: 1,
      consumptionId: 'consumed', decisionId: 'decision', dispatchState: 'possiblySent' },
    mergeReceipt: { actionId: 'merge', consumptionId: 'consumed', state: 'confirmed', evidenceRef: 'merged', resultCommit: '2'.repeat(40) },
    target: { kind: 'pullRequestMerge', pullRequest: { repository: 'example/rawdesk', number: 29 }, strategy: 'merge',
      headSha: '3'.repeat(40), targetBranch: 'main' } };
  transaction(writer, 'fixture.ticket', tx => put(tx, { domain: 'runtime.updateTicket', id: 'consumed' }, ticket));
  const baseline = await prepareBaseline({ database, instanceRoot, engineLaunchId: old.engineLaunchId,
    write: async request => transaction(writer, 'fixture.baseline', tx => applyBaselineMutation(tx, request)),
    configurationFile: unused, pinReferences: async files => { assert.equal(files.length, 0); return []; },
    updater: { signBaseline: async manifest => signed(manifest) } }, updateId);
  assert.equal(baseline.state, 'published');
  const target = { platform: process.platform, arch: process.arch } as BuildTarget;
  // update.json: manifests for platforms other than macOS declare the portable digest format.
  const format = process.platform === 'darwin' ? {} : { artifactDigestFormat: 'portable-v2' as const, executablePaths: [] };
  const manifest: BuildManifest = { ...target, ...format, engineVersion, build: next.build,
    sourceRepository: ticket.target.pullRequest.repository, sourceCommit: ticket.mergeReceipt.resultCommit,
    sourceTree: '4'.repeat(40), update: { updateId, firstBaselineDigest: baseline.baseline.proof.manifestDigest } };
  const build = signed(manifest);
  transaction(writer, 'fixture.build', tx => put(tx, { domain: 'runtime.build', id: updateId }, build));
  const { update: _update, ...firstInstall } = manifest;
  return { build, retained: signed({ ...firstInstall, build: old.build, sourceCommit: '0'.repeat(40) }) };
}

function admit(tx: WriteTransaction, target: typeof round) {
  const decision = admitRound(tx, budget, target, { ...estimate, intentId: 'open/' + target.attemptId });
  assert.equal(decision.admitted, true);
  tx.apply(decision.changes);
  return decision.permit;
}

function originalWork(writer: TransactionPort) {
  const settings = { execution: instance, businessId: 'business', accountRef: 'account', accountConfigVersion: '1',
    accountWindowIds: [], driverVersion: '1', grantVersion: 0, model: 'model', relationVersion: 1,
    ruleVersion: 0, settingsVersion: 'settings', sessionId: round.sessionId };
  const issued = issueSessionToken({ role, sessionId: round.sessionId, businessId: 'business',
    tree, execution: instance, occupancyGeneration: 1 });
  const actor = sessionCaller(issued.changes.rows![0]!.next.value as Parameters<typeof sessionCaller>[0]);
  const permit = transaction(writer, 'fixture.original', tx => {
    put(tx, { domain: 'organization.company', id: company.companyId }, { businessId: 'business' });
    put(tx, { domain: 'organization.business', id: 'business' }, { workspace });
    for (const seat of [role, otherRole]) {
      put(tx, { domain: 'organization.role', id: seat.roleId }, { businessId: 'business', address: seat });
      tx.apply(assignOccupant(tx, seat, settings, 0));
    }
    tx.apply(issued.changes);
    const original = admit(tx, round);
    tx.apply(budget.consumePermit(tx, original));
    put(tx, { domain: 'execution.mailIntent', id: round.attemptId }, { round, tree, intentId: original.intentId,
      execution: instance, workspace, messageIds: ['original-prompt'], credentials: [],
      conversationId: 'owner/worker', causeId: 'original-prompt', commandId: 'prior-mail' });
    put(tx, { domain: 'execution.send', id: round.attemptId }, { identity: { tree }, buildId: old.build.buildId });
    put(tx, { domain: 'execution.vendorRound', id: round.attemptId }, vendor);
    return original;
  });
  const dispatch = { ...header, target: role, method: 'assignments.dispatch', commandId: 'original-mcp', params: {
    body: 'Original assignment', messageId: 'assignment-letter', conversationId: 'owner/worker', workspace } };
  const handler = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered: unused } })['assignments.dispatch'];
  const originalReceipt = execute(writer, dispatch, actor, handler);
  result(originalReceipt);
  const live: LiveManagedAction = { binding: { actionId: 'tool', businessId: 'business', operation: 'publish', execution: instance,
    target: { kind: 'object', objectId: 'report', version: '1' }, originalAction: { sourceId: 'origin', originalRef: 'original/tool',
      commandId: 'tool-call', causeId: 'job', round, holder: instance, settingsVersion: 'settings' },
    mailbox: { role, conversationId: 'owner/worker', messageId: 'approval-letter' }, parameterDigest: '1'.repeat(64),
    request: { kind: 'vendor', target: vendor, toolCallId: 'tool', vendorRequestId: 'callback' }, expiresAtMs: Date.now() + 60_000 },
    parameters: {}, coverage: [] };
  const lookup = () => live;
  const approval = result(execute(writer, { ...header, method: 'approvals.request', commandId: 'ask', params: {
    actionId: 'tool', operation: 'publish', parameters: {}, target: live.binding.target } }, actor, requestApprovalHandler(lookup)));
  return { permit, actor, dispatch, handler, originalReceipt, lookup, approval };
}

function finishCallback(writer: TransactionPort, work: ReturnType<typeof originalWork>) {
  const { approval, actor, lookup } = work;
  const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: instance, controlId: 'desktop', publicKey: keys.publicKey };
  const bindingDigest = digest(Buffer.from(canonicalOwnerJSON({ ...lookup().binding, grantVersion: 0, ruleVersion: 0 })));
  const approvalCommand = { ...header, method: 'approvals.approve' as const, commandId: 'approve', expectedVersion: 1,
    params: { approvalId: approval.approvalId, actionId: approval.actionId, bindingDigest } };
  const challenge = result(issueOwnerChallenge(writer, { ...header, method: 'owner.challenge', commandId: 'challenge',
    params: challengeRequest(approvalCommand, approval.approvalId) }, owner, control));
  const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), keys.privateKey).toString('base64') };
  const decision = result(executeApprovalOwnerChange(writer, { ...approvalCommand, params: { ...approvalCommand.params, proof } },
    owner, control, lookup));
  const consume = { ...header, method: 'approvals.consume' as const, commandId: 'consume-callback',
    params: { approvalId: approval.approvalId, decisionId: decision.decisionId } };
  const first = consumeManagedAction(writer, consume, actor, lookup);
  assert.deepEqual(first.dispatch?.binding.request, lookup().binding.request);
  assert.equal(first.dispatch?.consumption.dispatchState, 'releasedUnconfirmed');
  assert.deepEqual(consumeManagedAction(writer, consume, actor, lookup), { receipt: first.receipt });
}

const rollbackCuts = ['before acquire', 'at ticket expiry', 'after acquire'] as const;
it.each(rollbackCuts)('keeps original requests across same-build restart and retries rollback interrupted %s', { timeout: 30_000 }, async cut => {
  const temp = mkdtempSync(join(tmpdir(), 'rawdesk-29-'));
  const dataHome = join(temp, 'data');
  const instanceRoot = platformLayout().instanceRoot(temp, instance.instanceId, dataHome);
  mkdirSync(instanceRoot, { recursive: true });
  const database = { path: join(instanceRoot, 'company.sqlite'), company };
  versionFour(database.path);
  const connections: DatabaseSync[] = [];
  const listeners: Awaited<ReturnType<typeof listenLocal>>[] = [];
  const local = { instanceId: instance.instanceId, instanceRoot };
  const journal = join(instanceRoot, 'supervisor-updates.json');
  function select(selection?: VersionSelection) {
    writeFileSync(journal, JSON.stringify({ updates: selection ? [{ updateId, selection }] : [], commands: [] }), { flush: true });
  }
  select();
  function launch(identity: WriterIdentity) {
    const db = openRuntimeDatabase(database);
    connections.push(db);
    const endpoint = bindRuntimeWriter(db, identity, { readSelection(id) {
      const { updates } = JSON.parse(readFileSync(journal, 'utf8')) as { updates: { updateId: string; selection: VersionSelection }[] };
      return updates.find(row => row.updateId === id)?.selection;
    },
      proxyWatermarks: () => [{ tree, positions }], ticketLifetimeMs: 60_000 });
    return { db, ...endpoint };
  }
  function closeWriters() {
    for (const db of connections.splice(0)) db.close();
  }
  const clock = vi.spyOn(Date, 'now');
  try {
    const incumbent = launch(old);
    incumbent.start();
    const candidate = launch(next);
    const endpoints = new Map([[old.engineLaunchId, incumbent.control], [next.engineLaunchId, candidate.control]]);
    const sources = new Map<string, Pick<ActivationPort, 'handoff'>>(endpoints);
    const port = createActivationPort({ handoffSource: id => sources.get(id.engineLaunchId)!,
      endpoint: id => endpoints.get(id.engineLaunchId)!, databasePath: () => database.path });
    const { build: signedBuild, retained } = await publishUpdate(instanceRoot, database, incumbent.transactions);
    const work = originalWork(incumbent.transactions);
    const request = { updateId, previousWriter: old, nextBuild: next.build, nextEngineLaunchId: next.engineLaunchId };
    const nextRound = { ...round, role: otherRole, roundId: 'next', attemptId: 'next' };
    const openNext = (writer: TransactionPort) => transaction(writer, 'execution.prepare', tx => admit(tx, nextRound));
    const blocked = (run: () => unknown, location: string) => assert.throws(run, (reason: unknown) => {
      const { error } = reason as { error: { code: string; location: string } };
      assert.equal(error.code, 'WRITE_CONFLICT');
      assert.equal(error.location, location);
      return true;
    });
    writeFileSync(join(instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: randomUUID() }));
    const mail = mailHandlers(join(dirname(findPackageJSON('./', import.meta.url)!), '../../presets'), company)('conversation.send');
    let published = old.engineLaunchId;
    let transfer: { ready: ReturnType<typeof Promise.withResolvers<void>>; waiting: ReturnType<typeof Promise.withResolvers<void>>;
      staleOnce: boolean } | undefined;
    const attempts: string[] = [];
    async function serveMail(id: string, writer: TransactionPort) {
      listeners.push(await listenLocal(local, id, async function* ({ request }) {
        attempts.push(id + '/' + request.commandId);
        yield execute(writer, request, owner, mail);
      }));
    }
    await serveMail(published, incumbent.transactions);
    // Candidate probes use the private launch. Public mail uses the company registration.
    let probing = next.engineLaunchId;
    listeners.push(await listenLocal(local, 'supervisor', async function* (frame) {
      if (!frame.mailWriter) { yield { ...instance, engineLaunchId: probing }; return; }
      assert.equal(frame.companyId, company.companyId);
      if (transfer?.staleOnce) transfer.staleOnce = false;
      else if (transfer) {
        transfer.waiting.resolve();
        await transfer.ready.promise;
      }
      yield { ...instance, engineLaunchId: published };
    }));
    const client = await connectLocal(local);
    async function sendDuringCut(id: string, staleOnce: boolean) {
      transfer = { ready: Promise.withResolvers<void>(), waiting: Promise.withResolvers<void>(), staleOnce };
      const letter = { ...header, protocolMajor: 1 as const, method: 'conversation.send' as const, commandId: id,
        params: { workspace, recipients: [otherRole], messageId: id, conversationId: 'owner/leader', body: id } };
      const cli = fileURLToPath(new URL('../../../cli/target/src/main.js', import.meta.url));
      const pending = promisify(execFile)(process.execPath, [cli, '--instance', instance.instanceId, 'conversation', 'send',
        '--target', JSON.stringify(company), '--params', JSON.stringify(letter.params), '--command-id', id],
      { env: { HOME: temp, USERPROFILE: temp, LOCALAPPDATA: dataHome, XDG_DATA_HOME: dataHome,
        SystemRoot: process.env.SystemRoot, PATH: process.env.PATH } }).then(({ stdout }) => JSON.parse(stdout));
      await Promise.race([transfer.waiting.promise, pending.then(() => assert.fail('Mail returned before acquisition'))]);
      return async (acquired: WriterIdentity, db: DatabaseSync, writer: TransactionPort) => {
        await serveMail(acquired.engineLaunchId, writer);
        published = acquired.engineLaunchId;
        transfer!.ready.resolve();
        transfer = undefined;
        const receipt = await pending;
        assert.equal(receipt.status, 'received');
        assert.equal(receipt.commandId, id);
        assert.deepEqual(await client.command(letter), receipt);
        const events = db.prepare("SELECT event_json FROM events WHERE event_json->>'$.commandId'=? AND event_json->>'$.kind'='conversation.sent'").all(id);
        assert.equal(events.length, 1);
        const stored = db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id=?").get(id);
        assert.equal(JSON.parse(String(stored?.value_json)).body, id);
        assert.equal(attempts.filter(s => s.endsWith('/' + id)).length, staleOnce ? 3 : 2);
      };
    }
    const preflight: CandidatePreparation = { ...request, instanceRoot, database,
      space: { temporaryDirectory: temp, walGrowthBytes: 4096, assets: [{ directory: temp, additionalBytes: 0 }], proxies: [] },
      verifyInstalled: async () => signedBuild,
      async probe(copy) {
        const isolated = openRuntimeDatabase(copy);
        try { assert.equal(isolated.prepare('PRAGMA user_version').get()?.user_version, candidateSchemaVersion); }
        finally { isolated.close(); }
        return (await connectLocal(local)).query({ ...header, method: 'runtime.status', commandId: 'probe', target: instance, params: {} });
      },
      async recordPrepared(previous, prepared) { assert.deepEqual(previous, old); incumbent.prepared(prepared); },
    };
    await assert.rejects(prepareCandidate(running(next), { ...preflight, space: { ...preflight.space,
      proxies: [{ treeId: tree.treeId, directory: temp, capacityBytes: 10, unconfirmedBytes: 8, additionalBytes: 3 }] } }), /short by 1/);
    const archive = join(instanceRoot, baselinePaths(updateId).directory);
    renameSync(archive, archive + '.offline');
    await assert.rejects(prepareCandidate(running(next), preflight), { code: 'ENOENT' });
    renameSync(archive + '.offline', archive);
    await assert.rejects(port.handoff(request), /No matching prepared/);
    const prepared = await prepareCandidate(running(next), preflight);
    assert.equal(prepared.before.schemaVersion, 4);
    blocked(() => openNext(candidate.transactions), 'runtime.writer');
    const ticket = await port.handoff(request);
    assert.deepEqual(await port.handoff(request), ticket);
    assert.deepEqual(ticket.proxyWatermarks, [{ tree, positions }]);
    assert.equal(ticket.commitSequence, watermark(incumbent.db));
    blocked(() => openNext(incumbent.transactions), 'runtime.writer');
    await assert.rejects(port.acquire({ ...ticket, commitSequence: ticket.commitSequence - 1 }), /Handoff ticket/);
    assert.equal(incumbent.db.prepare('PRAGMA user_version').get()?.user_version, 4);
    const finishUpgradeMail = await sendDuringCut('mail-during-upgrade', true);
    const acquired = await port.acquire(ticket);
    await finishUpgradeMail(acquired.writer, candidate.db, candidate.transactions);
    assert.deepEqual(acquired.writer, next);
    assert.deepEqual(await port.acquire(ticket), acquired);
    assert.equal(candidate.db.prepare('PRAGMA user_version').get()?.user_version, candidateSchemaVersion);
    assert.deepEqual(await port.readExecution(company, updateId), { updateId, writer: next });
    for (const method of ['execution.prepare', 'execution.dispatch', 'execution.consume', 'outbox.claim', 'approvals.setRules']) {
      blocked(() => transaction(candidate.transactions, method, unused), 'runtime.activation');
    }

    const { actor, dispatch, handler, originalReceipt, permit } = work;
    blocked(() => execute(incumbent.transactions, dispatch, actor, handler), 'runtime.writer');
    assert.deepEqual(execute(candidate.transactions, dispatch, actor, handler), originalReceipt);
    blocked(() => execute(candidate.transactions, { ...dispatch, commandId: 'new-dispatch' }, actor, handler), 'runtime.activation');
    assert.equal(result(originalReceipt).version, 1);
    const link = { local: instance, peer: instance, engineLaunchId: next.engineLaunchId, connectionGeneration: 2 };
    const frame = { sender: instance, receiver: instance, protocolMajor: 1, requestId: 'challenge',
      engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration };
    const challenge: DriverHandshake = { kind: 'driver.handshake', header: frame, tree, challenge: 'challenge' };
    const hostPosition: ProxyWatermark['positions'][number] = { consumer: 'driverHost', stream: 'rawOutput', contiguousThrough: 6, gaps: [] };
    const checkpoint: DriverCheckpoint = { ...challenge, kind: 'driver.checkpoint', driverLaunchId: 'original-host',
      positions: [hostPosition], liveRound: { target: vendor, consumptionId: permit.consumptionId,
        pendingRequests: [{ vendorRequestId: 'callback' }] } };
    const advanced = { ...positions[1]!, contiguousThrough: 3 };
    const raw = positions[0]!;
    const proxy: ProxyWatermark = { tree, positions: [{ ...raw, gaps: [] }, advanced, { ...hostPosition, contiguousThrough: 4 }] };
    const resume = (watermark: ProxyWatermark, host = checkpoint) => transaction(candidate.transactions, 'execution.reattach',
      tx => resumeCheckpoint(tx, next, link, challenge, host, watermark));
    assert.deepEqual(resume(proxy), { positions: [raw, advanced, hostPosition], liveRound: checkpoint.liveRound, permitId: permit.permitId });
    assert.deepEqual(resume({ tree, positions: [{ ...raw, contiguousThrough: 7, gaps: [] }] }).positions[0], raw);
    assert.deepEqual(resume({ tree, positions: [{ ...raw, gaps: [{ first: 11, last: 13 }, { first: 9, last: 11 }] }] }).positions[0],
      { ...raw, gaps: [{ first: 9, last: 13 }] });
    assert.throws(() => resume({ tree, positions: [{ ...raw, contiguousThrough: -1 }] }), /Invalid driver checkpoint or proxy/);
    assert.throws(() => resume({ tree, positions: [{ ...raw, gaps: [{ first: 8, last: 9 }] }] }), /Invalid gap/);
    assert.throws(() => resume(proxy, { ...checkpoint, positions: [{ ...hostPosition, gaps: [{ first: 9, last: 8 }] }] }), /Invalid gap/);
    const tool: ToolResult = { kind: 'driver.toolResult', target: vendor, header: { ...frame, requestId: 'original-result' },
      toolCallId: 'long-tool', sourceRef: 'result-ref', body: 'tool finished' };
    const ingest = (report: ToolResult) => transaction(candidate.transactions, 'execution.report',
      tx => ingestReport(candidate.db, tx, budget, link, tree, report));
    const rich: ToolResult = { ...tool, activity: { kind: 'toolResult', toolCallId: tool.toolCallId, toolName: 'Bash' } };
    const ack = ingest(rich);
    assert.equal(ack.header.requestId, tool.header.requestId);
    assert.deepEqual(ingest(rich), ack);
    assert.deepEqual(ingest(tool), ack);
    const receipt = candidate.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.report' AND id=?")
      .get(JSON.stringify([tool.target.round.attemptId, tool.header.requestId]));
    const { header: _transport, ...oldFact } = tool;
    assert.deepEqual(JSON.parse(String(receipt!.value_json)).fact, oldFact);
    assert.throws(() => ingest({ ...rich, activity: { ...rich.activity!, toolName: 'Write' } }), /Conflicting replayed report/);
    finishCallback(candidate.transactions, work);
    const letter = { ...header, method: 'conversation.send', commandId: 'in-flight-letter', params: {
      workspace, recipients: [otherRole], messageId: 'new-letter', conversationId: 'owner/leader', body: 'Work after switch' } };
    const received = execute(candidate.transactions, letter, owner, mail);
    assert.equal(received.status, 'received');

    const selected: VersionSelection = { updateId, writer: next, previousHealthyBuild: old.build };
    select(selected);
    clock.mockReturnValue(ticket.expiresAtMs + 1);
    select();
    await assert.rejects(port.activate(selected), /selection/);
    select({ ...selected, writer: { ...next, writerEpoch: old.writerEpoch } });
    await assert.rejects(port.activate(selected), /selection/);
    blocked(() => openNext(candidate.transactions), 'runtime.activation');
    select(selected);
    const activated = await port.activate(selected);
    assert.deepEqual(await port.activate(selected), activated);
    assert.equal(watermark(candidate.db), activated.commitSequence);
    const newPermit = openNext(candidate.transactions);
    assert.notEqual(newPermit.permitId, permit.permitId);
    assert.equal(newPermit.binding.round.attemptId, nextRound.attemptId);

    const restarted = { ...next, engineLaunchId: 'restarted' };
    const wrongEpoch = launch({ ...restarted, engineLaunchId: 'unissued-epoch', writerEpoch: 3 });
    assert.throws(() => wrongEpoch.start(next), /Installed writer differs/);
    const replacement = launch(restarted);
    replacement.start(next);
    assert.deepEqual(await port.readExecution(company, updateId), { updateId, writer: restarted, activation: activated });
    blocked(() => execute(candidate.transactions, letter, owner, mail), 'runtime.writer');
    assert.deepEqual(execute(replacement.transactions, letter, owner, mail), received);
    assert.deepEqual(openNext(replacement.transactions), newPermit);
    const count = (domain: string) => replacement.db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=?').get(domain)!.n;
    assert.equal(count('runtime.activation'), 1);
    assert.equal(count('budget.reservation'), 2);
    assert.equal(count('budget.permitUse'), 1);
    assert.equal(count('approvals.consumption'), 1);
    assert.equal(count('assignments.assignment'), 1);
    closeWriters();
    endpoints.clear();
    sources.clear();
    assert.deepEqual(await port.readExecution(company, updateId), { updateId, writer: restarted, activation: activated });

    // The retained version prepares on the current DB even when the disaster backup is offline.
    renameSync(archive, archive + '.offline');
    async function prepareReturn(previousWriter: WriterIdentity, nextEngineLaunchId: string) {
      const writer = { ...old, writerEpoch: previousWriter.writerEpoch + 1, engineLaunchId: nextEngineLaunchId };
      const engine = launch(writer);
      const stopped = stoppedHandoffSource(engine.db, previousWriter, { proxyWatermarks: () => [proxy], ticketLifetimeMs: 60_000 });
      sources.set(previousWriter.engineLaunchId, { handoff: request => stopped.handoff(handoffWithSource(instanceRoot, request)) });
      endpoints.set(nextEngineLaunchId, engine.control);
      probing = nextEngineLaunchId;
      const back = { updateId, previousWriter, nextEngineLaunchId, nextBuild: writer.build };
      writeFileSync(journal, JSON.stringify({ updates: [{ updateId, rollbackReason: 'owner requested rollback', attempt: back }],
        commands: [{ updateId, key: JSON.stringify(['mac', 'owner', 'owner', 1, 'rollback-command']) }] }));
      const proof = await prepareCandidate(running(writer), { ...preflight, ...back, verifyInstalled: async () => retained,
        async recordPrepared(previous, prepared) { assert.deepEqual(previous, previousWriter); stopped.prepared(prepared); } });
      assert.equal(proof.before.schemaVersion, candidateSchemaVersion);
      assert.equal(proof.firstBaselineDigest, prepared.firstBaselineDigest);
      const ticket = await port.handoff(back);
      const head = engine.db.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.handoffHead' AND id='current'").get()!;
      assert.deepEqual(JSON.parse(String(head.value_json)).originBuild, old.build);
      return { writer, engine, ticket };
    }
    const first = await prepareReturn(restarted, 'rollback-1');
    const firstSelection = { ...selected, writer: first.writer };
    let previous = restarted;
    if (cut === 'at ticket expiry') {
      clock.mockReturnValue(first.ticket.expiresAtMs);
      await assert.rejects(port.acquire(first.ticket), /expired handoff/);
      // Recover the same update from the pre-originBuild head format.
      first.engine.db.exec("UPDATE current_rows SET value_json=json_remove(value_json, '$.originBuild') " +
        "WHERE domain='runtime.handoffHead' AND id='current'");
    } else if (cut === 'after acquire') {
      assert.deepEqual((await port.acquire(first.ticket)).writer, first.writer);
      select(firstSelection);
      const restart = launch({ ...first.writer, engineLaunchId: 'restart-before-activation' });
      assert.throws(() => restart.start(first.writer), /Installed writer differs/);
      previous = first.writer;
    }
    closeWriters();
    endpoints.clear();
    sources.clear();
    assert.deepEqual(await port.readExecution(company, updateId), { updateId, writer: previous, activation: activated });
    const { writer: rollback, engine: returning, ticket: returnTicket } = await prepareReturn(previous, 'rollback-2');
    // A delayed request addressed to the superseded launch still sees the new cut.
    endpoints.set(first.writer.engineLaunchId, launch(first.writer).control);
    await assert.rejects(port.acquire(first.ticket), /Handoff ticket/);
    if (cut === 'after acquire') await assert.rejects(port.activate(firstSelection), /selection/);
    const finishRollbackMail = await sendDuringCut('mail-during-rollback', false);
    assert.deepEqual((await port.acquire(returnTicket)).writer, rollback);
    await finishRollbackMail(rollback, returning.db, returning.transactions);
    assert.equal(rollback.writerEpoch, cut === 'after acquire' ? 4 : 3);
    assert.deepEqual(await port.readExecution(company, updateId), { updateId, writer: rollback, activation: activated });
    const returnSelection = { ...selected, writer: rollback };
    select(returnSelection);
    clock.mockReturnValue(returnTicket.expiresAtMs + 1);
    const rolledBack = await port.activate(returnSelection);
    assert.deepEqual(await port.readExecution(company, updateId), { updateId, writer: rollback, activation: rolledBack });
    assert.deepEqual(execute(returning.transactions, letter, owner, mail), received);
    const rollbackEvents = returning.db.prepare("SELECT event_json FROM events WHERE event_json->>'$.commandId'='rollback-command'").all();
    assert.equal(rollbackEvents.length, 1);
    assert.equal(JSON.parse(String(rollbackEvents[0]!.event_json)).kind, 'runtime.rollbackRequested');

    transfer = { waiting: Promise.withResolvers<void>(), ready: Promise.withResolvers<void>(), staleOnce: false };
    const duringFailure = { ...letter, protocolMajor: 1 as const, method: 'conversation.send' as const, commandId: 'failed-transfer' };
    const refused = assert.rejects(client.command(duringFailure), (reason: unknown) => {
      const { error } = reason as { error: { code: string; correlationId: string } };
      return error.code === 'HOST_OFFLINE' && error.correlationId === duringFailure.commandId;
    });
    await transfer.waiting.promise;
    transfer.ready.reject({ error: { code: 'HOST_OFFLINE', location: 'runtime.writer', retry: 'sameCommand', correlationId: duringFailure.commandId } });
    await refused;
    assert.ok(!attempts.some(s => s.endsWith('/failed-transfer')));
  } finally {
    clock.mockRestore();
    for (const listener of listeners) await listener.close();
    closeWriters();
    rmSync(socketDirectory(local), { recursive: true, force: true });
    rmSync(temp, { recursive: true, force: true });
  }
});
