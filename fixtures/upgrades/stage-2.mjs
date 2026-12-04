import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { once } from 'node:events';
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { backup, DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Resolve every reader, writer and migration from the version under test. A
// packaged version has the same package layout as the compiled checkout.
export function engineModules(directory) {
  return createRequire(join(directory, 'apps/engine/package.json'));
}

export function legacyMail(db) {
  const row = db.prepare(`SELECT s.device_id, s.instance_id, s.company_id,
    json_extract(o.value_json, '$.roleIds[0]') AS role_id, json_extract(b.value_json, '$.workspace') AS workspace
    FROM company_state s JOIN current_rows o ON o.domain = 'organization.company' AND o.id = s.company_id
    JOIN current_rows b ON b.domain = 'organization.business' AND b.id = json_extract(o.value_json, '$.businessId')`).get();
  assert.ok(row?.role_id && row.workspace, 'The current database copy must contain an initialized company and role');
  const target = { deviceId: row.device_id, instanceId: row.instance_id, companyId: row.company_id };
  return { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.send', target, params: {
    messageId: randomUUID(), conversationId: 'owner/' + row.role_id, body: 'RawDesk compatibility check',
    workspace: JSON.parse(row.workspace), recipients: [{ ...target, roleId: row.role_id }],
  } };
}

export function runWriter(build, database, commands, installedBuild) {
  const output = execFileSync(build.node, [fileURLToPath(new URL('./probe-writer.mjs', import.meta.url)), build.entry, build.presets],
    { input: JSON.stringify({ ...database, commands, installedBuild }), encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'] });
  return JSON.parse(output);
}

export function readBack(candidate, copy, reply, receipt) {
  assert.deepEqual(runWriter(candidate, copy, [reply]), [receipt]);
  const { messageId, recipients: [role], conversationId, body } = reply.params;
  const db = new DatabaseSync(copy.path, { readOnly: true });
  try {
    const { readGroupMailbox } = engineModules(candidate.directory)('@rawdesk/sqlite-store/group-read');
    const view = readGroupMailbox(db, { author: { ...reply.target, kind: 'role', subjectId: role.roleId } },
      { role, conversationId, afterSequence: receipt.commitSequence - 1 });
    assert.equal(view.messages.find(m => m.messageId === messageId)?.body, body);
    assert.deepEqual(view.deliveries.filter(d => d.messageId === messageId), receipt.result.deliveries);
  } finally { db.close(); }
}

function command(target, method, params, extra = {}) {
  return { protocolMajor: 1, commandId: randomUUID(), target, method, params, ...extra };
}

function owner({ deviceId, instanceId }) {
  return { source: { deviceId, instanceId }, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
}

function result(receipt) {
  assert.ok(!receipt.error, JSON.stringify(receipt.error));
  return receipt.result;
}

function value(db, domain, id) {
  const row = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(domain, id);
  assert.ok(row, 'Missing ' + domain + '/' + id);
  return JSON.parse(row.value_json);
}

function write(writer, company, method, work) {
  const request = command(company, method, {});
  return result(writer.commit(request, owner(company), tx => ({
    status: 'applied', commandId: request.commandId, commitSequence: tx.commitSequence, result: work(tx) ?? {},
  })));
}

export function createOfficeCompany(directory, instanceRoot, instance) {
  const load = engineModules(directory);
  const { macOSLayout } = load('@rawdesk/contracts/base');
  const { companyAddressFor } = load('@rawdesk/organization/preset');
  const { openCompanyDatabase } = load('@rawdesk/sqlite-store/company-db');
  const { companyTransactions } = load('@rawdesk/sqlite-store/writer');
  const { execute } = load('@rawdesk/command-runtime/execute');
  const { mailHandlers } = load('./target/src/server.js');
  const office = { ownerDeviceId: instance.deviceId, rootId: 'compat-office', relativePath: '.' };
  const request = command(instance, 'organization.create', { presetId: 'default', workspace: office }, { expectedVersion: 0 });
  const caller = owner(instance);
  const company = companyAddressFor(request, caller);
  const path = join(instanceRoot, macOSLayout.companyDatabase(company.companyId));
  mkdirSync(dirname(path), { recursive: true });
  const db = openCompanyDatabase({ path, company });
  try {
    const mail = mailHandlers(join(directory, 'presets'), company);
    const created = result(execute(companyTransactions(db, company), request, caller, mail(request.method)));
    assert.deepEqual(created.company, company);
    assert.deepEqual(value(db, 'organization.company', company.companyId).office, office);
    const role = created.roles.find(r => r.address.roleId === 'ceo').address;
    const round = { role, sessionId: randomUUID(), occupancyGeneration: 1, attemptId: randomUUID(), roundId: randomUUID() };
    return { company, instanceRoot, path, office, round, tree: { launchId: round.sessionId, treeId: randomUUID(), treeGeneration: 1 } };
  } finally { db.close(); }
}

function fileBlindAnswer(load, db, writer, company) {
  const { groupHandlers } = load('@rawdesk/command-runtime/group-commands');
  const { execute } = load('@rawdesk/command-runtime/execute');
  const { readBlindReply } = load('@rawdesk/sqlite-store/group-read');
  const handlers = groupHandlers({ readBlindReply: (...args) => readBlindReply(db, ...args), trustedOwner: () => false });
  const [author, collector, other] = ['worker', 'ceo', 'leader'].map(subjectId => ({ ...company, kind: 'role', subjectId }));
  const conversationId = randomUUID();
  const replyId = randomUUID();
  const body = 'unrevealed/' + replyId;
  const open = command(company, 'conversation.open', { conversationId, members: [author, collector, other], collector });
  result(execute(writer, open, owner(company), handlers[open.method]));
  const file = command(company, 'conversation.send', { kind: 'blindReply', conversationId, replyId, body });
  result(execute(writer, file, { ...owner(company), principal: 'role', subjectId: author.subjectId }, handlers[file.method]));
  return { conversationId, replyId, body, author, collector, other };
}

function approveMerge(load, db, writer, sample, vendor, sourceRepository, updateId, resultCommit) {
  const { company, round } = sample;
  const { role } = round;
  const caller = owner(company);
  const actor = { ...caller, principal: 'role', subjectId: role.roleId, sourceGeneration: round.occupancyGeneration };
  const { execute } = load('@rawdesk/command-runtime/execute');
  const { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } = load('@rawdesk/command-runtime/owner-authorize');
  const { requestApprovalHandler, executeApprovalOwnerChange, consumeManagedAction } = load('@rawdesk/command-runtime/managed-action');
  const { recordResult } = load('@rawdesk/approvals/decision');
  const { registerMergedUpdate } = load('@rawdesk/command-runtime/update-ports');
  const { put } = load('./target/src/execution/wake.js');
  const target = { kind: 'pullRequestMerge', pullRequest: { repository: sourceRepository, number: 36 },
    targetBranch: 'main', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40), strategy: 'merge' };
  const actionId = randomUUID();
  const originalAction = { sourceId: actionId, originalRef: actionId, commandId: actionId, causeId: round.attemptId,
    round, holder: caller.source, settingsVersion: 'office-1' };
  const binding = { actionId, scope: 'company', companyId: company.companyId, execution: caller.source,
    operation: 'git.merge', target, originalAction, mailbox: { role, conversationId: 'owner/ceo', messageId: randomUUID() },
    parameterDigest: 'd'.repeat(64), request: { kind: 'vendor', target: vendor, toolCallId: actionId, vendorRequestId: randomUUID() },
    expiresAtMs: Date.now() + 60_000 };
  const lookup = (_tx, id) => id === actionId ? { binding, parameters: {}, coverage: [] } : undefined;
  const ask = command(company, 'approvals.request', { actionId, operation: binding.operation, target, parameters: {} });
  const { approvalId } = result(execute(writer, ask, caller, requestApprovalHandler(lookup)));
  const { bindingDigest } = value(db, 'approvals.action', actionId);

  // Exercise the signed decision and single consumption on this disposable
  // database. The test key exists only in this process.
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const control = { address: caller.source, controlId: 'compat-owner', publicKey };
  const approve = command(company, 'approvals.approve', { approvalId, actionId, bindingDigest }, { expectedVersion: 1 });
  const challenge = result(issueOwnerChallenge(writer, command(company, 'owner.challenge', challengeRequest(approve, approvalId)), caller, control));
  const proof = { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
  const decision = result(executeApprovalOwnerChange(writer, { ...approve, params: { ...approve.params, proof } }, caller, control, lookup));
  const consume = command(company, 'approvals.consume', { approvalId, decisionId: decision.decisionId });
  const consumed = consumeManagedAction(writer, consume, actor, lookup);
  result(consumed.receipt);
  assert.deepEqual(consumed.dispatch.binding.request, binding.request);
  assert.deepEqual(consumeManagedAction(writer, consume, actor, lookup), { receipt: consumed.receipt });
  const { consumptionId } = consumed.dispatch.consumption;
  write(writer, company, 'fixture.mergeReceipt', tx => {
    put(tx, { domain: 'approvals.mergeBranch', id: actionId }, { defaultBranch: target.targetBranch });
    tx.apply(recordResult(tx, { actionId, consumptionId, state: 'confirmed', evidenceRef: 'fixture/merge', resultCommit }));
    const registration = registerMergedUpdate(tx, actionId, updateId, sourceRepository);
    assert.equal(registration.ticket.updateId, updateId);
    tx.apply(registration.changes);
  });
  return { actionId, approvalId, consumptionId };
}

// An actual preset, company-only admission, consumed input, separate unread
// delivery, private blind reply, approval and meter reading share this DB.
export function addOfficeWork(directory, sample, initialIdentity, sourceRepository, updateId, resultCommit) {
  const { company, office, round, tree } = sample;
  const { role, attemptId } = round;
  const load = engineModules(directory);
  const { openRuntimeDatabase } = load('@rawdesk/sqlite-store/writer-epoch');
  const { companyTransactions } = load('@rawdesk/sqlite-store/writer');
  const { mailHandlers } = load('./target/src/server.js');
  const { execute } = load('@rawdesk/command-runtime/execute');
  const { assignOccupant } = load('@rawdesk/occupancy/attempt');
  const { admitRound, createBudgetPort, settleRound } = load('@rawdesk/command-runtime/admit-round');
  const { prepareMailWake } = load('./target/src/execution/wake.js');
  const { takeOpen, confirmTree, consumeOpenPermit } = load('./target/src/execution/dispatch.js');
  const { interventionMailHandler, ingestInterventionReport } = load('./target/src/execution/intervene.js');
  const { originalRecord, appendOriginal } = load('@rawdesk/memory/originals');
  const caller = owner(company);
  const execution = caller.source;
  const scope = { scope: 'company', companyId: company.companyId };
  const db = openRuntimeDatabase(sample);
  try {
    const writer = companyTransactions(db, company);
    const mail = mailHandlers(join(directory, 'presets'), company);
    const send = interventionMailHandler(mail('conversation.send'));
    const leader = { ...company, roleId: 'leader' };
    const letter = command(company, 'conversation.send', { ...scope, messageId: randomUUID(), conversationId: 'owner/ceo',
      body: 'Office review', recipients: [role, leader], mentions: [role], workspace: office });
    result(execute(writer, letter, caller, send));
    const { header, challenge } = initialIdentity;
    const link = { local: execution, peer: execution, engineLaunchId: header.engineLaunchId, connectionGeneration: header.connectionGeneration };
    const vendor = { round, vendorSessionId: randomUUID(), vendorConnectionGeneration: 1 };
    const budget = createBudgetPort(() => ({ vendor: 'compat-vendor', currency: 'USD', version: 'compat-price',
      sourceRef: 'fixture/prices', models: [{ model: 'compat-model',
        rates: { input: 2_000_000, output: 3_000_000, cacheRead: 1_000_000, cacheCreation: 4_000_000 } }] }));
    const paid = write(writer, company, 'fixture.completedRound', tx => {
      tx.apply(assignOccupant(tx, role, { ...scope, execution, sessionId: round.sessionId, settingsVersion: 'office-1',
        model: 'compat-model', driverVersion: '1', accountRef: 'compat-account', accountConfigVersion: '1',
        accountWindowIds: [], relationVersion: 1, grantVersion: 0, ruleVersion: 0 }, 0));
      const prior = { ...round, attemptId: randomUUID(), roundId: randomUUID() };
      const basis = { kind: 'reported', sourceRef: prior.roundId, observedAtMs: 1 };
      const admission = admitRound(tx, budget, prior, { intentId: prior.attemptId, basis, estimatedMicros: 35, currency: 'USD', windows: [] });
      assert.ok(admission.admitted);
      tx.apply(admission.changes);
      tx.apply(budget.consumePermit(tx, admission.permit));
      const { consumptionId } = admission.permit;
      tx.apply(settleRound(tx, budget, consumptionId, { kind: 'driver.terminal', state: 'completed', header,
        target: { round: prior, vendorSessionId: prior.sessionId, vendorConnectionGeneration: 1 },
        sourceRef: prior.roundId, activityVersion: 1, reading: { consumptionId, model: 'compat-model', sourceId: prior.roundId,
          tokens: { input: 5, output: 2, cacheRead: 0, cacheCreation: 1 }, basis } }));
      return consumptionId;
    });
    const permit = write(writer, company, 'execution.prepare', tx => {
      const intent = prepareMailWake(db, tx, budget, { round, tree, workspace: office, credentialRefs: [],
        estimate: { intentId: attemptId, estimatedMicros: 35, currency: 'USD', windows: [],
          basis: { kind: 'estimated', sourceRef: 'compat-estimate', observedAtMs: 1 } } });
      assert.deepEqual(intent.workspace, office);
      const frame = takeOpen(tx, attemptId, link, { kind: 'tree.challenge', tree, header, challenge }, header.engineLaunchId);
      assert.deepEqual(frame.inputs.map(i => i.messageId), [letter.params.messageId]);
      confirmTree(tx, attemptId, link, initialIdentity);
      assert.equal(consumeOpenPermit(tx, budget, frame.permit), 'consumed');
      return frame.permit;
    });
    const { binding } = permit;
    const record = originalRecord({ ...scope, holder: execution, role, round, author: { ...company, kind: 'role', subjectId: role.roleId },
      sourceId: randomUUID(), kind: 'reply', body: 'Office review in progress', commandId: letter.commandId,
      conversationId: letter.params.conversationId, occurredAtMs: 2, settingsVersion: binding.settingsVersion });
    write(writer, company, 'execution.report', tx => {
      ingestInterventionReport(db, tx, budget, link, tree, { header, tree, kind: 'driver.roundOpened', target: vendor,
        workspaceIdentity: { workspace: office, volumeId: 'compat-volume', fileId: 'office' }, actualAccountRef: binding.accountRef,
        actualAccountConfigVersion: binding.accountConfigVersion, actualSettingsVersion: binding.settingsVersion,
        actualDriverVersion: binding.driverVersion, actualModel: binding.model });
      ingestInterventionReport(db, tx, budget, link, tree, { header: { ...header, requestId: randomUUID() },
        kind: 'driver.consumed', target: vendor, messageIds: [letter.params.messageId], vendorRequestId: randomUUID(), evidenceRef: 'echo' });
      tx.apply(appendOriginal(tx, record, []));
      const tokens = { input: 5, output: 2, cacheRead: 0, cacheCreation: 1 };
      tx.apply(budget.recordMeter(tx, { rawSourceId: 'provider-step', meterSequence: 1, parentInclusion: 'independent',
        reading: { consumptionId: permit.consumptionId, sourceId: 'provider-step', sourceSequence: 1, model: binding.model,
          tokens, basis: { kind: 'reported', observedAtMs: 3, sourceRef: 'provider-step' } } }, tokens));
    });
    const approval = approveMerge(load, db, writer, sample, vendor, sourceRepository, updateId, resultCommit);
    const blind = fileBlindAnswer(load, db, writer, company);
    return { ...sample, letter, vendor, permit, paid, record, approval, blind, updateId };
  } finally { db.close(); }
}

// The digest covers original SQLite strings, row versions and commit positions.
// These domains have no legitimate mutations while the probe only sends mail.
export function preservedFacts(db, throughSequence) {
  function digest(rows) {
    const hash = createHash('sha256');
    let count = 0;
    for (const row of rows) {
      hash.update(JSON.stringify(row) + '\n');
      count++;
    }
    return { count, digest: hash.digest('hex') };
  }
  const domains = ['organization.company', 'organization.business', 'organization.role', 'organization.relation',
    'occupancy.current', 'occupancy.attempt', 'execution.mailIntent', 'execution.send', 'execution.vendorRound',
    'conversations.consumePosition', 'conversations.blindReplyRef', 'approvals.action', 'approvals.approval',
    'approvals.consumption', 'approvals.decision', 'approvals.result', 'approvals.rules', 'owner.decision',
    'workspaces.worktree', 'assignments.assignment', 'assignments.claim', 'assignments.delivery',
    'budget.reservation', 'budget.permitUse',
    'budget.consumption', 'budget.ledger', 'budget.usage', 'budget.usageSource', 'budget.posting', 'runtime.updateTicket'];
  // Sending probe mail may append delivery evidence and owner inbox items.
  // Every pre-cut row in these domains must still match its original bytes.
  const appendable = ['memory.original', 'conversations.message', 'conversations.delivery', 'conversations.roundDelivery', 'owner-inbox.item'];
  const rows = db.prepare('SELECT id, version, value_json, commit_sequence FROM current_rows WHERE domain=? AND commit_sequence<=? ORDER BY id');
  const facts = Object.fromEntries([...domains, ...appendable].map(domain =>
    [domain, digest(rows.iterate(domain, appendable.includes(domain) ? throughSequence : Number.MAX_SAFE_INTEGER))]));
  const hasBlindReplies = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='conversations_blind_reply'").get();
  facts.conversations_blind_reply = digest(hasBlindReplies
    ? db.prepare('SELECT * FROM conversations_blind_reply ORDER BY conversation_id, reply_id').iterate() : []);
  return facts;
}

export function verifyOfficeWork(directory, db, sample) {
  const load = engineModules(directory);
  const { round, company, permit, record, letter, approval, blind, office } = sample;
  const { readBlindReply } = load('@rawdesk/sqlite-store/group-read');
  const scope = { scope: 'company', companyId: company.companyId };
  const checkScope = data => {
    assert.equal(data.companyId, scope.companyId);
    assert.equal(data.scope, scope.scope);
    assert.ok(!Object.hasOwn(data, 'businessId'));
  };
  const attempt = value(db, 'occupancy.attempt', round.attemptId);
  const reservation = value(db, 'budget.reservation', permit.intentId);
  assert.deepEqual(attempt.binding, permit.binding);
  assert.deepEqual(reservation.permit, permit);
  assert.deepEqual(value(db, 'execution.mailIntent', round.attemptId).workspace, office);
  const original = value(db, 'memory.original', record.recordId);
  assert.deepEqual(original, record);
  const action = value(db, 'approvals.action', approval.actionId).binding;
  for (const scoped of [attempt.binding, original, reservation.permit.binding, action]) checkScope(scoped);
  assert.deepEqual(action.originalAction.round, round);
  assert.equal(value(db, 'approvals.approval', approval.approvalId).consumptionId, approval.consumptionId);
  assert.equal(value(db, 'approvals.consumption', approval.consumptionId).actionId, approval.actionId);
  assert.equal(value(db, 'runtime.updateTicket', approval.consumptionId).updateId, sample.updateId);
  const usage = value(db, 'budget.usage', JSON.stringify([permit.consumptionId, 'provider-step']));
  assert.equal(usage.amount, 20);
  assert.deepEqual(usage.rawTokens, { input: 5, output: 2, cacheRead: 0, cacheCreation: 1 });
  const posting = db.prepare(`SELECT value_json FROM current_rows WHERE domain='budget.posting'
    AND value_json ->> '$.consumptionId'=? AND value_json ->> '$.kind'='used' AND value_json ->> '$.scope.kind'='company'`).all(sample.paid);
  assert.equal(posting.length, 1);
  const charged = JSON.parse(posting[0].value_json);
  assert.equal(charged.scope.scopeId, company.companyId);
  assert.equal(charged.amount, 20);
  const deliveries = letter.params.recipients.map(r => value(db, 'conversations.delivery', JSON.stringify([letter.params.messageId, r.roleId])));
  assert.deepEqual(deliveries.map(d => d.status), ['consumed', 'pending']);
  const watermark = value(db, 'conversations.consumePosition', round.role.roleId).throughSequence;
  assert.equal(watermark, value(db, 'conversations.message', letter.params.messageId).commitSequence);
  for (const author of [blind.author, blind.collector]) {
    assert.equal(readBlindReply(db, { author }, blind.conversationId, blind.replyId)?.body, blind.body);
  }
  assert.equal(readBlindReply(db, { author: blind.other }, blind.conversationId, blind.replyId), undefined);
  const boss = { ...company, kind: 'owner', subjectId: 'owner' };
  assert.equal(readBlindReply(db, { author: boss, trustedOwner: true }, blind.conversationId, blind.replyId)?.body, blind.body);
  assert.equal(readBlindReply(db, { author: boss, trustedOwner: false }, blind.conversationId, blind.replyId), undefined);
  return { watermark, chargedMicros: charged.amount };
}

export function checkUnknown(db, format, ports) {
  const event = db.prepare('SELECT event_json FROM events WHERE event_id=?').get(format.event.eventId);
  assert.equal(event.event_json, JSON.stringify(format.event));
  assert.deepEqual(ports.viewStoredEvent(JSON.parse(event.event_json), new Set(['conversation.sent'])),
    { state: 'unknown', event: format.event });
  const row = db.prepare('SELECT action_id, kind, payload_json FROM outbox WHERE action_id=?').get(format.action.actionId);
  const action = { actionId: row.action_id, kind: row.kind, rawPayload: row.payload_json };
  assert.deepEqual(ports.resolvePendingAction(action, new Map([['mail.deliver', 'deliver']])),
    { state: 'awaitingNewerVersionOrReview', action: { ...format.action, kind: 'next.publish' } });
}

// The issued build is a fixture for writer handoff. Its baseline uses the real
// snapshot, pins and signature verifier, with a key owned by this scratch instance.
export async function prepareOfficeUpdate(directory, sample, healthyBuild, candidate) {
  const load = engineModules(directory);
  const { company, instanceRoot, updateId } = sample;
  const { baselinePaths, buildPublicKeyFile, engineVersion } = load('@rawdesk/command-runtime/update-ports');
  const { applyBaselineMutation, prepareBaseline } = load('@rawdesk/sqlite-store/backup/snapshot');
  const { pinReferences } = load('@rawdesk/artifact-store/pin-references');
  const { canonicalOwnerJSON } = load('@rawdesk/command-runtime/owner-authorize');
  const { companyEpochWriter, openRuntimeDatabase } = load('@rawdesk/sqlite-store/writer-epoch');
  const { put } = load('./target/src/execution/wake.js');
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const signed = manifest => {
    const bytes = Buffer.from(canonicalOwnerJSON(manifest));
    return { manifest, proof: { manifestDigest: digest(bytes), publicKeyRef: 'sha256:' + digest(point),
      signature: sign('sha256', bytes, privateKey).toString('base64') } };
  };
  writeFileSync(join(instanceRoot, buildPublicKeyFile), point);
  const configs = join(instanceRoot, 'fixture-configurations');
  mkdirSync(configs);
  const db = openRuntimeDatabase(sample);
  try {
    const identity = { company, build: healthyBuild, engineLaunchId: randomUUID(), writerEpoch: 1 };
    const writer = companyEpochWriter(db, identity);
    writer.start();
    const published = await prepareBaseline({ instanceRoot, database: sample, engineLaunchId: identity.engineLaunchId,
      write: mutation => write(writer.transactions, company, 'fixture.baseline', tx => applyBaselineMutation(tx, mutation)),
      configurationFile: async config => {
        const bytes = config.kind === 'preset' ? readFileSync(join(directory, 'presets', config.ownerId,
          config.roleKey ? 'roles/' + config.roleKey + '.json' : 'company.json')) : Buffer.from(JSON.stringify(config));
        const file = digest(bytes);
        writeFileSync(join(configs, file), bytes);
        return { file, digest: file };
      },
      pinReferences: (list, dest) => pinReferences(list, dest, { asset: configs, configuration: configs, segment: configs }),
      updater: { signBaseline: async manifest => signed(manifest) },
    }, updateId);
    assert.equal(published.state, 'published');
    const { manifest, proof } = published.baseline;
    const paths = baselinePaths(updateId);
    assert.ok(existsSync(join(instanceRoot, paths.database)));
    assert.ok(manifest.references.every(r => r.ref.startsWith('files/') && existsSync(join(instanceRoot, paths.directory, r.ref))));
    const build = signed({ ...candidate, engineVersion,
      update: { updateId, firstBaselineDigest: proof.manifestDigest } });
    write(writer.transactions, company, 'fixture.build', tx => put(tx, { domain: 'runtime.build', id: updateId }, build));
    return { firstBaselineDigest: proof.manifestDigest, healthyBuild };
  } finally { db.close(); }
}

export async function handoffOffice(sample, from, to, nextBuild, { firstBaselineDigest, healthyBuild }) {
  const source = engineModules(from)('@rawdesk/sqlite-store/writer-epoch');
  const target = engineModules(to)('@rawdesk/sqlite-store/writer-epoch');
  const { company, updateId } = sample;
  const db = source.openRuntimeDatabase(sample);
  try {
    const previousWriter = value(db, 'runtime.writer', 'current');
    const incumbent = source.companyEpochWriter(db, previousWriter);
    const next = { company, build: nextBuild, writerEpoch: previousWriter.writerEpoch + 1, engineLaunchId: randomUUID() };
    const request = { updateId, previousWriter, nextBuild, nextEngineLaunchId: next.engineLaunchId };
    const path = join(sample.instanceRoot, 'rehearsal-' + next.engineLaunchId + '.sqlite');
    await backup(db, path);
    const rehearsal = new DatabaseSync(path);
    let prepared;
    try { prepared = target.rehearseMigration(rehearsal); }
    finally { rehearsal.close(); rmSync(path); }
    incumbent.prepared({ ...request, ...prepared, firstBaselineDigest });
    const ticket = incumbent.handoff(request, () => [{ tree: sample.tree, positions: [] }], 60_000);
    const receiver = target.companyEpochWriter(db, next);
    assert.deepEqual(receiver.acquire(ticket).writer, next);
    const selection = { updateId, writer: next, previousHealthyBuild: healthyBuild };
    const activation = receiver.activate(selection, id => id === updateId ? selection : undefined);
    const state = target.readExecution(sample, updateId);
    assert.deepEqual(state, { updateId, writer: next, activation });
    assert.deepEqual(activation.writer, next);
    return next;
  } finally { db.close(); }
}

// The repository test has no installed instance. Exercise the same domain
// writers and real handoffs with protocol frames; the retained-build command
// separately verifies that an installed supervisor can recover the live PIDs.
export async function verifyOfficeFixture(directory, temp) {
  const fixture = JSON.parse(readFileSync(new URL('./manifest-signatures.json', import.meta.url), 'utf8'));
  const candidate = fixture.build.manifest;
  const previous = { ...candidate, build: { buildId: 'previous', artifactDigest: '1'.repeat(64) } };
  const instance = { deviceId: 'fixture-mac', instanceId: 'compat' };
  const office = createOfficeCompany(directory, temp, instance);
  const identity = { kind: 'tree.identity', bootId: 'fixture-boot', tree: office.tree, activeRound: office.round,
    header: { protocolMajor: 1, sender: instance, receiver: instance, engineLaunchId: randomUUID(),
      connectionGeneration: 1, requestId: office.round.attemptId }, challenge: randomUUID(), executableDigest: 'e'.repeat(64),
    proxy: { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 },
    agent: { pid: 11, parentPid: 10, processGroupId: 11, startedAtUnixMicros: 2 },
    positions: [], fileDescriptorLimit: 1024, unconfirmedBytes: 0 };
  const sample = addOfficeWork(directory, office, identity, previous.sourceRepository, candidate.update.updateId, candidate.sourceCommit);
  const publication = await prepareOfficeUpdate(directory, sample, previous.build, candidate);
  const db = new DatabaseSync(office.path);
  try {
    const cut = db.prepare('SELECT commit_sequence FROM company_state').get().commit_sequence;
    const before = preservedFacts(db, cut);
    const forward = await handoffOffice(sample, directory, directory, candidate.build, publication);
    const back = await handoffOffice(sample, directory, directory, previous.build, publication);
    const program = { directory, node: process.execPath, entry: join(directory, 'apps/engine/target/src/main.js'),
      presets: join(directory, 'presets') };
    const reply = legacyMail(db);
    const [written] = runWriter(program, sample, [reply], previous.build);
    const restored = await handoffOffice(sample, directory, directory, candidate.build, publication);
    readBack(program, sample, reply, written);
    assert.deepEqual([forward.writerEpoch, back.writerEpoch, restored.writerEpoch], [2, 3, 4]);
    assert.deepEqual(preservedFacts(db, cut), before);
    return { ...verifyOfficeWork(directory, db, sample), company: sample.company.companyId,
      role: sample.round.role.roleId, writerEpoch: restored.writerEpoch, updateId: sample.updateId };
  } finally { db.close(); }
}

// The parent runs this probe with the selected executable and package tree.
// No installed application or vendor profile is started.
async function reconnect({ directory, toolsDirectory, sample, inventory, format }, pauseBeforeCommit) {
  const load = engineModules(directory);
  const { company, round, permit, vendor, tree } = sample;
  const { openRuntimeDatabase, companyEpochWriter } = load('@rawdesk/sqlite-store/writer-epoch');
  const { reattachRound } = load('@rawdesk/command-runtime/admit-round');
  const { beginRoundReconnect, confirmRoundReconnect } = load('./target/src/execution/dispatch.js');
  const { reconnectTree } = load('../../apps/supervisor/target/src/reconnect.js');
  const { readProcessSnapshot } = load('@rawdesk/process-platform/darwin/process-identity');
  const db = openRuntimeDatabase(sample);
  try {
    checkUnknown(db, format, load('@rawdesk/command-runtime/update-ports'));
    const { startCompanyReader } = load('@rawdesk/sqlite-store/read-worker');
    const reader = startCompanyReader({ path: sample.path, company });
    try {
      const mail = await reader.request({ mailbox: { roleId: round.role.roleId, conversationId: sample.letter.params.conversationId, after: 0 } });
      assert.ok(mail.rows.some(row => row.ref.domain === 'conversations.message' && row.ref.id === sample.letter.params.messageId));
      const privateChat = await reader.request({ mailbox: { roleId: sample.blind.other.subjectId,
        conversationId: sample.blind.conversationId, after: 0 } });
      assert.ok(!JSON.stringify(privateChat.rows).includes(sample.blind.body));
      const events = await reader.request({ eventsAfter: format.event.commitSequence - 1, domains: [] });
      assert.deepEqual(events.events.find(event => event.eventId === format.event.eventId), format.event);
    } finally { await reader.close(); }
    const writer = value(db, 'runtime.writer', 'current');
    const port = companyEpochWriter(db, writer).transactions;
    const { request, expectedRound } = write(port, company, 'execution.reattach', tx => {
      assert.deepEqual(reattachRound(tx, round, permit.consumptionId), { round, consumptionId: permit.consumptionId });
      return beginRoundReconnect(tx, round.attemptId, writer.engineLaunchId);
    });
    assert.deepEqual(expectedRound, round);
    const identity = await reconnectTree(inventory, { execution: inventory.execution, bootId: inventory.bootId,
      processes: await readProcessSnapshot(toolsDirectory) }, { request, expectedRound, proxyHeader: request.header });
    const { header } = identity;
    const link = { local: inventory.controller, peer: inventory.execution, engineLaunchId: writer.engineLaunchId,
      connectionGeneration: header.connectionGeneration };
    const checkpoint = { kind: 'driver.checkpoint', tree, header, challenge: request.challenge, driverLaunchId: tree.launchId,
      positions: [], liveRound: { target: vendor, consumptionId: permit.consumptionId, pendingRequests: [] } };
    const confirm = () => write(port, company, 'execution.reattach', tx => confirmRoundReconnect(tx, round.attemptId, link, identity, checkpoint));
    if (pauseBeforeCommit) {
      await pauseBeforeCommit({ writer, generation: header.connectionGeneration });
      assert.throws(confirm, error => error.error?.location === 'runtime.writer' && error.error.code === 'WRITE_CONFLICT');
      return { rejected: 'WRITE_CONFLICT' };
    }
    const confirmed = confirm();
    assert.deepEqual(confirmed.round, round);
    return { writer, generation: header.connectionGeneration, tree: identity.tree, round: confirmed.round,
      proxy: identity.proxy, agent: identity.agent };
  } finally { db.close(); }
}

if (import.meta.main) {
  if (process.argv[2] === 'office-proxy') {
    await serveOfficeProxy(JSON.parse(process.argv[3]));
  } else if (process.send) {
    const [options] = await once(process, 'message');
    const result = await reconnect(options, async waiting => {
      const resume = once(process, 'message');
      process.send({ waiting });
      await resume;
    });
    process.send(result);
    process.disconnect();
  } else {
    process.stdout.write(JSON.stringify(await reconnect(JSON.parse(readFileSync(0, 'utf8')))));
  }
}

async function serveOfficeProxy({ directory, toolsDirectory, controlSocket, tree, round }) {
  if (!process.connected) return;
  const { readProcessSnapshot } = engineModules(directory)('@rawdesk/process-platform/darwin/process-identity');
  const stop = new AbortController();
  const stopped = once(stop.signal, 'abort');
  let agent;
  function shutdown() {
    agent?.stdin.destroy();
    agent?.kill();
    stop.abort();
  }
  process.once('SIGTERM', shutdown);
  process.once('disconnect', shutdown);
  // EOF on the proxy-owned pipe also releases the vendor after an abrupt proxy exit.
  agent = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { detached: true, stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = new Promise(resolve => agent.once('close', resolve));
  let server;
  try {
    await once(agent, 'spawn');
    const processes = await readProcessSnapshot(toolsDirectory);
    if (stop.signal.aborted) return;
    const identity = processes.get(agent.pid);
    assert.equal(identity?.parentPid, process.pid);
    if (process.connected) process.send({ agent: identity });
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(process.execPath)) hash.update(chunk);
    if (stop.signal.aborted) return;
    const report = { kind: 'tree.identity', tree, activeRound: round, bootId: 'compat-test-boot', positions: [],
      proxy: processes.get(process.pid), agent: identity, executableDigest: hash.digest('hex'), fileDescriptorLimit: 1024, unconfirmedBytes: 0 };
    server = createServer(socket => {
      createInterface({ input: socket }).once('line', line => {
        const { header, challenge } = JSON.parse(line);
        socket.end(JSON.stringify({ ...report, challenge, header: { ...header, sender: header.receiver, receiver: header.sender } }) + '\n');
      });
    });
    server.listen(controlSocket);
    await once(server, 'listening');
    if (process.connected) process.send({ ready: true });
    await stopped;
  } finally {
    server?.close();
    shutdown();
    await exited;
    process.off('SIGTERM', shutdown);
    process.off('disconnect', shutdown);
    if (process.connected) process.disconnect();
  }
}

async function ensureAgentExited(agent, toolsDirectory, { readProcessSnapshot, sameProcess }) {
  async function stillRunning() {
    const observed = (await readProcessSnapshot(toolsDirectory)).get(agent.pid);
    return observed && sameProcess(observed, agent);
  }
  if (!await stillRunning()) return;
  try { process.kill(agent.pid, 'SIGTERM'); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
  const deadline = performance.now() + 5_000;
  while (await stillRunning()) {
    assert.ok(performance.now() < deadline, 'Simulated vendor did not exit: ' + agent.pid);
    await delay(20);
  }
}

// Both processes survive writer restarts. The supervisor challenges the same
// socket and matches their original kernel identities on every reconnect.
export async function withOfficeTree(directory, toolsDirectory, sample, run) {
  const load = engineModules(directory);
  const { challengeTree } = load('../../apps/supervisor/target/src/control.js');
  const platform = load('@rawdesk/process-platform/darwin/process-identity');
  const { company, round, tree } = sample;
  const execution = owner(company).source;
  const header = { protocolMajor: 1, sender: execution, receiver: execution, engineLaunchId: randomUUID(),
    connectionGeneration: 1, requestId: round.attemptId };
  const work = mkdtempSync(join(tmpdir(), 'rd36-'));
  const controlSocket = join(work, 't.sock');
  try {
    const options = { directory, toolsDirectory, controlSocket, tree, round };
    const child = fork(fileURLToPath(import.meta.url), ['office-proxy', JSON.stringify(options)],
      { execArgv: [], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const closed = new Promise(resolve => child.once('close', resolve));
    const ready = Promise.withResolvers();
    let agent;
    child.once('error', ready.reject);
    child.on('message', message => {
      if (message.agent) agent = message.agent;
      if (message.ready) ready.resolve();
    });
    const timer = setTimeout(() => ready.reject(new Error('Simulated tree failed to register')), 15_000);
    try {
      await Promise.race([ready.promise, closed.then(code => { throw new Error('Proxy exited before registration: ' + code); })]);
      const identity = await challengeTree(controlSocket, { kind: 'tree.challenge', tree, header, challenge: randomUUID() });
      assert.equal(identity.proxy.pid, child.pid);
      assert.equal(identity.agent.parentPid, child.pid);
      assert.deepEqual(identity.agent, agent);
      const inventory = { controller: execution, execution, controlSocket, tree, bootId: identity.bootId,
        executableDigest: identity.executableDigest, proxy: identity.proxy, agent };
      return await run(identity, inventory);
    } finally {
      clearTimeout(timer);
      child.kill();
      await closed;
      if (agent) await ensureAgentExited(agent, toolsDirectory, platform);
    }
  } finally { rmSync(work, { recursive: true, force: true }); }
}
