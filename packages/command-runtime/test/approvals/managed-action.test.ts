import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ApprovalDecision, IrreversibleRule } from '@rawdesk/contracts/approval';
import type { Receipt, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/owner/validate';
import type { RoundBinding } from '@rawdesk/contracts/round';
import { grantRef } from '@rawdesk/privacy/grant';
import { execute } from '../../src/execute.js';
import {
  approvalReadDomains, consumeManagedAction, executeApprovalOwnerChange, interceptManagedAction, readApprovalCard, readApprovalRules,
  recordManagedResult, refreshManagedApproval, requestApprovalHandler, type LiveManagedAction,
} from '../../src/managed-action.js';
import { canonicalOwnerJSON, challengeRequest, issueOwnerChallenge } from '../../src/owner-authorize.js';
import type { AuthenticatedCaller, TransactionPort, TransactionReader, WriteTransaction } from '../../src/ports.js';
import type { WorkRequest, WorkRows } from '../../src/work-ports.js';
import { worldTransactions, openWorldDatabase, startWorldThread } from '../world-writer.js';

const world = { deviceId: 'mac', instanceId: 'test-21', worldId: 'world' };
const execution = { deviceId: 'executor', instanceId: 'test-21' };
const role = { ...world, roleId: 'worker' };
const round = { role, occupancyGeneration: 3, sessionId: 'session', roundId: 'round', attemptId: 'attempt' };
const owner: AuthenticatedCaller = { source: world, principal: 'owner', subjectId: 'boss', sourceGeneration: 1 };
const worker: AuthenticatedCaller = { source: execution, principal: 'role', subjectId: role.roleId, sourceGeneration: 3 };
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const control = { address: world, controlId: 'desktop', publicKey };
const scope = { scope: 'node' as const, worldId: world.worldId, scopeId: 'business', execution, credentialRef: 'repo-grant' };
const workspace = { ownerDeviceId: 'mac', rootId: 'repo', relativePath: '.' };
const validateOwnerAudit = getValidator('#/definitions/OwnerAudit');
const headSha = 'a'.repeat(40);
const merge = { kind: 'pullRequestMerge', pullRequest: { repository: 'repo', number: 21 },
  targetBranch: 'main', headSha, baseSha: 'b'.repeat(40), strategy: 'squash' } as const;
const rule: IrreversibleRule = { ruleId: 'merge', operation: 'git.merge', repository: 'repo',
  targetBranch: 'main', parameters: { strategy: 'squash' } };
const roundBinding: RoundBinding = { round, execution, scope: 'node', worldId: world.worldId, scopeId: scope.scopeId, accountRef: 'account',
  accountConfigVersion: '1', accountWindowIds: [], driverVersion: '1', grantVersion: 4, model: 'model',
  relationVersion: 1, ruleVersion: 0, settingsVersion: 'settings-3' };
const original: LiveManagedAction = {
  binding: { actionId: 'action', scope: 'node', worldId: world.worldId, scopeId: scope.scopeId, operation: rule.operation, target: merge, execution,
    originalAction: { sourceId: 'tool-source', commandId: 'tool-command', causeId: 'job', originalRef: 'archive/tool-source',
      scope: 'node', worldId: world.worldId, scopeId: scope.scopeId, round, holder: execution, settingsVersion: roundBinding.settingsVersion },
    mailbox: { role, conversationId: 'owner/worker', messageId: 'tool-message' }, parameterDigest: 'original-tool-digest',
    request: { kind: 'vendor', target: { round, vendorConnectionGeneration: 7, vendorSessionId: 'vendor-session' },
      vendorRequestId: 'callback', toolCallId: 'tool' }, expiresAtMs: 15_000 },
  parameters: { number: 21, strategy: 'squash' }, credential: { credentialRef: scope.credentialRef, version: 4 }, coverage: [],
};
const header = { protocolMajor: 1, target: world };
let dir: string | undefined, path: string, db: DatabaseSync, writer: TransactionPort;
let live: LiveManagedAction | undefined, nowMs: number;
let releaseDb: (() => void) | undefined;
const lookup = (_tx: unknown, id: string) => live?.binding.actionId === id ? live : undefined;
const now = () => nowMs;

interface ManagedPoolSlot {
  db: DatabaseSync;
  rawClose: DatabaseSync['close'];
  rawPrepare: DatabaseSync['prepare'];
  rawExec: DatabaseSync['exec'];
  resetSql: string;
}
const managedMemPool: ManagedPoolSlot[] = [];

function seedDatabase(targetDb: DatabaseSync) {
  const seedWriter = worldTransactions(targetDb, world);
  const command = { ...header, method: 'fixture', commandId: randomUUID(), params: {} };
  seedWriter.commit(command, owner, tx => {
    put(tx, 'organization.world', world.worldId, { office: workspace });
    put(tx, 'organization.role', role.roleId, { scope: 'node', worldId: world.worldId, scopeId: scope.scopeId });
    const nodeRoots = { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] };
    put(tx, 'organization.node', scope.scopeId, {
      roots: nodeRoots,
      organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
        values: { executionScope: scope, roots: nodeRoots } },
    });
    put(tx, 'occupancy.current', role.roleId, { role, sessionId: round.sessionId, occupancyGeneration: 3, attemptId: round.attemptId });
    put(tx, 'occupancy.attempt', round.attemptId, { binding: roundBinding, state: 'waitingOwner' });
    put(tx, 'privacy.grant', grantRef(scope).id, { ...scope, granted: true }, 4);
    return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
  });
}

function borrowManagedMemDb(): { db: DatabaseSync; release: () => void } {
  let slot: ManagedPoolSlot | undefined;
  while (managedMemPool.length > 0 && !slot) {
    const c = managedMemPool.pop()!;
    if (!c.db.isOpen || c.db.prepare !== c.rawPrepare || c.db.exec !== c.rawExec) {
      try { if (c.db.isOpen) c.rawClose.call(c.db); } catch {}
      continue;
    }
    try {
      if (c.db.isTransaction) c.rawExec.call(c.db, 'ROLLBACK');
      c.rawExec.call(c.db, c.resetSql);
      slot = c;
    } catch {
      try { if (c.db.isOpen) c.rawClose.call(c.db); } catch {}
    }
  }
  if (!slot) {
    const d = openWorldDatabase({ world, path: ':memory:', testSkipFullfsync: true });
    const rawClose = d.close, rawPrepare = d.prepare, rawExec = d.exec;
    const tables = (rawPrepare.call(d,
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name != 'world_state'")
      .all() as { name: string }[]).map(r => r.name);
    const resetSql = 'BEGIN IMMEDIATE;\n' + tables.map(t => `DELETE FROM "${t}";`).join('\n') +
      '\nUPDATE world_state SET commit_sequence=0 WHERE singleton=1;\nCOMMIT;';
    slot = { db: d, rawClose, rawPrepare, rawExec, resetSql };
  }
  const active = slot;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (!active.db.isOpen || active.db.prepare !== active.rawPrepare || active.db.exec !== active.rawExec) {
      try { if (active.db.isOpen) active.rawClose.call(active.db); } catch {}
      return;
    }
    managedMemPool.push(active);
  };
  return { db: active.db, release };
}

beforeEach(() => {
  dir = undefined;
  path = ':memory:';
  const borrowed = borrowManagedMemDb();
  db = borrowed.db;
  releaseDb = borrowed.release;
  seedDatabase(db);
  writer = worldTransactions(db, world);
  nowMs = 10_000;
  live = structuredClone(original);
});
afterEach(() => {
  try {
    for (const audit of rows('owner.audit')) {
      const valid = validateOwnerAudit(audit);
      expect(valid, JSON.stringify(validateOwnerAudit.errors)).toBe(true);
    }
  } finally {
    if (releaseDb) releaseDb();
    else db.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function applied<T extends Record<string, unknown>>(receipt: Receipt<T>): T {
  if ('error' in receipt) throw Error(JSON.stringify(receipt.error));
  return receipt.result;
}

function transaction<T>(run: (tx: WriteTransaction) => T): T {
  let value!: T;
  const command = { ...header, method: 'fixture', commandId: randomUUID(), params: {} };
  writer.commit(command, owner, tx => {
    value = run(tx);
    return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
  });
  return value;
}

function put(tx: WriteTransaction, domain: string, id: string, value: Record<string, unknown>, version = 1) {
  tx.apply({ rows: [{ ref: { domain, id }, next: { value, version } }] });
}

let seedWorldBytes: Buffer | undefined;
function getSeedWorldBytes() {
  if (seedWorldBytes) return seedWorldBytes;
  const seedDir = mkdtempSync(join(tmpdir(), 'rawdesk-approval-seed-'));
  try {
    const seedPath = join(seedDir, 'world.sqlite');
    const flatPath = join(seedDir, 'flat.sqlite');
    const seedDb = openWorldDatabase({ world, path: seedPath, testSkipFullfsync: true });
    try {
      const seedWriter = worldTransactions(seedDb, world);
      const command = { ...header, method: 'fixture', commandId: randomUUID(), params: {} };
      seedWriter.commit(command, owner, tx => {
        put(tx, 'organization.world', world.worldId, { office: workspace });
        put(tx, 'organization.role', role.roleId, { scope: 'node', worldId: world.worldId, scopeId: scope.scopeId });
        const nodeRoots = { preferredRoot: workspace, roots: [{ kind: 'folder', workspace }] };
        put(tx, 'organization.node', scope.scopeId, {
          roots: nodeRoots,
          organization: { archived: false, kind: 'node', carriesBudget: true, carriesCredentials: true,
            values: { executionScope: scope, roots: nodeRoots } },
        });
        put(tx, 'occupancy.current', role.roleId, { role, sessionId: round.sessionId, occupancyGeneration: 3, attemptId: round.attemptId });
        put(tx, 'occupancy.attempt', round.attemptId, { binding: roundBinding, state: 'waitingOwner' });
        put(tx, 'privacy.grant', grantRef(scope).id, { ...scope, granted: true }, 4);
        return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
      });
      seedDb.prepare('VACUUM INTO ?').run(flatPath);
    } finally { seedDb.close(); }
    seedWorldBytes = readFileSync(flatPath);
    return seedWorldBytes;
  } finally { rmSync(seedDir, { recursive: true, force: true }); }
}

function useDiskDatabaseForThread() {
  if (dir) return;
  if (releaseDb) {
    releaseDb();
    releaseDb = undefined;
  } else {
    db.close();
  }
  dir = mkdtempSync(join(tmpdir(), 'rawdesk-approval-'));
  path = join(dir, 'world.sqlite');
  writeFileSync(path, getSeedWorldBytes());
  db = openWorldDatabase({ world, path, testSkipFullfsync: true });
  writer = worldTransactions(db, world);
}

function proofFor(command: WireCommandEnvelope, targetId: string) {
  const challenge = applied(issueOwnerChallenge(writer, { ...header, method: 'owner.challenge', commandId: randomUUID(),
    params: challengeRequest(command, targetId) }, owner, control, now));
  return { challenge, signature: sign('sha256', Buffer.from(canonicalOwnerJSON(challenge)), privateKey).toString('base64') };
}

function ruleCommand(rules: IrreversibleRule[], expectedVersion: number): WorkRequest<'approvals.setRules'> {
  const command = { ...header, method: 'approvals.setRules' as const, commandId: randomUUID(), expectedVersion, params: { rules } };
  return { ...command, params: { rules, proof: proofFor(command, 'approvals.rules:' + world.worldId) } };
}
function setRules(rules: IrreversibleRule[], version: number) {
  return applied(executeApprovalOwnerChange(writer, ruleCommand(rules, version), owner, control, lookup, now));
}

function requestApproval(content: Pick<WorkRequest<'approvals.request'>['params'], 'report' | 'options'> = {}) {
  const command: WorkRequest<'approvals.request'> = { ...header, method: 'approvals.request', commandId: 'ask', params: {
    actionId: original.binding.actionId, operation: rule.operation, target: merge, parameters: original.parameters, ...content,
  } };
  return applied(execute(writer, command, worker, requestApprovalHandler(lookup, now)));
}
function interceptApproval() {
  return transaction(tx => {
    const pending = interceptManagedAction(tx, live!, now())!;
    tx.apply(pending.changes);
    return pending.result;
  });
}
function snapshotReader(method: keyof typeof approvalReadDomains): Pick<TransactionReader, 'world' | 'readRow'> {
  const domains = approvalReadDomains[method];
  const snapshot = db.prepare('SELECT domain, id, version, value_json FROM current_rows WHERE domain IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(domains));
  return { world, readRow({ domain, id }) {
    if (!domains.includes(domain)) throw Error('Missing read domain ' + domain);
    const row = snapshot.find(entry => entry.domain === domain && entry.id === id);
    return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) };
  } };
}
function readCard(params: WorkRequest<'approvals.read'>['params'], caller = owner) {
  return readApprovalCard(snapshotReader('approvals.read'), params, caller, lookup, now());
}
function decisionCommand(approvalId: string, reason?: string) {
  const { version, action } = readCard({ approvalId });
  const common = { ...header, expectedVersion: version, commandId: randomUUID() };
  const ids = { approvalId, actionId: action.binding.actionId, bindingDigest: action.bindingDigest };
  if (reason !== undefined) {
    const command = { ...common, method: 'approvals.reject' as const, params: { ...ids, reason } };
    return { ...command, params: { ...command.params, proof: proofFor(command, approvalId) } };
  }
  const command = { ...common, method: 'approvals.approve' as const, params: ids };
  return { ...command, params: { ...ids, proof: proofFor(command, approvalId) } };
}
function approve(approvalId: string) {
  return applied(executeApprovalOwnerChange(writer, decisionCommand(approvalId), owner, control, lookup, now));
}
function consumeCommand({ approvalId, decisionId }: ApprovalDecision, commandId: string) {
  return { ...header, method: 'approvals.consume' as const, commandId, params: { approvalId, decisionId } };
}
function rows(domain: string) {
  return db.prepare('SELECT value_json FROM current_rows WHERE domain=?').all(domain)
    .map(row => JSON.parse(String(row.value_json)));
}

it('opens the card with the agent’s original report, choices and round in chat and the owner inbox', () => {
  const content = { report: 'Both checks passed. Merging changes main.', options: ['Show the diff', 'Run the checks again'] };
  const approval = requestApproval(content);
  expect(readCard({ approvalId: approval.approvalId })).toMatchObject({ ...content, round, approval: { state: 'pending' } });
  expect(readCard({ itemId: approval.itemId })).toMatchObject({ ...content, round });
  expect(rows('conversations.message')).toEqual([expect.objectContaining({ body: content.report, causeId: original.binding.actionId })]);
  expect(rows('owner-inbox.item')).toEqual([expect.objectContaining({ body: expect.stringContaining('repo PR #21 → main\n' + content.report), itemId: approval.itemId })]);
  expect(requestApproval(content)).toEqual(approval);
  expect(rows('approvals.consumption')).toEqual([]);
});

it('requires the registered owner even for a replay of the rule change and matches only the specified conditions', () => {
  const command = ruleCommand([rule], 0);
  for (const ordinary of [worker, owner]) {
    expect(executeApprovalOwnerChange(writer, command, ordinary, undefined, lookup, now)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  }
  expect(readApprovalRules(snapshotReader('approvals.readRules'), owner, control)).toEqual({ rules: [], version: 0 });
  const committed = executeApprovalOwnerChange(writer, command, owner, control, lookup, now);
  expect(applied(committed)).toEqual({ rules: [rule], version: 1 });
  expect(executeApprovalOwnerChange(writer, command, owner, undefined, lookup, now)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(rows('owner.audit').filter(row => row.result === 'denied')).toHaveLength(3);
  transaction(tx => {
    for (const target of [{ ...merge, targetBranch: 'release' }, { ...merge, pullRequest: { ...merge.pullRequest, repository: 'other' } }]) {
      expect(interceptManagedAction(tx, { ...original, binding: { ...original.binding, target } }, now())).toBeUndefined();
    }
    expect(interceptManagedAction(tx, { ...original, parameters: { strategy: 'merge' } }, now())).toBeUndefined();
  });
  setRules([], 1);
  expect(executeApprovalOwnerChange(writer, command, owner, control, lookup, now)).toEqual(committed);
});

it('reads cards and rules from the declared snapshot domains and distinguishes a cross-instance owner', () => {
  setRules([rule], 0);
  const approval = requestApproval();
  transaction(tx => {
    put(tx, 'organization.role', role.roleId, { address: role, scope: 'node', worldId: world.worldId, scopeId: scope.scopeId }, 2);
    put(tx, 'organization.world', world.worldId, { office: workspace });
  });
  expect(readCard({ itemId: approval.itemId }, worker)).toEqual(readCard({ approvalId: approval.approvalId }));
  const reader = snapshotReader('approvals.readRules');
  expect(readApprovalRules(reader, owner, control)).toEqual({ rules: [rule], version: 1 });
  const other = { ...world, instanceId: 'other' };
  expect(() => readApprovalRules(reader, { ...owner, source: other }, { ...control, address: other }))
    .toThrowError(expect.objectContaining({ code: 'INSTANCE_MISMATCH', location: 'owner.instance' }));
  expect(readApprovalRules(reader, owner, undefined)).toEqual({ rules: [rule], version: 1 });
});

it.each(['request', 'intercept'] as const)('commits the original role message with the approval on first %s', first => {
  setRules([rule], 0);
  const approval = first === 'request' ? requestApproval() : interceptApproval();
  expect(interceptApproval()).toEqual(approval);
  expect(requestApproval()).toEqual(approval);
  const { mailbox } = readCard({ approvalId: approval.approvalId }).action.binding;
  const [item] = rows('owner-inbox.item');
  const commitOf = db.prepare('SELECT commit_sequence FROM current_rows WHERE domain = ? AND id = ?');
  const sequence = commitOf.get('approvals.approval', approval.approvalId)?.commit_sequence;
  expect(sequence).toEqual(expect.any(Number));
  expect(commitOf.get('approvals.action', approval.actionId)?.commit_sequence).toBe(sequence);
  expect(commitOf.get('owner-inbox.item', approval.itemId)?.commit_sequence).toBe(sequence);
  expect(commitOf.get('conversations.message', mailbox.messageId)?.commit_sequence).toBe(sequence);
  const commandId = first === 'request' ? 'ask' : original.binding.originalAction.commandId;
  expect(rows('conversations.message')).toMatchObject([{ messageId: mailbox.messageId, conversationId: mailbox.conversationId,
    body: item.body, sender: { ...world, kind: 'system', subjectId: 'approvals' }, recipients: [], workspace,
    causeId: approval.actionId, causeKind: 'action', commandId, commitSequence: sequence }]);
  const events = db.prepare("SELECT event_json FROM events WHERE event_json ->> '$.kind' = 'conversation.sent'").all();
  expect(events.map(row => JSON.parse(String(row.event_json)))).toMatchObject([{ commitSequence: sequence, commandId,
    causeId: approval.actionId, data: { messageId: mailbox.messageId, conversationId: mailbox.conversationId } }]);
  expect(rows('conversations.delivery')).toHaveLength(0);
  expect(rows('wakeups.mail')).toHaveLength(0);
});

it.each(['vendor', 'session'] as const)('shares the %s action and gives exactly one competing consumer authority to dispatch', async kind => {
  useDiskDatabaseForThread();
  if (kind === 'session') live!.binding.request = { kind, requestId: 'request', connectionId: 'session-connection' };
  setRules([rule], 0);
  const intercepted = interceptApproval();
  const approval = requestApproval();
  expect(approval).toEqual(intercepted);
  const [item] = rows('owner-inbox.item');
  expect(rows('approvals.action')).toHaveLength(1);
  expect(rows('owner-inbox.item')).toHaveLength(1);
  expect(item).toMatchObject({ itemId: approval.itemId, sourceId: approval.actionId,
    conversationId: 'owner/worker', sourceRole: role, status: 'open' });
  const card = readCard({ itemId: item.itemId });
  expect(card).toEqual(readCard({ actionId: item.sourceId }));
  expect(card.action.binding).toMatchObject({ grantVersion: 4, ruleVersion: 1, request: live!.binding.request });
  const command = decisionCommand(approval.approvalId);
  const approvalReceipt = executeApprovalOwnerChange(writer, command, owner, control, lookup, now);
  const decision = applied(approvalReceipt);
  const entry = new URL('../../target/test/world-writer.js', import.meta.url);
  const thread = startWorldThread(entry, { path, world, caller: worker, live: live!, nowMs, testSkipFullfsync: true });
  let winning!: NonNullable<ReturnType<typeof consumeManagedAction>['dispatch']>;
  try {
    const commands = ['try-a', 'try-b'].map(id => consumeCommand(decision, id));
    const replies = await Promise.all(commands.map(c => thread.request(c)));
    const winners = replies.filter(reply => reply.dispatch);
    expect(winners).toHaveLength(1);
    winning = winners[0]!.dispatch!;
    expect(winning.binding).toEqual(card.action.binding);
    expect(winning.consumption).toMatchObject({ decisionId: decision.decisionId,
      dispatchState: kind === 'vendor' ? 'releasedUnconfirmed' : 'possiblySent' });
    for (const reply of replies) expect(applied(reply.receipt)).toEqual({ consumption: winning.consumption });
    const winner = commands.find(c => c.commandId === winning.consumption.commandId)!;
    expect(await thread.request(winner)).toEqual({ receipt: winners[0]!.receipt });
  } finally { await thread.close(); }
  expect(rows('approvals.consumption')).toEqual([winning.consumption]);
  expect(rows('owner.audit').filter(row => row.decisionId === decision.decisionId)).toMatchObject([{
    identityKind: 'owner', controlId: control.controlId, operation: 'approvals.approve', targetRef: approval.approvalId,
  }]);
  expect(rows('owner.decision')).toContainEqual(expect.objectContaining({ decisionId: decision.decisionId, commandId: command.commandId }));
  expect(rows('approvals.audit')).toMatchObject([{ ...winning.consumption, auditId: expect.any(String), identityKind: 'role',
    subjectId: role.roleId, operation: 'approvals.consume', ruleVersion: 1, grantVersion: 4 }]);
  const { actionId, consumptionId } = winning.consumption;
  transaction(tx => tx.apply(recordManagedResult(tx, { actionId, consumptionId, state: 'unknown' })));
  const result = { actionId, consumptionId, state: 'confirmed' as const, resultCommit: 'c'.repeat(40), evidenceRef: 'observed-merge' };
  transaction(tx => tx.apply(recordManagedResult(tx, result)));
  expect(readCard({ approvalId: approval.approvalId })).toMatchObject({ decision, consumption: winning.consumption, result });
  expect(executeApprovalOwnerChange(writer, command, owner, control, lookup, now)).toEqual(approvalReceipt);
  const stored = db.prepare('SELECT receipt_json FROM command_receipts WHERE command_id=?').get(command.commandId);
  expect(JSON.parse(String(stored?.receipt_json))).toEqual(approvalReceipt);
});

it.each([
  ['head', 'targetChanged', '目标版本'], ['parameters', 'targetChanged', '规范参数'],
  ['tool digest', 'targetChanged', '工具调用的参数'], ['rule', 'targetChanged', '清单的版本'],
  ['grant', 'targetChanged', '失去授权'], ['grant version', 'targetChanged', '授权版本'],
  ['round', 'requestClosed', '在岗身份'], ['cancel', 'requestClosed', '可执行状态'],
  ['paused', 'requestClosed', '可执行状态'], ['waitingCondition', 'requestClosed', '可执行状态'],
  ['needsReconciliation', 'requestClosed', '可执行状态'], ['connection', 'requestClosed', '请求已关闭'],
  ['expiry', 'expired', '有效期'],
])('projects and preserves the reason the approval became inactive after a change to %s', (cause, state, reason) => {
  setRules([rule], 0);
  const approval = requestApproval();
  const decision = approve(approval.approvalId);
  switch (cause) {
    case 'head': live!.binding.target = { ...merge, headSha: 'd'.repeat(40) }; break;
    case 'parameters': live!.parameters = { ...live!.parameters, strategy: 'merge' }; break;
    case 'tool digest': live!.binding.parameterDigest = 'changed-tool-digest'; break;
    case 'rule': setRules([rule], 1); break;
    case 'grant': transaction(tx => put(tx, 'privacy.grant', grantRef(scope).id, { ...scope, granted: false }, 5)); break;
    case 'grant version': transaction(tx => put(tx, 'privacy.grant', grantRef(scope).id, { ...scope, granted: true }, 5)); break;
    case 'round': transaction(tx => {
      const next = { ...round, attemptId: 'next-attempt', roundId: 'next-round' };
      put(tx, 'occupancy.attempt', round.attemptId, { binding: roundBinding, state: 'idle' }, 2);
      put(tx, 'occupancy.attempt', next.attemptId, { binding: { ...roundBinding, round: next }, state: 'inRound' });
      put(tx, 'occupancy.current', role.roleId, { role, sessionId: next.sessionId, occupancyGeneration: 3, attemptId: next.attemptId }, 2);
    }); break;
    case 'cancel': transaction(tx => put(tx, 'occupancy.attempt', round.attemptId,
      { binding: roundBinding, state: 'idle', terminalSourceId: 'cancelled' }, 2)); break;
    case 'paused':
    case 'waitingCondition':
    case 'needsReconciliation':
      transaction(tx => put(tx, 'occupancy.attempt', round.attemptId, { binding: roundBinding, state: cause }, 2)); break;
    case 'connection': live = undefined; break;
    case 'expiry': nowMs = original.binding.expiresAtMs; break;
  }
  const projected = readCard({ itemId: approval.itemId });
  expect(projected).toMatchObject({ approval: { state }, reason: expect.stringContaining(reason) });
  expect(rows('approvals.approval')[0].state).toBe('approved');
  const command = consumeCommand(decision, 'release');
  const answer = consumeManagedAction(writer, command, worker, lookup, now);
  expect(answer.dispatch).toBeUndefined();
  expect(applied(answer.receipt)).toEqual({ state });
  live = structuredClone(original);
  nowMs = cause === 'expiry' ? 10_000 : original.binding.expiresAtMs;
  expect(consumeManagedAction(writer, command, worker, lookup, now)).toEqual(answer);
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect(rows('approvals.approval')[0]).toMatchObject({ state, invalidReason: projected.reason });
  expect(readCard({ itemId: approval.itemId })).toMatchObject({ approval: { state }, reason: projected.reason });
});

it.each(['approve', 'consume'] as const)('closes %s as soon as the interrupt commits, before the attempt terminates', operation => {
  const approval = requestApproval();
  const command = decisionCommand(approval.approvalId);
  const decision = operation === 'consume' ? applied(executeApprovalOwnerChange(writer, command, owner, control, lookup, now)) : undefined;
  transaction(tx => put(tx, 'occupancy.interrupt', round.attemptId, {
    round, commandId: 'interrupt', cancelState: 'sent',
  } satisfies WorkRows['occupancy.interrupt']));
  const [attempt] = rows('occupancy.attempt');
  expect(attempt.state).toBe('waitingOwner');
  expect(attempt).not.toHaveProperty('terminalSourceId');
  const projected = readCard({ itemId: approval.itemId });
  expect(projected).toMatchObject({ approval: { state: 'requestClosed' }, reason: expect.stringContaining('打断') });
  const unavailableHost = () => { throw Error('Host unavailable'); };
  if (decision) {
    const answer = consumeManagedAction(writer, consumeCommand(decision, 'release'), worker, unavailableHost, now);
    expect(applied(answer.receipt)).toEqual({ state: 'requestClosed' });
    expect(answer.dispatch).toBeUndefined();
  } else {
    expect(executeApprovalOwnerChange(writer, command, owner, control, unavailableHost, now))
      .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'requestClosed' } });
    const afterClosure = decisionCommand(approval.approvalId);
    expect(executeApprovalOwnerChange(writer, afterClosure, owner, control, lookup, now))
      .toMatchObject({ status: 'failed', error: { code: 'WRITE_CONFLICT', location: 'requestClosed' } });
    expect(rows('approvals.decision')).toHaveLength(0);
  }
  expect(rows('approvals.consumption')).toHaveLength(0);
  expect(rows('approvals.audit')).toHaveLength(0);
  expect(rows('approvals.approval')[0]).toMatchObject({ state: 'requestClosed', invalidReason: projected.reason });
  expect(readCard({ approvalId: approval.approvalId }).reason).toBe(projected.reason);
});

it('shows the recorded refusal reason in both card views when the original action closed before dispatch', () => {
  const { actionId, itemId } = requestApproval();
  const result = { actionId, state: 'notApplied' as const, reason: '原会话已关闭工具请求。' };
  transaction(tx => tx.apply(recordManagedResult(tx, result)));
  live = undefined;
  const card = readCard({ itemId });
  expect(card).toMatchObject({ approval: { state: 'requestClosed' }, reason: result.reason, result });
  expect(readCard({ actionId }, worker)).toEqual(card);
});

it('keeps a surviving callback on re-handshake and retires a pending card when the original vendor connection changes', () => {
  const approval = requestApproval();
  const command = decisionCommand(approval.approvalId);
  expect(transaction(tx => refreshManagedApproval(tx, approval.approvalId, lookup, now()))).toEqual({});
  if (live!.binding.request.kind !== 'vendor') throw Error('Expected vendor request');
  live!.binding.request.target.vendorConnectionGeneration++;
  expect(executeApprovalOwnerChange(writer, command, owner, control, lookup, now)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  expect(rows('approvals.decision')).toHaveLength(0);
  expect(rows('approvals.approval')[0].state).toBe('requestClosed');
  expect(readCard({ approvalId: approval.approvalId }).reason).toContain('连接');
  expect(rows('owner-inbox.item')[0].status).toBe('resolved');
});

it('returns the verbatim rejection to the source mailbox with its correction and owner evidence in one commit', () => {
  const approval = requestApproval();
  const reason = '先保留现有行为。\n  请再核对原始结果。';
  const command = decisionCommand(approval.approvalId, reason);
  const receipt = executeApprovalOwnerChange(writer, command, owner, control, lookup, now);
  const decision = applied(receipt);
  expect(decision).toMatchObject({ actionId: approval.actionId, outcome: 'rejected', reason });
  expect(executeApprovalOwnerChange(writer, command, owner, control, lookup, now)).toEqual(receipt);
  const [message] = rows('conversations.message').filter(row => row.commandId === command.commandId);
  expect(message).toMatchObject({ conversationId: 'owner/worker', causeId: approval.actionId, causeKind: 'action',
    body: '老板已驳回 git.merge。\n' + reason, recipients: [role] });
  expect(rows('conversations.delivery')).toMatchObject([{ recipient: role, messageId: message.messageId, status: 'pending' }]);
  expect(rows('wakeups.mail')).toMatchObject([{ recipient: role, messageId: message.messageId }]);
  const event = db.prepare("SELECT event_json FROM events WHERE event_json ->> '$.kind' = 'approvals.correction'").get();
  expect(JSON.parse(String(event?.event_json))).toMatchObject({ causeId: approval.actionId, commandId: command.commandId,
    commitSequence: message.commitSequence, data: { decisionId: decision.decisionId, message: { messageId: message.messageId, role },
      originalAction: original.binding.originalAction } });
  expect(readCard({ itemId: approval.itemId })).toMatchObject({ approval: { state: 'rejected' }, decision });
  expect(consumeManagedAction(writer, consumeCommand(decision, 'release'), worker, lookup, now).dispatch).toBeUndefined();
});
